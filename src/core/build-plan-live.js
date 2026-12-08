'use strict';

/**
 * Zero-conflict per-item build-plan receipts and instant git-derived live status.
 * Imports planItemIdsInTitle, validatePlan, and summarisePlan from ./build-plan.
 */

const fs = require('node:fs');
const path = require('node:path');
const { planItemIdsInTitle, validatePlan, summarisePlan } = require('./build-plan');

const RECEIPTS_DIR = 'docs/plans/receipts';
const ALLOWED_RECEIPT_KEYS = new Set(['id', 'status', 'updated', 'since', 'note', 'evidence', 'gateEvidence', 'needs']);
const ALLOWED_EVIDENCE_KEYS = new Set(['commit', 'measured']);
const OVERLAY_KEYS = ['status', 'since', 'note', 'evidence', 'gateEvidence', 'needs'];
const RECEIPT_FILE_RE = /^(GT-[A-Z0-9]+\.\d+)\.json$/;
const ONLY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MERGE_PR_RE = /^Merge pull request #(\d+)\b/;
const SQUASH_PR_RE = /\(#(\d+)\)\s*$/;
const ANY_PR_RE = /#(\d+)\b/;
const HASH_PR_RE = /(?:^|[^\w:])#(\d+)\b/g;
const WORD_PR_RE = /\bPR\s+(\d+)\b/gi;
const HEX_SHA_RE = /(?:^|[^0-9a-f])([0-9a-f]{7,40})(?=$|[^0-9a-f])/gi;

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const cloneVal = (v) => (isObj(v) ? { ...v } : Array.isArray(v) ? [...v] : v);

function extractPrNumber(subject) {
  const s = String(subject || '');
  const m = MERGE_PR_RE.exec(s) || SQUASH_PR_RE.exec(s) || ANY_PR_RE.exec(s);
  return m ? Number(m[1]) : null;
}

function isCommitRecorded(item, commit) {
  if (!isObj(item)) return false;
  const ev = isObj(item.evidence) ? item.evidence : {};
  const text = [ev.commit, ev.measured, item.note].filter((s) => typeof s === 'string' && s).join('\n');
  if (!text) return false;
  const sha = typeof commit.sha === 'string' ? commit.sha.toLowerCase() : '';
  if (sha.length >= 7) {
    for (const m of text.matchAll(HEX_SHA_RE)) {
      const tok = m[1].toLowerCase();
      if (sha.startsWith(tok) || tok.startsWith(sha)) return true;
    }
  }
  if (Number.isInteger(commit.pr)) {
    for (const m of text.matchAll(HASH_PR_RE)) if (Number(m[1]) === commit.pr) return true;
    for (const m of text.matchAll(WORD_PR_RE)) if (Number(m[1]) === commit.pr) return true;
  }
  return false;
}

/** PURE. Fail-closed overlay of per-item receipts onto a shallow clone of basePlan. */
function applyPlanReceipts(basePlan, receipts = []) {
  if (!isObj(basePlan) || !Array.isArray(basePlan.items)) {
    return { plan: basePlan, problems: ['base build plan must be an object with an items array'], appliedIds: [] };
  }
  const items = basePlan.items.map((it) => (isObj(it) ? { ...it } : it));
  const plan = { ...basePlan, items };
  const byId = new Map();
  items.forEach((it, i) => { if (isObj(it) && typeof it.id === 'string') byId.set(it.id, i); });
  if (!Array.isArray(receipts)) return { plan, problems: ['receipts must be an array'], appliedIds: [] };

  const problems = [];
  const appliedIds = [];
  const seen = new Set();
  for (const entry of receipts) {
    if (!isObj(entry)) { problems.push(`receipt entry must be an object: ${JSON.stringify(entry)}`); continue; }
    const m = typeof entry.file === 'string' ? RECEIPT_FILE_RE.exec(entry.file) : null;
    if (!m) { problems.push(`receipt filename ${JSON.stringify(entry.file)} must match GT-<phase>.<n>.json`); continue; }
    const fileId = m[1];
    const r = entry.receipt;
    if (!isObj(r)) { problems.push(`receipt ${entry.file} must contain a JSON object`); continue; }
    if (r.id !== fileId) { problems.push(`receipt ${entry.file}: id ${JSON.stringify(r.id)} does not match filename ${fileId}`); continue; }
    const badKeys = Object.keys(r).filter((k) => !ALLOWED_RECEIPT_KEYS.has(k));
    if (badKeys.length) { problems.push(`receipt ${entry.file}: unknown key(s) ${badKeys.join(', ')}`); continue; }
    const badEv = hasOwn(r, 'evidence') && isObj(r.evidence) ? Object.keys(r.evidence).filter((k) => !ALLOWED_EVIDENCE_KEYS.has(k)) : [];
    if (badEv.length) { problems.push(`receipt ${entry.file}: unknown evidence key(s) ${badEv.join(', ')}`); continue; }
    if (seen.has(fileId)) { problems.push(`receipt ${entry.file}: duplicate receipt for ${fileId}`); continue; }
    seen.add(fileId);
    const idx = byId.get(fileId);
    if (idx === undefined) { problems.push(`receipt ${entry.file}: item ${fileId} does not exist in build-plan.json`); continue; }
    if (hasOwn(r, 'updated') && (typeof r.updated !== 'string' || !ONLY_DATE_RE.test(r.updated))) {
      problems.push(`receipt ${entry.file}: "updated" must be YYYY-MM-DD, got ${JSON.stringify(r.updated)}`); continue;
    }
    const next = { ...items[idx] };
    for (const k of OVERLAY_KEYS) if (hasOwn(r, k)) next[k] = cloneVal(r[k]);
    if (next.status !== 'done' && !hasOwn(r, 'evidence')) delete next.evidence;
    if (next.status === 'done' && !hasOwn(r, 'since')) delete next.since;
    items[idx] = next;
    if (r.updated && (typeof plan.updated !== 'string' || !ONLY_DATE_RE.test(plan.updated) || r.updated > plan.updated)) plan.updated = r.updated;
    appliedIds.push(fileId);
  }
  return { plan, problems, appliedIds };
}

/** FS loader for docs/plans/receipts/*.json; fail-closed on symlinks, EACCES, non-JSON, or bad JSON. */
function loadPlanReceipts(rootDir) {
  const dir = path.join(rootDir, RECEIPTS_DIR);
  let stat;
  try { stat = fs.lstatSync(dir); } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, receipts: [], problems: [] };
    return { exists: true, receipts: [], problems: [`NOT CHECKED: could not stat receipts dir (${RECEIPTS_DIR}): ${err.message}`] };
  }
  if (!stat.isDirectory()) return { exists: true, receipts: [], problems: [`${RECEIPTS_DIR} must be a real directory`] };
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (err) {
    return { exists: true, receipts: [], problems: [`NOT CHECKED: could not read receipts dir (${RECEIPTS_DIR}): ${err.message}`] };
  }
  const problems = [];
  const receipts = [];
  for (const ent of entries) {
    if (ent.name === 'README.md' && ent.isFile()) continue;
    if (ent.isSymbolicLink() || !ent.isFile()) { problems.push(`${RECEIPTS_DIR}/${ent.name}: unexpected directory, symlink, or special entry`); continue; }
    if (!ent.name.endsWith('.json')) { problems.push(`${RECEIPTS_DIR}/${ent.name}: unexpected non-JSON file in receipts directory`); continue; }
    try { receipts.push({ file: ent.name, receipt: JSON.parse(fs.readFileSync(path.join(dir, ent.name), 'utf8')) }); } catch (err) {
      problems.push(`${RECEIPTS_DIR}/${ent.name}: invalid JSON (${err.message})`);
    }
  }
  return { exists: true, receipts, problems };
}

