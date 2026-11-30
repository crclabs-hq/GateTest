'use strict';

/**
 * Issue emitter (ADR-037 stage 1): one Merjax issue per finding fingerprint,
 * labelled `auto-audit`. Split in two so the policy is testable without a network:
 *
 *   planActions(...)   pure: report + open/closed issues + state -> actions + next state
 *   applyActions(...)  does the HTTP, one request per action, never retries a write
 *
 * Policy: a new fingerprint opens an issue; a recurring one on a closed issue
 * reopens it; a breaching one on an open issue is left alone unless its severity
 * changed; an open issue whose probe reads `ok` for 24 hours closes itself. A probe
 * that reads `not_checked` neither opens, updates nor closes anything: unknown is
 * not healthy (Doctrine #1) and is not a breach either.
 *
 * The forge token is its own, issue-scoped credential (never the owner PAT and never
 * the CI read token): GATETEST_AUDIT_FORGE_TOKEN or /etc/gatetest/audit-forge.token.
 */

const fs = require('fs');
const { fingerprint } = require('./lib');
const { DEFAULT_GIT_HOST_URL } = require('../../src/core/git-host-config');

const LABEL = 'auto-audit';
const REPO = 'ccantynz/gatetest';
const CLOSE_AFTER_OK_MS = 24 * 3600 * 1000;
const TOKEN_FILE = '/etc/gatetest/audit-forge.token';
const MARKER = /<!--\s*auto-audit fp=([0-9a-f]{16}) probe=([a-z0-9-]+)\s*-->/;

const auditToken = (env = process.env, readFile = fs.readFileSync) => {
  if (env.GATETEST_AUDIT_FORGE_TOKEN) return String(env.GATETEST_AUDIT_FORGE_TOKEN).trim();
  try { return String(readFile(env.GATETEST_AUDIT_FORGE_TOKEN_FILE || TOKEN_FILE, 'utf8')).trim(); } catch { return ''; }
};

/** Every breach item in a report, with its fingerprint. */
function collectBreaches(report) {
  const out = [];
  for (const p of report.probes) {
    if (p.state !== 'breach') continue;
    for (const b of p.breaches) out.push({ ...b, probe: p.id, fp: fingerprint(p.id, b.key), value: p.value, threshold: p.threshold });
  }
  return out;
}

function issueBody(b, reportAt) {
  return [
    `<!-- auto-audit fp=${b.fp} probe=${b.probe} -->`,
    `**${b.severity}** from the estate auditor (probe \`${b.probe}\`), first seen ${reportAt}.`,
    '',
    b.summary,
    '',
    `Threshold: \`${JSON.stringify(b.threshold || {})}\``,
    `Measured: \`${JSON.stringify(b.value === undefined ? null : b.value)}\``,
    '',
    'Evidence (counts, names and timestamps only; no log text, no code):',
    '```json',
    JSON.stringify(b.evidence || {}, null, 2),
    '```',
    '',
    'Read-only audit: ADR-037, `docs/ops/estate-audit.md`. This issue closes itself after the probe reads ok for 24 hours.',
  ].join('\n');
}

const titleOf = (b) => `[${b.severity}] ${b.probe}: ${b.summary}`.slice(0, 200);
const idOf = (issue) => { const m = MARKER.exec(issue.body || ''); return m ? { fp: m[1], probe: m[2] } : null; };

/**
 * @param {{report: object, issues: object[], state: {okSince: object}, now: Date}} p
 *   issues: every auto-audit issue (open and closed) as the forge lists them.
 * @returns {{actions: object[], nextState: {okSince: object}}}
 */
