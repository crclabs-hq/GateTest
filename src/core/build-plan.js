'use strict';

/**
 * The live build plan (docs/plans/build-plan.json) and the checks that keep it
 * honest. Mirrors Gluecron's capacity-plan ledger (src/lib/capacity-plan.ts in
 * ccantynz/Gluecron.com) so the two plans read, validate and hand over the
 * same way.
 *
 * Why (Craig, 2026-10-26): one live plan, finished end to end, and "exceptional
 * hygiene zero code rot". Chat history, pins and scheduled tasks all die with
 * an account; only this repository survives a switch. So the state of the
 * work lives in one file, the PR that completes an item flips its status in
 * the same change (its title carries the id: "[GT-0.1] ..."), and CI refuses a
 * ledger that claims more than it can show: a done item names the commit and
 * says what was measured, a blocked item names what blocks it, a decision
 * that is decided records its answer, and a path an item cites exists.
 *
 * Pure (Doctrine #1, #4): validatePlan takes the parsed JSON plus the two
 * things it cannot know (does this path exist, what time is it) and returns
 * one sentence per problem. Nothing here reads a file, so the test can plant a
 * bad plan for every rule. A check whose input was not supplied says so as a
 * problem; it never passes quietly (three-state: clean, found, not checked).
 */

const PLAN_PATH = 'docs/plans/build-plan.json';

const ITEM_STATUSES = Object.freeze(['open', 'in_progress', 'blocked', 'done']);
const DECISION_STATUSES = Object.freeze(['open', 'decided']);

/** An in_progress item older than this with no note has gone stale. */
const STALE_IN_PROGRESS_DAYS = 14;
/** How many next items summarisePlan lists per phase. */
const NEXT_PER_PHASE = 3;

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/;
const ONLY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const DECISION_ID_RE = /^D-[A-Z0-9]+$/;
const RULE_ID_RE = /^R\d+$/;
/** An item id: GT-<phase>.<n>. The phase part must be a listed phase. */
const ITEM_ID_RE = /^GT-([A-Z0-9]+)\.(\d+)$/;
/**
 * THE one definition of the `[GT-x.y]` tag a PR title carries to name the plan
 * item it works on. Global, so use planItemIdsInTitle() rather than test().
 */