/** PURE. Parse `SHA\tYYYY-MM-DD\tSUBJECT` lines into Map<itemId, Commit[]> (newest first, deduped). */
function parseGitPlanCommits(gitLogText) {
  const byItem = new Map();
  for (const line of String(gitLogText || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [rawSha = '', rawDate = '', ...rest] = line.split('\t');
    const sha = rawSha.trim();
    const subject = rest.join('\t').trim();
    if (!sha || !subject) continue;
    const ids = planItemIdsInTitle(subject);
    if (!ids.length) continue;
    const commit = { sha, shortSha: sha.slice(0, 9), date: rawDate.trim(), pr: extractPrNumber(subject), subject };
    for (const id of ids) {
      const list = byItem.get(id) || (byItem.set(id, []), byItem.get(id));
      if (!list.some((c) => c.sha === sha)) list.push(commit);
    }
  }
  return byItem;
}

/** PURE. Derive three-state validated live build-plan status, merged-PR drift, and in-flight PRs. */
function deriveLivePlanStatus(basePlan, { receipts = [], receiptProblems = [], gitCommits, openPrs = [], pathExists, now } = {}) {
  const applied = applyPlanReceipts(basePlan, receipts);
  const effectivePlan = applied.plan;
  const problems = [...receiptProblems, ...applied.problems, ...validatePlan(effectivePlan, { pathExists, now })];
  const summary = summarisePlan(effectivePlan);
  const byId = new Map();
  if (isObj(effectivePlan) && Array.isArray(effectivePlan.items)) for (const it of effectivePlan.items) if (isObj(it) && typeof it.id === 'string') byId.set(it.id, it);
  const driftChecked = gitCommits instanceof Map;
  const drift = [];
  if (driftChecked) {
    for (const [itemId, commits] of gitCommits.entries()) {
      const item = byId.get(itemId);
      const unrecordedCommits = (Array.isArray(commits) ? commits : []).filter((c) => !item || !isCommitRecorded(item, c));
      if (unrecordedCommits.length) drift.push({ id: itemId, status: item ? item.status : 'unknown', unrecordedCommits });
    }
  }
  const inFlight = {};
  for (const pr of Array.isArray(openPrs) ? openPrs : []) {
    if (!isObj(pr) || typeof pr.title !== 'string') continue;
    for (const id of planItemIdsInTitle(pr.title)) {
      (inFlight[id] || (inFlight[id] = [])).push({ number: pr.number ?? null, title: pr.title, headSha: pr.headSha || null, state: pr.state || 'open' });
    }
  }
  const status = problems.some((p) => !String(p).startsWith('NOT CHECKED:')) ? 'BLOCKED' : problems.length ? 'NOT CHECKED' : 'PASSED';
  return { status, problems, appliedReceiptIds: applied.appliedIds, summary, driftChecked, drift, inFlight, effectivePlan };
}

module.exports = { RECEIPTS_DIR, ALLOWED_RECEIPT_KEYS, ALLOWED_EVIDENCE_KEYS, applyPlanReceipts, loadPlanReceipts, parseGitPlanCommits, deriveLivePlanStatus };
