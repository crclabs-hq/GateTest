'use strict';
/**
 * Agency client groups (GT-C.23): branded groups of repos per account, scan counts read from
 * `scans` (tables: migrations 0021). Every statement filters on owner_email inside
 * withTenantTransaction; `sql` is injected. No Stripe, no billing writes.
 */
const { assertSchema } = require('./migrate/require-schema');
const { withTenantTransaction } = require('./tenant-rls');
const { normalizeRepoUrl } = require('./continuous-subscription-store');
const { renderHtmlReport } = require('./ciso-report-generator');

const MAX_REPOS = 200;
const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** { name, logoUrl, repos } from untrusted input, or { invalid: the offending field name } (name 1-80 chars, https logo, at most MAX_REPOS repository URLs). Logos must be https; repos normalise to host/owner/repo. */
function parseClientInput(body, { partial = false } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const out = {};
  if (b.name !== undefined || !partial) {
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 80) return { invalid: 'name' };
    out.name = name;
  }
  if (b.logoUrl !== undefined) {
    const logo = b.logoUrl === null || b.logoUrl === '' ? null : String(b.logoUrl).trim();
    if (logo !== null && (logo.length > 500 || !/^https:\/\/[^\s"'<>]+$/.test(logo))) return { invalid: 'logoUrl' };
    out.logoUrl = logo;
  }
  if (b.repos !== undefined) {
    if (!Array.isArray(b.repos) || b.repos.length > MAX_REPOS) return { invalid: 'repos' };
    const repos = b.repos.map(normalizeRepoUrl);
    if (repos.includes(null)) return { invalid: 'repos' };
    out.repos = [...new Set(repos)];
  }
  return out;
}

/** [start, end) of a YYYY-MM period in UTC; null when malformed. Defaults to the current month. */
function periodRange(period, now = new Date()) {
  const p = period || `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const m = PERIOD_RE.exec(p);
  if (!m) return null;
  const start = new Date(Date.UTC(+m[1], +m[2] - 1, 1));
  return { period: p, start: start.toISOString(), end: new Date(Date.UTC(+m[1], +m[2], 1)).toISOString() };
}

/** Owner e-mail as stored and compared: trimmed and lowercased, so `A@x.test` and `a@x.test` are one account. */
const ownerKey = (email) => String(email || '').trim().toLowerCase();
/** Schema gate (0021 client_groups) then the normalised owner key. */
const begin = async (raw) => { await assertSchema(21); return ownerKey(raw); };
/** Clients with repos and the period's scan count each: one tenant transaction, three reads. */
async function listClients(sql, rawOwner, range) {
  const owner = await begin(rawOwner);
  const [clients, repos, counts] = await withTenantTransaction(sql, owner, (tx) => [
    tx`SELECT id, name, logo_url, created_at FROM client_groups WHERE owner_email = ${owner} ORDER BY lower(name)`,
    tx`SELECT client_id, repo FROM client_group_repos WHERE owner_email = ${owner} ORDER BY repo`,
    tx`SELECT repo_url, COUNT(*)::int AS n FROM scans WHERE LOWER(customer_email) = ${owner}
       AND created_at >= ${range.start} AND created_at < ${range.end} GROUP BY repo_url`,
  ]);
  const perRepo = new Map();
  for (const c of counts) { const k = normalizeRepoUrl(c.repo_url); if (k) perRepo.set(k, (perRepo.get(k) || 0) + c.n); }
  return clients.map((c) => {
    const mine = repos.filter((r) => String(r.client_id) === String(c.id)).map((r) => r.repo);
    return {
      id: String(c.id), name: c.name, logoUrl: c.logo_url, repos: mine,
      scans: mine.reduce((sum, r) => sum + (perRepo.get(r) || 0), 0),
      repoScans: mine.map((r) => ({ repo: r, scans: perRepo.get(r) || 0 })),
    };
  });
}

/** Create a client (null when the name is taken). Repos already in another client move here. */
async function createClient(sql, rawOwner, input) {
  const owner = await begin(rawOwner);
  const [rows] = await withTenantTransaction(sql, owner, (tx) => [
    tx`INSERT INTO client_groups (owner_email, name, logo_url) VALUES (${owner}, ${input.name}, ${input.logoUrl || null})
       ON CONFLICT DO NOTHING RETURNING id`,
  ]);
  if (!rows.length) return null;
  const id = String(rows[0].id);
  if (input.repos) await setRepos(sql, owner, id, input.repos);
  return id;
}

/** Replace a client's repos. False when the client is not this owner's. */
async function setRepos(sql, rawOwner, id, repos) {
  const owner = ownerKey(rawOwner);
  const [mine] = await withTenantTransaction(sql, owner, (tx) => [tx`SELECT id FROM client_groups WHERE id = ${id} AND owner_email = ${owner}`]);
  if (!mine.length) return false;
  await withTenantTransaction(sql, owner, (tx) => [
    tx`DELETE FROM client_group_repos WHERE owner_email = ${owner} AND (client_id = ${id} OR repo = ANY(${repos}))`,
    tx`INSERT INTO client_group_repos (client_id, owner_email, repo)
       SELECT ${id}, ${owner}, r FROM unnest(${repos}::text[]) AS r`,
  ]);
  return true;
}

async function updateClient(sql, rawOwner, id, input) {
  const owner = await begin(rawOwner);
  const [rows] = await withTenantTransaction(sql, owner, (tx) => [
    tx`UPDATE client_groups SET name = COALESCE(${input.name ?? null}, name),
         logo_url = CASE WHEN ${'logoUrl' in input}::boolean THEN ${input.logoUrl ?? null} ELSE logo_url END
       WHERE id = ${id} AND owner_email = ${owner} RETURNING id`,
  ]);
  if (!rows.length) return false;
  return input.repos ? setRepos(sql, owner, id, input.repos) : true;
}
async function deleteClient(sql, rawOwner, id) {
  const owner = await begin(rawOwner);
  const [rows] = await withTenantTransaction(sql, owner, (tx) => [tx`DELETE FROM client_groups WHERE id = ${id} AND owner_email = ${owner} RETURNING id`]);
  return rows.length > 0;
}

/** The existing HTML report renderer over a per-client summary, with the client's logo and name injected. */
function renderClientReport(client, range) {
  const md = [`# ${client.name}: scan activity ${range.period}`, '', `**${client.scans}** scans across **${client.repos.length}** repositories.`, '', '| Repository | Scans |', '| --- | --- |',
    ...client.repoScans.map((r) => `| ${r.repo} | ${r.scans} |`)].join('\n');
  const logo = client.logoUrl ? `<img src="${esc(client.logoUrl)}" alt="${esc(client.name)} logo" style="max-height:64px" />` : '';
  const header = `<header style="display:flex;align-items:center;gap:1rem">${logo}<strong>${esc(client.name)}</strong></header>`;
  return renderHtmlReport(md, client.name).replace('<body>', `<body>\n${header}`);
}

module.exports = { parseClientInput, periodRange, listClients, createClient, updateClient, deleteClient, renderClientReport };