const TITLE_ID_RE = /\[(GT-[A-Z0-9]+\.\d+)\]/g;
/** gluecron:CAP-1.1, gluecron:#6792, tallrig:#16349, tallrig:compute-tier-stage-1 */
const EXTERNAL_ID_RE = /^(?:gluecron|tallrig):(?:CAP-[A-Z0-9]+\.\d+|#\d+|[a-z][a-z0-9-]*)$/;

/** Top-level directories a backticked repo path may start with. */
const PATH_ROOTS = ['docs', 'scripts', 'tests', 'src', 'bin', 'website', '.merjax', '.gluecron', '.github', '.claude', // retired-ok: compatibility workflow root
  'integrations', 'packages', 'vscode-extension', 'reliability-corpus', 'data', 'apps', 'config'];
const BACKTICKED_RE = /`([^`\n]+)`/g;

function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/** PURE. The plan item ids a PR title names, in order, without repeats. */
function planItemIdsInTitle(title) {
  return [...new Set([...String(title).matchAll(TITLE_ID_RE)].map((m) => m[1]))];
}

/** A literal repo path: a known root, a slash, and no glob, placeholder or space. */
function isLiteralRepoPath(raw) {
  return raw.includes('/') && !/[\s*<>{}$|]/.test(raw) && PATH_ROOTS.includes(raw.split('/')[0]);
}

/**
 * PURE. Repo paths cited in backticks: they start at a known top-level
 * directory, carry no glob, placeholder or space, and may end in :line.
 * Backticks are required on purpose: a file an item is going to create is
 * named in plain words and starts being checked the day someone backticks it.
 */
function backtickedRepoPaths(text) {
  const found = [];
  for (const m of String(text).matchAll(BACKTICKED_RE)) {
    const raw = m[1].replace(/:\d+(?:-\d+)?$/, '');
    if (isLiteralRepoPath(raw)) found.push(raw);
  }
  return [...new Set(found)];
}

function checkRules(raw, problems) {
  const seen = new Set();
  for (const r of raw.rules) {
    if (!isObject(r) || !nonEmpty(r.id) || !RULE_ID_RE.test(r.id) || !nonEmpty(r.text)) {
      problems.push(`a rule needs an id like "R1" and its text: ${JSON.stringify(r)}`);
      continue;
    }
    if (seen.has(r.id)) problems.push(`rule ${r.id} appears twice`);
    seen.add(r.id);
  }
}

function checkPhases(raw, problems) {
  const phases = new Map();
  for (const p of raw.phases) {
    const ok = isObject(p) && nonEmpty(p.id) && nonEmpty(p.title) && nonEmpty(p.gate) && typeof p.requiresGateEvidence === 'boolean';
    if (!ok) {
      problems.push(`a phase needs id, title, gate and requiresGateEvidence: ${JSON.stringify(p)}`);
      continue;
    }
    if (phases.has(p.id)) problems.push(`phase ${p.id} appears twice`);
    phases.set(p.id, p);
  }
  return phases;
}

function checkDecisions(raw, problems) {
  const decisions = new Map();
  for (const d of raw.decisions) {
    if (!isObject(d) || !nonEmpty(d.id) || !nonEmpty(d.question)) {
      problems.push(`a decision needs an id and its question: ${JSON.stringify(d)}`);
      continue;
    }
    if (!DECISION_ID_RE.test(d.id)) problems.push(`decision ${d.id}: the id must look like D-A or D-12`);
    if (decisions.has(d.id)) problems.push(`decision ${d.id} appears twice`);
    if (!DECISION_STATUSES.includes(d.status)) {
      problems.push(`decision ${d.id}: status must be "decided" or "open", not ${JSON.stringify(d.status)}`);
    } else if (d.status === 'decided') {
      if (!nonEmpty(d.date) || !ONLY_DATE_RE.test(d.date)) problems.push(`decision ${d.id} is decided but has no date (YYYY-MM-DD)`);
      if (!nonEmpty(d.answer)) problems.push(`decision ${d.id} is decided but records no answer`);
    }
    decisions.set(d.id, d);
  }
  return decisions;
}

/** Returns the needs that are real references; reports the others. */
function checkNeeds(id, needs, decisions, problems) {
  if (needs === undefined) return [];
  if (!Array.isArray(needs) || !needs.every(nonEmpty)) {
    problems.push(`item ${id}: "needs" must be a list of decision ids or external ids`);
    return [];
  }
  for (const n of needs) {
    if (n.startsWith('D-')) {
      if (!decisions.has(n)) problems.push(`item ${id} needs decision ${n}, which is not in the ledger`);
    } else if (!EXTERNAL_ID_RE.test(n)) {
      problems.push(`item ${id}: needs entry ${JSON.stringify(n)} is neither a decision id (D-A) nor an external id (gluecron:CAP-1.1, tallrig:#16349)`);
    }
  }
  return needs;
}

function checkDone(id, it, problems) {
  const ev = it.evidence;
  if (!isObject(ev) || !nonEmpty(ev.commit) || !SHA_RE.test(ev.commit)) {
    problems.push(`item ${id} is done but has no evidence.commit (the merged commit sha)`);
  }
  if (!isObject(ev) || !nonEmpty(ev.measured) || !DATE_RE.test(ev.measured)) {
    problems.push(`item ${id} is done but has no dated evidence.measured (what was measured, and when)`);
  }
}

