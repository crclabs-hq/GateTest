'use strict';

/**
 * The paid fix worklist: /api/scan/fix fixes only findings that belong to the stored scan the
 * customer paid for (Craig 2026-11-22). The client never supplies text the server trusts.
 *
 *   store      the `scans` row of the checkout session (the same row /api/scan/status reads); its
 *              `results` hold every module's structured findings. Stripe metadata holds counts only,
 *              so it can never answer here: no row, no database or an unreadable row is `not_checked`.
 *   identity   findingIdOf(module, file, line, message): one id, computed from stored fields, never
 *              from client text. /api/scan/status lists it beside each stored finding.
 *   selection  `findingIds` narrows the stored list. An old client that still sends `issues` has its
 *              text ignored: each item is matched by (module, file, line) against the stored scan and
 *              the STORED finding is what gets fixed. Unmatched items are refused and named.
 *   tenant     the stored row's repository must be the repository the session was bought for.
 *
 * Pure of the HTTP framework: the route wraps the verdicts. Nothing here reads or writes a secret,
 * and a refusal names only what the caller itself sent (an id, or a file, line and module).
 */

const crypto = require('node:crypto');
const { extractIssuesFromModules } = require('./issue-extractor.ts');
const { canonicalRepo } = require('./paid-session');

const MAX_SELECTION = 1000;
const MAX_ECHO = 200;
const LEGACY_NOTE = 'This request listed findings by text. The text was ignored: each item was matched by module, file and line against the scan you paid for, and the stored finding was fixed. Send findingIds (listed by /api/scan/status) or no selection instead; text lists stop being accepted in a later release.';

const lineKey = (line) => (Number.isSafeInteger(line) && line > 0 ? line : 0);
const echo = (v) => String(v == null ? '' : v).slice(0, MAX_ECHO);

/** The one identity of a stored finding: a hash of the engine's own fields. */
function findingIdOf(module, file, line, message) {
  const h = crypto.createHash('sha256').update([module, file, lineKey(line), message].map(String).join('\u0000')).digest('hex');
  return `f_${h.slice(0, 20)}`;
}

/** Copy of the stored modules with an `id` on each structured finding (what /api/scan/status returns). */
function withFindingIds(modules) {
  if (!Array.isArray(modules)) return modules;
  return modules.map((m) => {
    if (!m || !Array.isArray(m.findings)) return m;
    return { ...m, findings: m.findings.map((f) => ({ ...f, id: findingIdOf(m.name, f && f.file, f && f.line, f && f.message) })) };
  });
}

/** The stored, fixable findings of one scan, each with its id. */
function storedWorklist(modules) {
  const { fixable } = extractIssuesFromModules(Array.isArray(modules) ? modules : []);
  return fixable.map((i) => ({ ...i, id: findingIdOf(i.module, i.file, i.line, i.issue) }));
}

/** Validate a stored `scans` row returned by SQL into the canonical found/not_checked shape. */
function parseStoredScanRow(rows) {
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { state: 'not_checked', reason: 'no_stored_scan' };
  if (row.status !== 'completed') return { state: 'not_checked', reason: 'scan_not_complete' };
  let results = row.results;
  if (typeof results === 'string') {
    try { results = JSON.parse(results); } catch { return { state: 'not_checked', reason: 'store_unreadable' }; } // error-ok: reported as not_checked
  }
  if (!Array.isArray(results)) return { state: 'not_checked', reason: 'store_unreadable' };
  const repo = canonicalRepo(row.repo_url);
  return { state: 'found', repoKey: repo ? repo.key : null, modules: results };
}

/**
 * Read the stored scan of a checkout session. Never throws.
 * @returns {Promise<{state:'found', repoKey:string|null, modules:object[]} | {state:'not_checked', reason:string}>}
 */
async function loadStoredScan(sql, sessionId) {
  if (typeof sql !== 'function') return { state: 'not_checked', reason: 'no_database' };
  let rows;
  try {
    rows = await sql`SELECT repo_url, status, results FROM scans WHERE session_id = ${String(sessionId)} LIMIT 1`;
  } catch (err) { // error-ok: an unreadable store is "not checked", reported by the caller
    console.warn('[paid-fix-worklist] stored scan read failed:', err instanceof Error ? err.name : 'error');
    return { state: 'not_checked', reason: 'store_unreadable' };
  }
  return parseStoredScanRow(rows);
}

function matchLegacy(item, stored) {
  if (!item || typeof item !== 'object') return [];
  if (typeof item.id === 'string') return stored.filter((s) => s.id === item.id);
  return stored.filter((s) => s.module === item.module && s.file === item.file && lineKey(s.line) === lineKey(item.line));
}

/**
 * Decide the worklist. `selection` is `{ findingIds?: unknown, issues?: unknown }` straight from the body.
 * @returns {{ok:true, worklist:object[], refused:object[], legacy:boolean} | {ok:false, status:number, body:object}}
 */