function planActions({ report, issues, state, now }) {
  const actions = [];
  const okSince = { ...(state && state.okSince) };
  const breaches = collectBreaches(report);
  const byFp = new Map();
  for (const i of issues) {
    const id = idOf(i);
    if (!id) continue;
    const prev = byFp.get(id.fp);
    // Prefer an open issue; among equals, the newest.
    if (!prev || (prev.state !== 'open' && i.state === 'open') || (prev.state === i.state && i.number > prev.number)) byFp.set(id.fp, i);
  }
  const seen = new Set();
  for (const b of breaches) {
    seen.add(b.fp);
    delete okSince[b.fp];
    const issue = byFp.get(b.fp);
    if (!issue) actions.push({ type: 'create', fp: b.fp, title: titleOf(b), body: issueBody(b, report.generatedAt), labels: [LABEL, `severity:${b.severity}`] });
    else if (issue.state !== 'open') actions.push({ type: 'reopen', fp: b.fp, number: issue.number, comment: `Recurred: ${b.summary} (${report.generatedAt})` });
    else if (!(issue.title || '').startsWith(`[${b.severity}]`)) actions.push({ type: 'retitle', fp: b.fp, number: issue.number, title: titleOf(b), comment: `Severity is now ${b.severity}: ${b.summary}` });
  }
  const probeState = new Map(report.probes.map((p) => [p.id, p.state]));
  for (const [fp, issue] of byFp) {
    if (seen.has(fp) || issue.state !== 'open') continue;
    const probe = idOf(issue).probe;
    // `ok` or `breach` means the probe measured and this key is absent, so it recovered; anything else is unknown.
    const measured = probeState.get(probe);
    if (measured !== 'ok' && measured !== 'breach') { delete okSince[fp]; continue; }
    okSince[fp] = okSince[fp] || now.toISOString();
    if (now.getTime() - Date.parse(okSince[fp]) >= CLOSE_AFTER_OK_MS) {
      actions.push({ type: 'close', fp, number: issue.number, comment: `Probe \`${probe}\` has read ok since ${okSince[fp]} (24 h). Closing; it reopens if it recurs.` });
      delete okSince[fp];
    }
  }
  return { actions, nextState: { okSince } };
}

function client({ token, baseUrl = DEFAULT_GIT_HOST_URL, repo = REPO, fetchImpl = globalThis.fetch }) {
  const root = `${String(baseUrl).replace(/\/+$/, '')}/api/v3/repos/${repo}`;
  const headers = { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'GateTest-Estate-Audit/1.0' };
  async function call(method, path, body) {
    const res = await fetchImpl(`${root}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}`);
    return res.status === 204 ? null : res.json();
  }
  return {
    async listIssues() {
      const all = [];
      for (let page = 1; page <= 5; page++) {
        const rows = await call('GET', `/issues?state=all&labels=${LABEL}&per_page=100&page=${page}`);
        if (!Array.isArray(rows)) throw new Error('issues API answered a non-array');
        all.push(...rows.filter((r) => r && !r.pull_request));
        if (rows.length < 100) break;
      }
      return all;
    },
    create: (a) => call('POST', '/issues', { title: a.title, body: a.body, labels: a.labels }),
    patch: (n, fields) => call('PATCH', `/issues/${n}`, fields),
    comment: (n, text) => call('POST', `/issues/${n}/comments`, { body: text }),
  };
}

/** Apply a plan; every action is attempted once, failures are returned, never swallowed. */
async function applyActions(api, actions) {
  const done = [];
  const failed = [];
  for (const a of actions) {
    try {
      if (a.type === 'create') await api.create(a);
      else {
        if (a.type === 'reopen') await api.patch(a.number, { state: 'open' });
        if (a.type === 'retitle') await api.patch(a.number, { title: a.title });
        await api.comment(a.number, a.comment);
        if (a.type === 'close') await api.patch(a.number, { state: 'closed' });
      }
      done.push({ type: a.type, fp: a.fp });
    } catch (err) {
      failed.push({ type: a.type, fp: a.fp, error: err.message });
    }
  }
  return { done, failed };
}

module.exports = { LABEL, REPO, CLOSE_AFTER_OK_MS, auditToken, collectBreaches, planActions, client, applyActions, idOf };