function checkBlocked(id, needs, decisions, it, problems) {
  const waiting = needs.some((n) => (n.startsWith('D-') ? decisions.get(n)?.status === 'open' : EXTERNAL_ID_RE.test(n)));
  if (!waiting && !nonEmpty(it.note)) {
    problems.push(`item ${id} is blocked but names no blocker: put an open decision or an external id in "needs", or say what blocks it in "note"`);
  }
}

function checkInProgress(id, it, now, problems) {
  if (!nonEmpty(it.since) || !ONLY_DATE_RE.test(it.since)) {
    problems.push(`item ${id} is in_progress but has no "since" date (YYYY-MM-DD)`);
    return;
  }
  if (now === undefined) return;
  const age = (now - Date.parse(`${it.since}T00:00:00Z`)) / DAY_MS;
  if (age > STALE_IN_PROGRESS_DAYS && !nonEmpty(it.note)) {
    problems.push(`item ${id} has been in_progress since ${it.since} (${Math.floor(age)} days) with no note: say what is happening, or set it back to open`);
  }
}

function checkCitedPaths(id, it, pathExists, problems) {
  if (pathExists === undefined) return;
  for (const p of backtickedRepoPaths(`${it.title}\n${it.proof}`)) {
    if (!pathExists(p)) problems.push(`item ${id} cites ${p}, which does not exist in this checkout`);
  }
}

function checkItem(it, ctx) {
  const { phases, decisions, ids, problems, pathExists, now } = ctx;
  if (!isObject(it) || !nonEmpty(it.id)) {
    problems.push(`an item needs an id: ${JSON.stringify(it)}`);
    return;
  }
  const id = it.id;
  if (ids.has(id)) problems.push(`item ${id} appears twice`);
  ids.add(id);

  const phase = nonEmpty(it.phase) ? phases.get(it.phase) : undefined;
  const m = ITEM_ID_RE.exec(id);
  if (!m) problems.push(`item ${id}: the id must look like GT-<phase>.<n>`);
  if (!phase) problems.push(`item ${id}: phase ${JSON.stringify(it.phase)} is not a listed phase`);
  else if (m && m[1] !== phase.id) problems.push(`item ${id}: the id must read GT-${phase.id}.<n> for phase ${phase.id}`);
  if (!nonEmpty(it.title)) problems.push(`item ${id} has no title`);
  if (!nonEmpty(it.proof)) problems.push(`item ${id} has no proof line (how we will know it is done)`);
  if (!nonEmpty(it.source)) problems.push(`item ${id} has no source (where the work came from)`);

  const needs = checkNeeds(id, it.needs, decisions, problems);
  checkCitedPaths(id, it, pathExists, problems);
  if (!ITEM_STATUSES.includes(it.status)) {
    problems.push(`item ${id}: status must be one of ${ITEM_STATUSES.join(', ')}, not ${JSON.stringify(it.status)}`);
    return;
  }
  if (it.status === 'done') checkDone(id, it, problems);
  if (it.status === 'blocked') checkBlocked(id, needs, decisions, it, problems);
  if (it.status === 'in_progress') checkInProgress(id, it, now, problems);
  if ((it.status === 'in_progress' || it.status === 'done') && phase && phase.requiresGateEvidence) {
    if (!nonEmpty(it.gateEvidence) || !DATE_RE.test(it.gateEvidence)) {
      problems.push(`item ${id} has started, but phase ${phase.id} opens only on a measured gate: record the dated measurement in "gateEvidence"`);
    }
  }
}

/**
 * PURE. Everything wrong with a parsed ledger, one sentence each; empty when
 * it is sound. Never throws, whatever it is given.
 *
 * @param {unknown} raw  the parsed build-plan.json
 * @param {{pathExists?: (repoPath: string) => boolean, now?: number|Date}} [opts]
 *   pathExists decides whether a cited repo path exists; now is the clock.
 *   Leaving either out is reported as a problem, never skipped quietly.
 */
