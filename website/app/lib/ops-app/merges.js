'use strict';

/**
 * GateTest Ops app — the merge queue and the merge action.
 *
 * GET  /merges: open PRs with CI state and whether an independent approval is
 *   recorded on the exact head, plus merged PRs (last 14 days) that never had
 *   one on the head that merged.
 * POST /merges/{n}/merge: refuses unless the PR is open, its head is exactly
 *   the head the phone saw, CI is green on that head and an approval is
 *   recorded on it; only then does it ask the host to merge. The host is told
 *   the verified head (`{ sha }`), and the head is re-read just before the
 *   call: a push in between is refused 409 head_changed, never merged.
 */

const { assessApproval } = require('./approval');
const { UNAPPROVED_MERGE_DAYS, MERGED_PR_CAP, MAIN_HISTORY_LIMIT } = require('./config');
const { mapLimit, reasonOf } = require('./util');

const CI_STATUS = { green: 'success', red: 'failure', pending: 'running' };
const ciStatusOf = (checks) => (checks && checks.ci && CI_STATUS[checks.ci.state]) || (checks && checks.ci && checks.ci.state) || 'unknown';
const isMergeGate = (r) => r && r.kind === 'workflow' && /merge gate/i.test(String(r.name || ''));

function runNumberOf(checks) {
  const runs = (checks && checks.check_runs) || [];
  const gate = runs.find((r) => isMergeGate(r) && r.run_number) || runs.find((r) => r.kind === 'workflow' && r.run_number);
  return gate ? Number(gate.run_number) : null;
}

const absoluteUrl = (webBase, pr) => `${String(webBase || '').replace(/\/+$/, '')}${pr.url || `/pulls/${pr.number}`}`;

/**
 * "Is this commit on main?", answered from main's newest MAIN_HISTORY_LIMIT
 * commits, read once per request and only when a merge of main is met. A
 * failed read throws every time it is asked (fail closed).
 */
function mainMembership(source) {
  let loaded = null;
  return async (sha) => {
    if (!loaded) loaded = Promise.resolve().then(() => source.mainCommits(MAIN_HISTORY_LIMIT)).then((list) => ({ set: new Set(list.map((c) => String(c.sha).toLowerCase())), full: list.length >= MAIN_HISTORY_LIMIT }));
    const { set, full } = await loaded;
    if (set.has(String(sha).toLowerCase())) return true;
    // A full window is only the newest part of main: absence there is "unknown" (null), not "not on main".
    return full ? null : false;
  };
}

/** Everything the gate needs about one open PR, or the reason it could not be read. */
async function inspectOpenPr(source, pr, isOnMain = mainMembership(source)) {
  const [detail, checks] = await Promise.all([source.getPr(pr.number), source.getChecks(pr.number)]);
  const head = String(checks.head_sha || '').toLowerCase();
  const approval = await assessApproval({ comments: detail.comments, head, getCommit: source.getCommit, isOnMain });
  return { detail, checks, head, approval };
}

/** Why this PR may not be merged right now; empty means it may. */
function blockersFor({ detail, checks, approval }) {
  const out = [];
  if (detail.state !== 'open') out.push(`PR is ${detail.state}, not open`);
  if (detail.isDraft) out.push('PR is a draft');
  if (detail.baseBranch !== 'main') out.push(`base branch is ${detail.baseBranch}, not main`);
  if (!(checks.ci && checks.ci.passed === true)) out.push(`CI is not green: ${(checks.ci && checks.ci.details) || 'no CI verdict'}`);
  if (!approval.onHead) out.push(approval.reason || 'no independent approval on this head');
  return out;
}

async function openPrRow(source, webBase, pr, isOnMain) {
  const base = { number: pr.number, title: pr.title, url: absoluteUrl(webBase, pr) };
  try {
    const seen = await inspectOpenPr(source, pr, isOnMain);
    const blockers = blockersFor(seen);
    return {
      row: {
        ...base, head: seen.head,
        ci: { status: ciStatusOf(seen.checks), runNumber: runNumberOf(seen.checks) },
        approval: { recorded: seen.approval.recorded, onHead: seen.approval.onHead },
        mergeable: blockers.length === 0, blockers,
      },
    };
  } catch (err) {
    return {
      row: { ...base, head: null, ci: { status: 'unknown', runNumber: null }, approval: { recorded: false, onHead: false }, mergeable: false, blockers: ['could not read this PR'] },
      notChecked: `PR #${pr.number}: ${reasonOf(err)}`,
    };
  }
}

/** The commits a merged PR could have been approved at: the merge commit and its parents. */
async function mergedHeads(source, detail) {
  const merge = String(detail.mergeCommitSha || '').toLowerCase();
  if (!merge) return { heads: [], guess: null };
  const commit = await source.getCommit(merge);
  const parents = (commit.parentShas || []).map((s) => String(s).toLowerCase());
  const other = parents.filter((p) => p !== String(detail.baseShaAtMerge || '').toLowerCase());
  return { heads: [merge, ...parents], guess: parents.length >= 2 && other.length === 1 ? other[0] : merge };
}

