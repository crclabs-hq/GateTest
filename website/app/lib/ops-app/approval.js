'use strict';

/**
 * GateTest Ops app — "is there an independent approval on this exact head?"
 *
 * ONE definition (Doctrine #4). The convention is the one the PRs on
 * ccantynz/gatetest actually use, read from #6785, #6790, #6795, #6803,
 * #6878 and the 2026-10-16/17 batch (#6488 #6507 #6521 #6525):
 *
 *   A verdict comment OPENS with "Independent [adversarial] [re-]review"
 *   (after stripping markdown #, * and _), and its first line carries the
 *   verdict: APPROVE (or "approve @ <sha>"), or CHANGES NEEDED.
 *
 *     "**Independent adversarial re-review: APPROVE on head `c8d1a51c`.** ..."
 *     "**Independent review: APPROVE.** ... It reviewed head `72b23753` against base `b10bfd77`."
 *     "Independent review — approve @ b55a22069d9c0..."          (older form, 40 hex)
 *     "**Independent review: CHANGES NEEDED. Do not merge.** ... head `7dbe8818` ..."
 *
 *   The head a verdict covers is the first hex run (7-40) written directly
 *   after the word "head" or after "approve @" — never a base or "main" sha.
 *   Comments that merely QUOTE an approval ("The independent approve @ e76c
 *   is recorded above", "Merge contract: ...", "Merge-commit check: ok @")
 *   do not open with the phrase, so they are not verdicts.
 *
 *   Verdicts are read in time order and the LAST one decides: a CHANGES
 *   NEEDED after the last APPROVE means not approved.
 *
 *   Only comments by an approved author count, APPROVE and CHANGES NEEDED
 *   alike (APPROVER_LOGINS in config.js: the repo owner's login). A comment
 *   from anyone else is ignored whatever it says, so an outsider can neither
 *   forge an approval nor block a merge.
 *
 *   Approval is "on head" when its sha is the head (prefix match, 8+ chars,
 *   the length the reviews post), or the head is a later commit and every
 *   commit from the head back to the approved sha is a merge of main: two or
 *   more parents, message "Merge ... main ...", AND every parent after the
 *   first is a commit proven to be on main (`isOnMain`, read from main's
 *   history) — the shape #6795's head 1539a24d had over its approved
 *   c8d1a51c. Any other commit in between, a parent not on main, or a failed
 *   read (commit or main's history) means NOT on head, with a reason. With no
 *   `isOnMain` supplied nothing is a merge of main: fail closed.
 *
 * Known limits:
 *  - Reviewer agents and the owner share one Gluecron account, so the author
 *    of a comment cannot prove independence; the author allow-list, the
 *    phrase and the exact sha are the only evidence this function can check.
 *  - A merge of main can still carry hand edits in its conflict resolution.
 *    The parents are proven, the tree is not diffed against a clean merge.
 *  - Main's history is read to a bounded depth (MAIN_HISTORY_LIMIT); a merge
 *    of a main commit older than that is not trusted.
 */

const { APPROVER_LOGINS } = require('./config');

const MIN_SHA = 8;
const MAX_WALK = 30;
const OPENING_RE = /^independent\s+(?:adversarial\s+)?(?:re-)?review\b/i;
const HEAD_AFTER_WORD_RE = /\bhead\s+`?([0-9a-f]{8,40})\b/i;
const HEAD_AFTER_APPROVE_RE = /\bapprove\s*@\s*`?([0-9a-f]{8,40})\b/i;