function decideWorklist(stored, selection) {
  const sel = selection || {};
  const hasIds = Array.isArray(sel.findingIds);
  const hasLegacy = Array.isArray(sel.issues) && sel.issues.length > 0;
  if (sel.findingIds !== undefined && !hasIds) return bad('findingIds must be a list of finding ids');
  if ((hasIds ? sel.findingIds.length : 0) + (hasLegacy ? sel.issues.length : 0) > MAX_SELECTION) return bad('too many findings selected');
  const picked = new Map();
  const refused = [];
  const take = (s) => { if (!picked.has(s.id)) picked.set(s.id, s); };
  if (hasIds) {
    for (const id of sel.findingIds) {
      const hit = typeof id === 'string' ? stored.filter((s) => s.id === id) : [];
      if (hit.length === 0) refused.push({ id: echo(id), reason: 'not_in_stored_scan' });
      hit.forEach(take);
    }
  }
  if (hasLegacy) {
    for (const item of sel.issues) {
      const hit = matchLegacy(item, stored);
      if (hit.length === 0) refused.push({ file: echo(item && item.file), line: lineKey(item && item.line), module: echo(item && item.module), reason: 'not_in_stored_scan' });
      hit.forEach(take);
    }
  } else if (!hasIds) {
    stored.forEach(take);
  }
  const worklist = [...picked.values()].map((s) => ({ file: s.file, issue: s.issue, module: s.module, ...(s.line ? { line: s.line } : {}) }));
  if (worklist.length === 0) {
    return { ok: false, status: 400, body: { status: 'refused', reason: 'no_valid_findings', error: 'None of the selected findings belong to the scan you paid for, so nothing was run and nothing was charged.', refused } };
  }
  return { ok: true, worklist, refused, legacy: hasLegacy };
}

function bad(error) {
  return { ok: false, status: 400, body: { status: 'refused', reason: 'bad_selection', error } };
}

/**
 * The whole decision for one paid fix request: tenant scope, then the worklist.
 * @param {{state:string}} loaded loadStoredScan's answer
 * @param {string} targetKey the repository the session was bought for (paid-session.js)
 */
function planPaidFix(loaded, targetKey, selection) {
  if (!loaded || loaded.state !== 'found') {
    return { ok: false, status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '10' }, body: { state: 'not_checked', status: 'not_checked', reason: (loaded && loaded.reason) || 'store_unreadable', error: 'We could not read the scan you paid for just now, so nothing was run and nothing was charged. Try again in a moment.' } };
  }
  if (!loaded.repoKey || loaded.repoKey !== targetKey) {
    return { ok: false, status: 403, body: { status: 'refused', reason: 'scan_other_repo', error: 'The stored scan for this purchase is not for this repository, so nothing was run.' } };
  }
  const decided = decideWorklist(storedWorklist(loaded.modules), selection);
  return decided.ok ? { ...decided, baseline: baselineByModule(loaded.modules) } : decided;
}

/**
 * The scanner gate's baseline (module -> the finding strings the scan stored), from the stored scan:
 * a paid session never supplies it. Modules with no stored detail are omitted.
 */
function baselineByModule(modules) {
  const out = {};
  for (const m of Array.isArray(modules) ? modules : []) {
    if (!m || typeof m.name !== 'string' || !Array.isArray(m.details)) continue;
    const lines = m.details.filter((d) => typeof d === 'string');
    if (lines.length > 0) out[m.name] = lines;
  }
  return out;
}

/**
 * The request a paid session runs as: a FRESH object built from an explicit allow-list, so a body field
 * added to the route later (or sent by a client) cannot reach the hydrator, a prompt or the PR by default.
 *   server-derived  issues (stored worklist), originalFindingsByModule (stored baseline), tier (the paid binding),
 *                   originalFileContents / runtimeEvents (always absent: the server reads the repository itself,
 *                   and no server-side runtime-event source is bound to a customer)
 *   identifiers     repoUrl (bound to the session by decidePaidSession), sessionId (verified paid)
 *   credentials     customerPat, anthropicApiKey (one request, never stored; shape-checked by the route)
 *   validated       model (resolveModelChoice allow-list), consensus (=== true only)
 */
function buildPaidInput(body, plan, paidTier) {
  const b = body && typeof body === 'object' ? body : {};
  return {
    repoUrl: b.repoUrl,
    sessionId: b.sessionId,
    tier: paidTier,
    issues: plan.worklist,
    originalFindingsByModule: plan.baseline,
    originalFileContents: undefined,
    runtimeEvents: undefined,
    customerPat: b.customerPat,
    anthropicApiKey: b.anthropicApiKey,
    model: b.model,
    consensus: b.consensus === true,
  };
}

/** The fields added to the route's answer; empty when the request was clean. */
function notesFor(plan) {
  const notes = {};
  if (plan.refused && plan.refused.length) notes.refusedFindings = plan.refused;
  if (plan.legacy) notes.legacyIssueList = { ignoredClientText: true, message: LEGACY_NOTE };
  return notes;
}

/** The same response with the notes merged into its JSON body; non-JSON or note-less answers pass unchanged. */
async function withWorklistNotes(res, plan) {
  const notes = notesFor(plan);
  if (Object.keys(notes).length === 0) return res;
  try {
    const body = await res.clone().json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return res;
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    return Response.json({ ...body, ...notes }, { status: res.status, headers });
  } catch { return res; } // error-ok: the answer is still delivered, only the notes are dropped
}

module.exports = { buildPaidInput, baselineByModule, findingIdOf, withFindingIds, storedWorklist, parseStoredScanRow, loadStoredScan, decideWorklist, planPaidFix, notesFor, withWorklistNotes, LEGACY_NOTE, MAX_SELECTION };