async function auditMergedPr(source, webBase, pr, isOnMain) {
  const detail = await source.getPr(pr.number);
  const { heads, guess } = await mergedHeads(source, detail);
  const approval = await assessApproval({ comments: detail.comments, head: heads, getCommit: source.getCommit, isOnMain });
  if (approval.onHead) return null;
  if (approval.notChecked) return { notChecked: `merged PR #${pr.number}: ${approval.reason}` };
  return { number: pr.number, title: pr.title, url: absoluteUrl(webBase, pr), mergedAt: detail.mergedAt || pr.mergedAt, head: guess };
}

/** Merged-to-main PRs from the last `days` days that have no approval on the merged head. */
async function findUnapprovedMerges({ source, webBase, now = new Date(), days = UNAPPROVED_MERGE_DAYS, cap = MERGED_PR_CAP }) {
  const since = now.getTime() - days * 86400000;
  const merged = (await source.listPrs('merged', 100))
    .filter((p) => p.baseBranch === 'main' && Date.parse(p.mergedAt) >= since)
    .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
  const examined = merged.slice(0, cap);
  const isOnMain = mainMembership(source);
  const notChecked = [];
  if (merged.length > cap) notChecked.push(`merged PRs: only the newest ${cap} of ${merged.length} were examined`);
  const results = await mapLimit(examined, 5, async (pr) => {
    try {
      const r = await auditMergedPr(source, webBase, pr, isOnMain);
      if (r && r.notChecked) { notChecked.push(r.notChecked); return null; }
      return r;
    } catch (err) { notChecked.push(`merged PR #${pr.number}: ${reasonOf(err)}`); return null; }
  });
  return { unapprovedMerges: results.filter(Boolean), notChecked };
}

async function buildMerges({ source, webBase, now = new Date() }) {
  const notChecked = [];
  let open = [];
  try { open = await source.listPrs('open', 100); } catch (err) { notChecked.push(`open PRs: ${reasonOf(err)}`); }
  const isOnMain = mainMembership(source);
  const rows = await mapLimit(open, 5, (pr) => openPrRow(source, webBase, pr, isOnMain));
  rows.forEach((r) => r.notChecked && notChecked.push(r.notChecked));
  let unapprovedMerges = null;
  try {
    const found = await findUnapprovedMerges({ source, webBase, now });
    unapprovedMerges = found.unapprovedMerges;
    notChecked.push(...found.notChecked);
  } catch (err) { notChecked.push(`merged PRs: ${reasonOf(err)}`); }
  const body = { prs: rows.map((r) => r.row), unapprovedMerges: unapprovedMerges || [] };
  if (notChecked.length) body.notChecked = notChecked;
  return body;
}

const refusal = (status, code, error) => ({ status, body: { error, code, merged: false, reason: error } });

/**
 * The merge action. `audit(outcome, detail)` records a row; the first call
 * ("started") must succeed or nothing is done (fail closed).
 */
async function performMerge({ source, number, head, audit }) {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) return refusal(400, 'bad_request', 'bad PR number');
  if (typeof head !== 'string' || !/^[0-9a-f]{40}$/i.test(head)) return refusal(400, 'bad_request', 'head must be the full 40-character sha');
  let seen;
  try { seen = await inspectOpenPr(source, { number: n }); } catch (err) { return refusal(502, 'host_unreachable', `could not read the PR: ${reasonOf(err)}`); }
  if (seen.detail.state !== 'open') return refusal(409, 'not_open', `PR is ${seen.detail.state}, not open`);
  if (seen.head !== head.toLowerCase()) return refusal(409, 'head_changed', 'the PR head changed since you looked');
  const blockers = blockersFor(seen);
  if (blockers.length) {
    const code = !(seen.checks.ci && seen.checks.ci.passed === true) ? 'ci_not_green' : 'no_approval';
    return refusal(403, code, blockers.join('; '));
  }
  await audit('started', `merge #${n} at ${seen.head}`);
  // Re-read the head right before asking: a push since the checks above must not merge unchecked code.
  try {
    const fresh = await inspectOpenPr(source, { number: n });
    if (fresh.head !== seen.head) { await audit('failed', `head moved to ${fresh.head.slice(0, 8)} before the merge`); return refusal(409, 'head_changed', 'the PR head changed since you looked'); }
    // Same head, but a new review comment or a CI verdict that turned red since the checks above must not merge.
    const now = blockersFor(fresh);
    if (now.length) {
      await audit('failed', `changed before the merge: ${now.join('; ')}`);
      const ci = !(fresh.checks.ci && fresh.checks.ci.passed === true);
      return refusal(409, ci ? 'ci_changed' : 'review_changed', `changed since you looked: ${now.join('; ')}`);
    }
  } catch (err) { await audit('failed', reasonOf(err)); return refusal(502, 'host_unreachable', `could not re-read the PR: ${reasonOf(err)}`); }
  let res;
  try { res = await source.merge(n, seen.head); } catch (err) { await audit('failed', reasonOf(err)); return refusal(502, 'host_unreachable', 'the host did not answer the merge'); }
  const data = (res && res.data) || {};
  if (res && res.status >= 200 && res.status < 300 && data.merged === true) {
    const sha = data.sha || data.mergeCommitSha || null;
    await audit('merged', sha);
    return { status: 200, body: { merged: true, sha } };
  }
  const reason = String(data.reason || data.message || `host answered HTTP ${res && res.status}`).slice(0, 300);
  await audit('refused_by_host', reason);
  return { status: 200, body: { merged: false, reason } };
}

module.exports = { buildMerges, performMerge, findUnapprovedMerges, blockersFor, ciStatusOf, runNumberOf };
