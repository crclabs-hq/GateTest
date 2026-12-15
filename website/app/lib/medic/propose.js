'use strict';
/**
 * What the medic's AI rungs share — ONE definition each (Doctrine #4), so
 * the surgeon (lib/medic/surgeon.js) and the fixer (lib/medic/fixer.js)
 * never carry a private copy of:
 *
 *   resolveHost       git-host auth + base ref, Gluecron only (GitHub main
 *                     is frozen — docs/handoff/LEDGER.json codeOfRecord —
 *                     so a GitHub token is refused, not used)
 *   readSource        one file from the default branch, "" is "not readable"
 *   bookDiagnosis     the spend of one model call into the one usage ledger
 *                     (recordServerSpend), the ledger's answer written onto
 *                     the caller's `booking` the moment it is known — an
 *                     unbooked call is spend the daily cap can no longer
 *                     see, and the rung stops on it (review D1, PR 6956)
 *   proposeDraftPr    branch → one-file commit → DRAFT pull request. The
 *                     ONLY place in lib/medic a pull request is opened, and
 *                     it is always `draft: true` (pinned at source level by
 *                     tests/medic-fixer.test.js and tests/medic-surgeon.test.js)
 *   recordStoreFailure  a heal_log write that threw mid-row, recorded
 *                     failed on a best-effort basis (re-review note 4)
 *
 * None of this merges, approves, deploys, dispatches or cancels anything.
 * Pure + DI: the host client is `deps.gluecron`, built by the watchdog tick
 * from lib/gluecron-client.ts.
 */

const healStore = require('../heal/store');
const { applyUnifiedDiff } = require('../heal/unified-diff');
const { screenSecurityRegressions } = require('../fix-security-regression');
const { recordServerSpend } = require('../server-spend-guard');
const { redactText } = require('../../../../src/core/redact');

const SLUG_MAX_LENGTH = 40;
const REASON_STORE_UNAVAILABLE = 'heal store unavailable';
/**
 * The medic reads and proposes to Gluecron only (the merge gate runs there;
 * resolveHost refuses any other credential). The host is stated, never guessed:
 * a refused ping must not let a same-named GitHub repository answer.
 */
const MEDIC_HOST = 'gluecron';

/** Every branch the medic writes to starts with this. */
const MEDIC_BRANCH_PREFIX = 'medic/';
const PROTECTED_BRANCHES = Object.freeze(['main', 'master']);

/**
 * Names git itself refuses (git-check-ref-format): a component starting with
 * `.` or ending `.lock`, an empty component (`//`), a trailing `/` or `.`, and
 * any of `~ ^ : ? * [ \\` or `@{`. Refused here so a bad name fails before a host call.
 */
function isGitInvalidRef(name) {
  if (/[~^:?*[\\]/.test(name) || name.includes('@{') || name.endsWith('/') || name.endsWith('.')) return true;
  return name.split('/').some((c) => c === '' || c.startsWith('.') || c.endsWith('.lock'));
}

/**
 * The medic writes only to `medic/...` branches (ADR-028 section 4, Stage 1a;
 * CLAUDE.md 6a). The git-host token's scope is not the control: the token is
 * the owner's, any write scope includes `main`, and `main` is not branch-
 * protected. Refuses a name outside `medic/`, one with `..`, whitespace or a
 * control character, `main`/`master`, and the resolved default branch. Pure:
 * makes no host call.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function checkMedicBranch(branch, defaultBranch) {
  const name = typeof branch === 'string' ? branch : '';
  const refuse = (why) => ({ ok: false, reason: `branch ${JSON.stringify(name)} refused: ${why}` });
  if (!name.startsWith(MEDIC_BRANCH_PREFIX) || name.length === MEDIC_BRANCH_PREFIX.length) return refuse(`the medic writes only to ${MEDIC_BRANCH_PREFIX}... branches`);
  if (name.includes('..') || /[\s\u0000-\u001f\u007f]/.test(name)) return refuse('contains .., whitespace or a control character');
  if (isGitInvalidRef(name)) return refuse('not a name git accepts for a branch');
  if (PROTECTED_BRANCHES.includes(name) || (defaultBranch && name === defaultBranch)) return refuse('it is the default branch');
  return { ok: true };
}

/** The sentence every medic draft PR body ends with. */
function draftPrSentence(rung) {
  return `Opened as a draft by the GateTest medic ${rung} rung. It merges only through the normal gate and an independent review; the medic never merges.`;
}

/** `[a-z0-9-]`, at most SLUG_MAX_LENGTH, never starting or ending in a dash (the cut comes before the trim). */
function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, SLUG_MAX_LENGTH).replace(/-+$/, '');
}