const stripMarkdown = (line) => line.replace(/^[\s#*_>`-]+/, '');

/** { verdict:'approve'|'changes'|null, sha } for one comment body. */
function parseVerdict(body) {
  const lines = String(body || '').split('\n');
  const first = stripMarkdown(lines.find((l) => l.trim()) || '');
  if (!OPENING_RE.test(first)) return { verdict: null, sha: null };
  if (/\bchanges\s+needed\b/i.test(first)) return { verdict: 'changes', sha: null };
  if (!/\bapprove\b/i.test(first)) return { verdict: null, sha: null };
  const paragraph = String(body).trim().slice(0, 600);
  const found = [HEAD_AFTER_WORD_RE, HEAD_AFTER_APPROVE_RE]
    .map((re) => re.exec(paragraph))
    .filter(Boolean)
    .sort((a, b) => a.index - b.index)[0];
  return { verdict: 'approve', sha: found ? found[1].toLowerCase() : null };
}

const authorOf = (c) => String((c.author && (c.author.username || c.author.login)) || '').toLowerCase();
const isBot = (c) => /\[bot\]$/i.test(authorOf(c));

/**
 * The deciding verdict among a PR's comments: the last one, in time order.
 * Only comments by `approvers` are read at all.
 */
function lastVerdict(comments, approvers = APPROVER_LOGINS) {
  const allowed = new Set(approvers.map((a) => String(a).toLowerCase()));
  const verdicts = (Array.isArray(comments) ? comments : [])
    .filter((c) => c && !isBot(c) && allowed.has(authorOf(c)) && (!c.moderationStatus || c.moderationStatus === 'approved'))
    .map((c, i) => ({ c, i, ...parseVerdict(c.body) }))
    .filter((v) => v.verdict)
    .sort((a, b) => (Date.parse(a.c.createdAt) || 0) - (Date.parse(b.c.createdAt) || 0) || a.i - b.i);
  const last = verdicts[verdicts.length - 1];
  return last ? { verdict: last.verdict, sha: last.sha, commentId: last.c.id || null, at: last.c.createdAt || null } : null;
}

const sameSha = (a, b) => a.length >= MIN_SHA && b.length >= MIN_SHA && (a.startsWith(b) || b.startsWith(a));
const looksLikeMergeOfMain = (c) => Array.isArray(c.parentShas) && c.parentShas.length >= 2 && /^Merge\b.*\bmain\b/i.test(String(c.message || '').split('\n')[0]);

/** A merge of main: the message says so and every non-first parent is really on main. Throws if main cannot be read. */
async function isMergeOfMain(commit, isOnMain) {
  if (!looksLikeMergeOfMain(commit) || typeof isOnMain !== 'function') return false;
  for (const parent of commit.parentShas.slice(1)) {
    const onMain = await isOnMain(String(parent).toLowerCase());
    // null is "not in the window I read, and the window is not all of main": not checked, never a verdict.
    if (onMain === null) throw Object.assign(new Error('parent older than the main window'), { code: 'outside_window' });
    if (!onMain) return false;
  }
  return true;
}

/** Walk first parents from `head` to `approved`, allowing only merges of main. */
async function reachesThroughMainMerges(head, approved, getCommit, isOnMain) {
  let sha = head;
  for (let hop = 0; hop < MAX_WALK; hop++) {
    const commit = await getCommit(sha);
    if (sameSha(String(commit.sha || sha).toLowerCase(), approved)) return true;
    if (!(await isMergeOfMain(commit, isOnMain))) return false;
    sha = commit.parentShas[0];
  }
  return false;
}

/**
 * @param {{ comments: object[], head: string|string[], getCommit?: (sha:string)=>Promise<object>, isOnMain?: (sha:string)=>Promise<boolean> }} input
 * @returns {Promise<{recorded:boolean,onHead:boolean,verdict:string|null,sha:string|null,reason:string|null}>}
 */
async function assessApproval({ comments, head, getCommit, isOnMain }) {
  const last = lastVerdict(comments);
  if (!last) return { recorded: false, onHead: false, verdict: null, sha: null, reason: 'no independent review recorded' };
  if (last.verdict === 'changes') {
    return { recorded: false, onHead: false, verdict: 'changes', sha: null, reason: 'the last independent review says CHANGES NEEDED' };
  }
  const result = { recorded: true, onHead: false, verdict: 'approve', sha: last.sha, reason: null };
  const heads = (Array.isArray(head) ? head : [head]).filter((h) => typeof h === 'string' && h).map((h) => h.toLowerCase());
  if (!last.sha) return { ...result, reason: 'the approval names no head sha' };
  if (!heads.length) return { ...result, reason: 'the head sha is not known' };
  if (heads.some((h) => sameSha(h, last.sha))) return { ...result, onHead: true };
  if (typeof getCommit !== 'function') return { ...result, reason: `approved ${last.sha}, head is ${heads[0].slice(0, 8)}` };
  try {
    for (const h of heads) {
      if (await reachesThroughMainMerges(h, last.sha, getCommit, isOnMain)) return { ...result, onHead: true };
    }
  } catch (err) {
    if (err && err.code === 'outside_window') return { ...result, notChecked: true, reason: 'not checked: approval older than the window' };
    return { ...result, reason: 'could not read the commits between the approved sha and the head, or main\'s history' };
  }
  return { ...result, reason: `approved ${last.sha}, head ${heads[0].slice(0, 8)} adds more than merges of main` };
}

module.exports = { parseVerdict, lastVerdict, assessApproval };
