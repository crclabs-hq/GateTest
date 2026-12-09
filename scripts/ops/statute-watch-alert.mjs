#!/usr/bin/env node
/**
 * Statute-Watch Scheduled Alert & Deduplicated Legal-Review Router (GT-C.30).
 * Exit: 0 = ok/noop/dry-run, 1 = malformed input or API error, 3 = NOT CHECKED (token/network).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readBoundedText } from './statute-watch.mjs';

const require = createRequire(import.meta.url);
const { merjaxEnv } = require('../../src/core/git-host-config');

export const LEGAL_REVIEW_LABEL = 'legal-review';
export const NOT_CHECKED_LABEL = 'statute-watch-alert';
export const LEGAL_REVIEW_MARKER_PREFIX = '<!-- statute-watch:legal-review:key=';
export const NOT_CHECKED_MARKER_PREFIX = '<!-- statute-watch:not-checked:key=';

const VALID_STATUSES = new Set(['UNCHANGED', 'CHANGED', 'BASELINED', 'NOT CHECKED']);
const DEFAULT_API_URL = 'https://api.github.com';
const MAX_API_BYTES = 2 * 1024 * 1024; const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 10; const PER_PAGE = 100; const TIMEOUT_MS = 15000;

export class AlertNotCheckedError extends Error { constructor(m) { super(m); this.name = 'AlertNotCheckedError'; } }
export class AlertApiError extends Error { constructor(m, s = null) { super(m); this.name = 'AlertApiError'; this.status = s; } }

export function parseAlertArgs(argv) {
  const opts = { input: null, dryRun: false, json: false };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg.startsWith('--input=') && arg.length > 8) opts.input = arg.slice(8);
    else throw new Error(`Unknown CLI argument "${arg}"`);
  }
  return opts;
}

function isHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password; } catch (err) { return err ? false : false; }
}

export function validateWatchReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('Statute-watch report must be a JSON object');
  if (!Array.isArray(report.results) || report.results.length === 0) throw new Error('Statute-watch report results must be a non-empty array');
  if (!Number.isInteger(report.total) || report.total !== report.results.length) throw new Error('Statute-watch report total does not match results.length');
  const counts = { unchanged: 0, changed: 0, baselined: 0, notChecked: 0 };
  for (const r of report.results) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('Statute-watch result entry must be an object');
    for (const k of ['id', 'jurisdiction', 'title']) {
      if (typeof r[k] !== 'string' || !r[k].trim()) throw new Error(`Statute-watch result missing "${k}"`);
    }
    if (typeof r.official !== 'boolean') throw new Error(`Statute-watch result "${r.id}" missing boolean official flag`);
    if (!isHttpsUrl(r.url)) throw new Error(`Statute-watch result "${r.id}" has invalid or non-HTTPS url`);
    if (!VALID_STATUSES.has(r.status)) throw new Error(`Statute-watch result "${r.id}" has invalid status "${r.status}"`);
    if (r.status === 'CHANGED') {
      if (typeof r.baselineFingerprint !== 'string' || !r.baselineFingerprint.trim() || typeof r.observedFingerprint !== 'string' || !r.observedFingerprint.trim()) {
        throw new Error(`CHANGED entry "${r.id}" missing fingerprint(s)`);
      }
      if (r.baselineFingerprint === r.observedFingerprint) throw new Error(`CHANGED entry "${r.id}" has identical fingerprints`);
      if (typeof r.revisionDate !== 'string' || !r.revisionDate.trim()) throw new Error(`CHANGED entry "${r.id}" missing revisionDate`);
      counts.changed += 1;
    } else if (r.status === 'NOT CHECKED') {
      if (typeof r.reason !== 'string' || !r.reason.trim()) throw new Error(`NOT CHECKED entry "${r.id}" missing reason`);
      counts.notChecked += 1;
    } else if (r.status === 'UNCHANGED') counts.unchanged += 1;
    else counts.baselined += 1;
  }
  for (const [k, v] of Object.entries(counts)) {
    if (report[k] !== v) throw new Error(`Statute-watch report count mismatch for "${k}" (expected ${v}, got ${report[k]})`);
  }
  return report;
}

const shortHash = (parts) => crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
const provenance = (official) => (official ? 'Official government feed' : 'Unofficial secondary source');
const formatIds = (items) => { const ids = items.map((e) => e.id).sort(); return ids.length <= 3 ? ids.join(', ') : `${ids.slice(0, 3).join(', ')} (+${ids.length - 3} more)`; };
const renderChanged = (items) => [...items].sort((a, b) => a.id.localeCompare(b.id)).map((r) =>
  `- **${r.id}** (${r.jurisdiction}) — ${r.title}\n  - Provenance: ${provenance(r.official)}\n  - Fingerprint: \`${r.baselineFingerprint}\` -> \`${r.observedFingerprint}\` (revision: \`${r.revisionDate}\`)\n  - URL: ${r.url}`);
const renderNotChecked = (items) => [...items].sort((a, b) => a.id.localeCompare(b.id)).map((r) =>
  `- **${r.id}** (${r.jurisdiction}) — ${r.title}\n  - Provenance: ${provenance(r.official)}\n  - Reason: \`${r.reason}\` (unverified; no statute change claimed)\n  - URL: ${r.url}`);

export function planStatuteAlert(report) {
  validateWatchReport(report);
  const changed = report.results.filter((r) => r.status === 'CHANGED');
  const notChecked = report.results.filter((r) => r.status === 'NOT CHECKED');
  if (changed.length > 0) {
    const marker = `${LEGAL_REVIEW_MARKER_PREFIX}${shortHash(changed.map((r) => `${r.id}|${r.baselineFingerprint}|${r.observedFingerprint}`).sort())} -->`;
    const jur = [...new Set(changed.map((r) => r.jurisdiction))].sort().join(', ');
    const body = [
      marker, '', '## Confirmed Statute Fingerprint Changes', '', ...renderChanged(changed),
      ...(notChecked.length ? ['', '## Unverified Probes (NOT CHECKED — no change claimed)', '', 'No change is claimed for these unverified probes:', '', ...renderNotChecked(notChecked)] : []),
      '', '---', `Verified unchanged: ${report.unchanged}/${report.total}. Review legal impact before modifying \`website/app/legal/\` or \`docs/legal/\` (Owner/legal sign-off required); refresh \`docs/ops/statute-watch-baseline.json\` via \`node scripts/ops/statute-watch.mjs --write-baseline\`.`,
    ].join('\n');
    return {
      kind: 'changed', action: 'upsert-issue',
      issue: {
        label: LEGAL_REVIEW_LABEL, labelOpts: { color: 'D93F0B', description: 'Statute fingerprint drift requiring legal review' },
        marker, matchPrefix: marker, title: `[legal-review] Statute fingerprint changed: ${formatIds(changed)} (${jur})`, body,
      },
    };
  }
  if (notChecked.length > 0) {
    const marker = `${NOT_CHECKED_MARKER_PREFIX}${shortHash(notChecked.map((r) => `${r.id}|${r.reason}`).sort())} -->`;
    const body = [
      marker, '', '## Statute-Watch Probe Status: NOT CHECKED', '',
      '**No statute change is claimed.** One or more statute feeds could not be verified during the scheduled run:', '',
      ...renderNotChecked(notChecked), '', '---',
      `Verified unchanged: ${report.unchanged}/${report.total}. Investigate feed availability or parser drift; do not treat unverified probes as statute amendments.`,
    ].join('\n');
    return {
      kind: 'not-checked', action: 'upsert-issue',
      issue: {
        label: NOT_CHECKED_LABEL, labelOpts: { color: 'FBCA04', description: 'Statute-Watch probe could not verify one or more feeds (NOT CHECKED)' },
        marker, matchPrefix: NOT_CHECKED_MARKER_PREFIX, title: `[statute-watch] Probe NOT CHECKED (no change claimed): ${formatIds(notChecked)}`, body,
      },
    };
  }
  return { kind: 'unchanged', action: 'noop', issue: null };
}

export function validateHttpsApiUrl(raw, name = 'GITHUB_API_URL') {
  if (typeof raw !== 'string' || !raw.trim()) throw new AlertApiError(`${name} is empty`);
  let u;
  try { u = new URL(raw.trim()); } catch (err) { throw new AlertApiError(`${name} is not a valid URL (${err.message})`); }
  if (u.protocol !== 'https:') throw new AlertApiError(`${name} must use https:// (got ${u.protocol})`);
  if (u.username || u.password) throw new AlertApiError(`${name} must not embed credentials`);
  return u.href.replace(/\/+$/, '');
}

const isPlaceholder = (s) => typeof s === 'string' && s.includes('${{');

export function createIssueClient({ env = process.env, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_API_BYTES } = {}) {
  const apiBase = validateHttpsApiUrl(env.GITHUB_API_URL || DEFAULT_API_URL, 'GITHUB_API_URL');
  const nativeRaw = merjaxEnv('API_URL', env);
  const nativeBase = nativeRaw ? validateHttpsApiUrl(nativeRaw, 'MERJAX_API_URL') : apiBase;
  const rawToken = env.GITHUB_TOKEN || env.GH_TOKEN || '';
  const token = isPlaceholder(rawToken) ? '' : String(rawToken).trim();
  const repo = String(env.GITHUB_REPOSITORY || '').trim();
  const redact = (msg) => (token ? String(msg).replaceAll(token, '[redacted]') : String(msg));

  async function request(method, reqPath, { body, query, useNative = false, accept = [] } = {}) {
    if (!token) throw new AlertNotCheckedError('no API token configured (GITHUB_TOKEN / GH_TOKEN missing or unfilled)');
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new AlertNotCheckedError(`GITHUB_REPOSITORY is "${repo}", expected owner/name`);
    const url = new URL(`${useNative ? nativeBase : apiBase}/repos/${repo}${reqPath}`);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, String(v));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res; let bodyRead;
    try {
      res = await fetchImpl(url.href, {
        method, redirect: 'error', signal: controller.signal,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'GateTest-StatuteWatch/1.0' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      bodyRead = await readBoundedText(res, maxBytes);
    } catch (err) {
      const reason = err && err.name === 'AbortError' ? 'timeout' : redact(err && err.message ? err.message : 'network_error');
      throw new AlertNotCheckedError(`${method} ${url.origin}${url.pathname} unreachable: ${reason}`);
    } finally { clearTimeout(timer); }
    if (!bodyRead.ok) throw new AlertApiError(`${method} ${url.pathname} failed: ${bodyRead.reason}`);
    let data = null;
    if (bodyRead.text) { try { data = JSON.parse(bodyRead.text); } catch (err) { data = { _raw: bodyRead.text.slice(0, 200), _parseErr: err.message }; } }
    const detail = redact((data && data.message) || bodyRead.text || res.statusText || '').slice(0, 200);
    if (res.status === 401 || res.status === 403) throw new AlertNotCheckedError(`${method} ${url.pathname} refused (HTTP ${res.status}): ${detail}`);
    if ((res.status >= 200 && res.status < 300) || accept.includes(res.status)) return { status: res.status, data };
    throw new AlertApiError(`${method} ${url.pathname} failed (HTTP ${res.status}): ${detail}`, res.status);
  }

  async function listAll(reqPath, query = {}) {
    const out = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { data } = await request('GET', reqPath, { query: { ...query, per_page: PER_PAGE, page } });
      if (!Array.isArray(data)) throw new AlertApiError(`GET ${reqPath}: expected array response`);
      out.push(...data);
      if (data.length < PER_PAGE) return out;
    }
    throw new AlertApiError(`GET ${reqPath}: exceeded ${MAX_PAGES * PER_PAGE} items, refusing to guess`);
  }

  return {
    listOpenIssues: (label) => listAll('/issues', label ? { state: 'open', labels: label } : { state: 'open' }),
    async ensureLabel(name, opts = {}) {
      if ((await listAll('/labels')).some((l) => l && l.name === name)) return 'exists';
      await request('POST', '/labels', { useNative: true, body: { name, color: opts.color || 'D93F0B', description: opts.description || '' }, accept: [409, 422] });
      return 'created';
    },
    async createIssue({ title, body, labels }) {
      const { data } = await request('POST', '/issues', { body: { title, body, labels } });
      if (!data || !Number.isInteger(data.number)) throw new AlertApiError('POST /issues returned no valid issue number');
      return data;
    },
    async updateIssue(number, { title, body }) {
      const { data } = await request('PATCH', `/issues/${number}`, { body: { title, body } });
      return data || { number };
    },
  };
}

const findMatch = (list, prefix) => (list || []).find((i) => i && !i.pull_request && String(i.body || '').includes(prefix)) || null;

export async function applyStatuteAlert(report, { dryRun = false, client = null, env = process.env, fetchImpl = fetch } = {}) {
  const plan = planStatuteAlert(report);
  if (plan.action === 'noop') return { ok: true, kind: 'unchanged', action: 'noop', issueNumber: null, dryRun };
  if (dryRun) return { ok: true, kind: plan.kind, action: 'dry-run', issueNumber: null, label: plan.issue.label, marker: plan.issue.marker, title: plan.issue.title, body: plan.issue.body, dryRun: true };
  const api = client || createIssueClient({ env, fetchImpl });
  const existing = findMatch(await api.listOpenIssues(plan.issue.label), plan.issue.matchPrefix) || findMatch(await api.listOpenIssues(), plan.issue.matchPrefix);
  if (existing) {
    if (existing.title === plan.issue.title && String(existing.body || '').trim() === plan.issue.body.trim()) {
      return { ok: true, kind: plan.kind, action: 'deduplicated', issueNumber: existing.number, marker: plan.issue.marker, dryRun: false };
    }
    await api.updateIssue(existing.number, { title: plan.issue.title, body: plan.issue.body });
    return { ok: true, kind: plan.kind, action: 'updated', issueNumber: existing.number, marker: plan.issue.marker, dryRun: false };
  }
  await api.ensureLabel(plan.issue.label, plan.issue.labelOpts);
  const created = await api.createIssue({ title: plan.issue.title, body: plan.issue.body, labels: [plan.issue.label] });
  return { ok: true, kind: plan.kind, action: 'created', issueNumber: created.number, marker: plan.issue.marker, dryRun: false };
}

async function readStdinBounded(maxBytes = MAX_INPUT_BYTES) {
  const chunks = []; let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new Error('stdin payload exceeds maximum size');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv, deps = {}) {
  const opts = parseAlertArgs(argv);
  if (opts.input && fs.statSync(opts.input).size > MAX_INPUT_BYTES) throw new Error('input file exceeds maximum size');
  const raw = opts.input ? fs.readFileSync(opts.input, 'utf8') : await readStdinBounded();
  let report;
  try { report = JSON.parse(raw); } catch (err) { throw new Error(`Invalid statute-watch JSON: ${err.message}`); }
  const result = await applyStatuteAlert(report, { dryRun: opts.dryRun, client: deps.client, env: deps.env, fetchImpl: deps.fetchImpl });
  return { opts, result };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runCli(process.argv.slice(2)).then(({ opts, result }) => {
    process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : `statute-watch-alert: ${result.kind} -> ${result.action}${result.issueNumber ? ` #${result.issueNumber}` : ''}\n`);
    process.exitCode = 0;
  }).catch((err) => {
    const notChecked = err instanceof AlertNotCheckedError;
    process.stderr.write(`statute-watch-alert ${notChecked ? 'NOT CHECKED' : 'error'}: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = notChecked ? 3 : 1;
  });
}