function httpOk(res, expected) {
  return res && expected.includes(res.status);
}

/** Resolve git-host auth + base ref once per sweep; every refusal is a reason. */
async function resolveHost(deps, repoCfg) {
  const client = deps.gluecron;
  if (!client || typeof client.resolveRepoAuth !== 'function') {
    return { ok: false, reason: 'no git host client wired into the medic' };
  }
  let auth;
  try {
    auth = await client.resolveRepoAuth(repoCfg.owner, repoCfg.repo, { host: MEDIC_HOST });
  } catch (err) {
    return { ok: false, reason: `git host auth threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!auth || !auth.token) return { ok: false, reason: `no git host auth: ${(auth && auth.error) || 'unknown'}` };
  if (auth.source !== 'gluecron') {
    return { ok: false, reason: `git host auth resolved to ${auth.source}; the medic proposes only to Merjax` };
  }
  let base;
  try {
    base = await client.resolveBaseBranchSha(repoCfg.owner, repoCfg.repo, '', auth.token);
  } catch (err) {
    return { ok: false, reason: `base branch sha threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!base || !base.sha) return { ok: false, reason: `base branch sha not resolved: ${(base && base.reason) || 'unknown'}` };
  return { ok: true, client, token: auth.token, baseSha: base.sha, defaultBranch: base.defaultBranch || 'main' };
}

/** One file from the default branch. `mapped` is repoPathFor's answer. */
async function readSource(host, repoCfg, mapped) {
  if (!mapped.ok) return { ok: false, reason: mapped.reason };
  if (!host.ok) return { ok: false, reason: host.reason };
  const repoPath = mapped.path;
  let content = '';
  try {
    content = await host.client.fetchBlob(repoCfg.owner, repoCfg.repo, repoPath, host.defaultBranch, host.token, MEDIC_HOST);
  } catch (err) {
    return { ok: false, reason: `file read threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!content) return { ok: false, reason: `file not readable at ${repoPath} on ${host.defaultBranch}` };
  return { ok: true, content, path: repoPath };
}

/**
 * Book one model call. Every completed call is booked — a 200 without a
 * `usage` block is still a call (aiCalls 1, zero tokens), never an
 * unbooked one (review A10). recordServerSpend never throws; it reports
 * { recorded: false }, and that fact is written onto `booking` so a
 * heal_log write that throws later in the row cannot drop it (N3).
 */
async function bookDiagnosis(deps, { route, diag, booking }) {
  let ledger = { recorded: true, reason: 'nothing to book' };
  if (diag.ok || diag.inputTokens > 0 || diag.outputTokens > 0) {
    ledger = await recordServerSpend({
      sql: deps.sql,
      route,
      model: diag.model,
      inputTokens: diag.inputTokens,
      outputTokens: diag.outputTokens,
      now: deps.now,
    });
  }
  booking.ledgerRecorded = ledger.recorded === true;
  booking.ledgerReason = ledger.recorded === true ? null : ledger.reason || 'unknown';
  return booking;
}

/**
 * Apply `patch` strictly to `content`, push `branch`, open a DRAFT PR.
 * @returns {Promise<{ ok: true, url: string, branch: string } | { ok: false, reason: string }>}
 */
async function proposeDraftPr(host, repoCfg, { repoPath, content, patch, branch, title, commitMessage, body, screenPatch }) {
  // Checked before the first host call, and again before each later write, so
  // no edit to this function can reach the host with a branch it did not check.
  const guard = () => checkMedicBranch(branch, host.defaultBranch);
  const refused = guard();
  if (!refused.ok) return refused;
  const applied = applyUnifiedDiff(content, patch, { path: repoPath });
  if (!applied.ok) return { ok: false, reason: `patch did not apply: ${applied.reason}` };

  const screenFn = typeof screenPatch === 'function' ? screenPatch : screenSecurityRegressions;
  let screen;
  try {
    screen = await screenFn(content, applied.content, repoPath);
  } catch (err) {
    return { ok: false, reason: `security screen failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!screen || screen.ok !== true) {
    return { ok: false, reason: `security screen refused patch: ${(screen && screen.reason) || 'not checked'}` };
  }

  const { client, token } = host;
  const created = await client.createBranch(repoCfg.owner, repoCfg.repo, branch, host.baseSha, token);
  if (!httpOk(created, [200, 201])) return { ok: false, reason: `branch create refused: HTTP ${created && created.status}` };

  const beforeCommit = guard();
  if (!beforeCommit.ok) return beforeCommit;
  const existingSha = await client.fetchFileSha(repoCfg.owner, repoCfg.repo, repoPath, branch, token);
  const safeCommitMessage = typeof commitMessage === 'string' ? redactText(commitMessage) : commitMessage;
  const committed = await client.upsertFile(
    repoCfg.owner, repoCfg.repo, repoPath, applied.content, safeCommitMessage, branch, existingSha || null, token,
  );
  if (!httpOk(committed, [200, 201])) return { ok: false, reason: `file commit refused: HTTP ${committed && committed.status}` };

  const beforePr = guard();
  if (!beforePr.ok) return beforePr;
  const safeTitle = typeof title === 'string' ? redactText(title) : title;
  const safeBody = typeof body === 'string' ? redactText(body) : body;
  const pr = await client.openPullRequest(
    repoCfg.owner, repoCfg.repo, safeTitle, safeBody, branch, host.defaultBranch, token,
    { draft: true },
  );
  if (!httpOk(pr, [200, 201])) return { ok: false, reason: `draft PR refused: HTTP ${pr && pr.status}` };
  const data = pr.data || {};
  const url = data.html_url || data.url
    || (data.number && client.webBase ? `${client.webBase}/${repoCfg.slug}/pulls/${data.number}` : null);
  if (!url) return { ok: false, reason: 'draft PR opened but the host returned no URL' };
  return { ok: true, url, branch };
}

/** A heal_log write threw mid-row: record the row failed if the store will still take it. */
async function recordStoreFailure(deps, ctx, row, err) {
  const message = err instanceof Error ? err.message : String(err);
  let reason = `heal store write failed: ${message}`;
  try {
    await healStore.markFailed(deps.sql, { id: row.id, reason, medicRunId: ctx.runId });
  } catch (second) {
    reason += ` (and the failure could not be recorded: ${second instanceof Error ? second.message : String(second)})`;
    return { id: row.id, status: 'failed', reason, recorded: false };
  }
  return { id: row.id, status: 'failed', reason };
}

function buildMedicPrBody({ heading, metaLines, diagnosis, evidence, sentence }) {
  return [
    heading, '', ...metaLines, '', '### Diagnosis', diagnosis, '',
    '### Evidence', '```json', JSON.stringify(evidence ?? null, null, 2), '```', '', sentence,
  ].join('\n');
}

async function finalizeRowProposal(deps, ctx, row, summary, proposal) {
  if (!proposal.ok) {
    await healStore.markFailed(deps.sql, { id: row.id, reason: proposal.reason, medicRunId: ctx.runId });
    return { ...summary, status: 'failed', reason: proposal.reason };
  }
  await healStore.markProposed(deps.sql, { id: row.id, proposalUrl: proposal.url });
  return { ...summary, status: 'proposed', proposalUrl: proposal.url, branch: proposal.branch };
}

function formatStopReasons({ ledgerWriteFailed, storeWriteFailed, notProposed }) {
  return [
    ledgerWriteFailed ? 'spend could not be booked in the usage ledger — rung stopped' : null,
    storeWriteFailed ? 'a heal_log write failed — rung stopped' : null,
    ...notProposed,
  ].filter(Boolean).join('; ');
}

module.exports = {
  MEDIC_HOST,
  MEDIC_BRANCH_PREFIX,
  checkMedicBranch,
  SLUG_MAX_LENGTH,
  REASON_STORE_UNAVAILABLE,
  draftPrSentence,
  slugify,
  httpOk,
  resolveHost,
  readSource,
  bookDiagnosis,
  proposeDraftPr,
  recordStoreFailure,
  buildMedicPrBody,
  finalizeRowProposal,
  formatStopReasons,
};