function validatePlan(raw, opts = {}) {
  if (!isObject(raw)) return ['the ledger is not a JSON object'];
  const problems = [];
  for (const key of ['goals', 'rules', 'phases', 'items', 'decisions']) {
    if (!Array.isArray(raw[key])) problems.push(`"${key}" must be an array`);
  }
  for (const key of ['plan', 'title']) {
    if (!nonEmpty(raw[key])) problems.push(`"${key}" must be a non-empty string`);
  }
  if (problems.length > 0) return problems;

  const pathExists = typeof opts.pathExists === 'function' ? opts.pathExists : undefined;
  const nowMs = opts.now instanceof Date ? opts.now.getTime() : opts.now;
  const now = Number.isFinite(nowMs) ? nowMs : undefined;
  if (pathExists === undefined) problems.push('NOT CHECKED: no pathExists was supplied, so the repo paths items cite were not checked');
  if (now === undefined) problems.push('NOT CHECKED: no clock (now) was supplied, so stale in_progress items were not checked');

  checkRules(raw, problems);
  const phases = checkPhases(raw, problems);
  const decisions = checkDecisions(raw, problems);
  const ctx = { phases, decisions, ids: new Set(), problems, pathExists, now };
  for (const it of raw.items) checkItem(it, ctx);
  return problems;
}

function bump(map, key, status) {
  const row = map[key] || (map[key] = { open: 0, in_progress: 0, blocked: 0, done: 0, total: 0 });
  if (status in row) row[status] += 1;
  row.total += 1;
}

/** An item waits when a needs entry is an open decision or an external id. */
function isWaiting(it, openDecisions) {
  return (it.needs || []).some((n) => (n.startsWith('D-') ? openDecisions.has(n) : true));
}

/**
 * PURE. What a fresh session needs from the plan: counts by phase and status,
 * the next open items per phase (open, and not waiting on an open decision or
 * an external id), and the decisions waiting on Craig with the items each one
 * holds up. For the pin, the session-end hook and the handover. Lists whatever
 * is well-formed; run validatePlan for the verdict on the file.
 */
function summarisePlan(raw) {
  const empty = { counts: { total: 0, byStatus: {}, byPhase: {} }, next: {}, waitingOnCraig: [] };
  if (!isObject(raw) || !Array.isArray(raw.items) || !Array.isArray(raw.decisions)) return empty;
  const items = raw.items.filter((i) => isObject(i) && nonEmpty(i.id));
  const decisions = raw.decisions.filter((d) => isObject(d) && nonEmpty(d.id));
  const openDecisions = new Set(decisions.filter((d) => d.status === 'open').map((d) => d.id));

  const byPhase = {};
  const byStatus = {};
  const next = {};
  for (const it of items) {
    bump(byPhase, it.phase, it.status);
    byStatus[it.status] = (byStatus[it.status] || 0) + 1;
    const list = next[it.phase] || (next[it.phase] = []);
    if (it.status === 'open' && !isWaiting(it, openDecisions) && list.length < NEXT_PER_PHASE) {
      list.push({ id: it.id, title: it.title, proof: it.proof });
    }
  }
  for (const phase of Object.keys(next)) if (next[phase].length === 0) delete next[phase];

  const waitingOnCraig = decisions
    .filter((d) => d.status === 'open')
    .map((d) => ({
      id: d.id,
      question: d.question,
      recommendation: d.recommendation || null,
      blocks: items.filter((it) => it.status !== 'done' && (it.needs || []).includes(d.id)).map((it) => it.id),
    }));
  return { counts: { total: items.length, byStatus, byPhase }, next, waitingOnCraig };
}

module.exports = {
  PLAN_PATH,
  ITEM_STATUSES,
  DECISION_STATUSES,
  STALE_IN_PROGRESS_DAYS,
  NEXT_PER_PHASE,
  ITEM_ID_RE,
  TITLE_ID_RE,
  EXTERNAL_ID_RE,
  planItemIdsInTitle,
  backtickedRepoPaths,
  validatePlan,
  summarisePlan,
};
