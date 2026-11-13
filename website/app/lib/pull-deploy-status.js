/**
 * pull-deploy-status — reads the one-line JSON status file
 * `scripts/deploy/pull-deploy.sh` writes on the production box after every
 * tick (issue #706).
 *
 * Why this exists: the box already writes the failure reason to
 * `PULL_DEPLOY_STATUS_FILE` (default `/var/lib/gatetest/pull-deploy-status.json`)
 * on every tick — deployed, up-to-date, or failed with a reason — but nothing
 * read it. Production sat on one commit for 16 hours while the poll job in
 * `.github/workflows/deploy-box.yml` failed nine times unseen, because the
 * one artifact that actually knew why (the box's own status file) was never
 * surfaced anywhere a human or a workflow could see it.
 *
 * Same DI shape as tallrig-push-event-store.js: an injectable `_fs` so tests
 * run against an in-memory fake instead of touching disk. Reading is
 * best-effort — a missing or corrupt file is reported as `unknown`, never
 * thrown, so a platform-status responder that imports this can never turn a
 * healthy response into a 500 over a file it doesn't own.
 */

'use strict';

const fs = require('fs');

const DEFAULT_STATUS_FILE = '/var/lib/gatetest/pull-deploy-status.json';

/** One definition of the status file path — env wins, else the box default. */
function statusFilePath() {
  return process.env.PULL_DEPLOY_STATUS_FILE || DEFAULT_STATUS_FILE;
}

/**
 * Read and shape the last pull-deploy attempt for `/api/platform-status`.
 *
 * The file on disk is `{"at","before","after","result","reason"}` (plus,
 * since #706 part 3, `consecutiveFailures` / `firstFailedAt`). This maps it
 * to the API shape (`from`/`to` instead of `before`/`after`) and returns
 * `{ result: "unknown", reason: "status file not readable" }` — never a
 * thrown error — when the file is missing, unreadable, or not valid JSON.
 *
 * Since 2026-10-25 the line also names the build on disk (`built`), the last
 * commit a deploy verified serving (`serving`) and, when deploy-on-box.sh
 * failed, the failing step (`step`) and that step's redacted output
 * (`logTail`). The step name is a fixed word and the commits are public, so
 * they are always returned. The tail is NOT: it is build output, redacted
 * for credential shapes (scripts/deploy/deploy-log-tail.js) but still able
 * to carry absolute paths, internal hosts and file contents no pattern
 * recognises, and this function also feeds the public, CORS-open
 * /api/platform-status. It is returned only when the caller asks with
 * `includeLogTail: true` — the admin ops snapshot (app/lib/admin-ops.js).
 *
 * Also since 2026-10-25, the toolchain (scripts/deploy/deploy-on-box.sh
 * "The toolchain marker"): `buildNode` / `buildNpm`, the Node and npm that
 * made the build on disk, and `deployNode` / `deployNpm`, the ones the last
 * deploy attempt ran with — which a failed build still names. That morning a
 * Node-22.15+ prebuild failed every deploy for an hour and nobody knew the
 * box's Node. Public: each is a bare version string or null, nothing else
 * from the box's environment (versionOrNull).
 *
 * And `nodeFloor` (review of PR 7013): the website/package.json engines.node
 * floor the last deploy attempt checked its Node against — "X.Y.Z", or
 * "unchecked" when that commit declared none (every commit before PR 7013;
 * deploy-on-box.sh warns and builds it), else null. Public: those two shapes
 * only (nodeFloorOrNull).
 *
 * @param {object} [opts]
 * @param {object} [opts._fs] injectable fs for tests
 * @param {string} [opts.filePath] override for tests
 * @param {boolean} [opts.includeLogTail] admin surfaces only — see above
 */
function readLastPullDeploy(opts = {}) {
  const { _fs = fs, filePath, includeLogTail = false } = opts;
  const file = filePath || statusFilePath();

  let raw;
  try {
    raw = _fs.readFileSync(file, 'utf8');
  } catch {
    return { result: 'unknown', reason: 'status file not readable' };
  }

  // The file is written as one JSON object per line (a fresh write each
  // tick, never appended) — but read the last non-empty line defensively in
  // case something ever appends instead of replacing.
  const lastLine = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();

  let data;
  try {
    data = lastLine ? JSON.parse(lastLine) : null;
  } catch {
    return { result: 'unknown', reason: 'status file not readable' };
  }
  if (!data || typeof data !== 'object') {
    return { result: 'unknown', reason: 'status file not readable' };
  }

  return {
    at: typeof data.at === 'string' ? data.at : null,
    result: typeof data.result === 'string' && data.result ? data.result : 'unknown',
    reason: typeof data.reason === 'string' ? safeReason(data.reason) : '',
    from: typeof data.before === 'string' ? data.before : null,
    to: typeof data.after === 'string' ? data.after : null,
    // #706 part 3 — absent on a status file written before that change;
    // null (not 0/'') distinguishes "not recorded" from "zero failures".
    consecutiveFailures: Number.isInteger(data.consecutiveFailures) ? data.consecutiveFailures : null,
    firstFailedAt: typeof data.firstFailedAt === 'string' && data.firstFailedAt ? data.firstFailedAt : null,
    // 2026-10-25 — null on a line written before these fields existed.
    builtCommit: textOrNull(data.built),
    servingCommit: textOrNull(data.serving),
    failedStep: typeof data.step === 'string' && /^[a-z-]+$/.test(data.step) ? data.step : null,
    // The backoff (result "backoff"): failed attempts at `to`, and when the
    // next one is allowed. null on a line from before the backoff existed.
    failedAttempts: Number.isInteger(data.attempts) ? data.attempts : null,
    nextRetryAt: textOrNull(data.nextRetryAt),
    buildNode: versionOrNull(data.buildNode),
    buildNpm: versionOrNull(data.buildNpm),
    deployNode: versionOrNull(data.deployNode),
    deployNpm: versionOrNull(data.deployNpm),
    nodeFloor: nodeFloorOrNull(data.nodeFloor),
    migrateOverride: migrateOverrideOrNull(data.migrateOverride),
    ...(includeLogTail ? { logTail: textOrNull(data.logTail) } : {}),
  };
}

/**
 * The refusal clause pull-deploy.sh appends ("; refused: unexpected tracked
 * changes: a, b, +2 more", "; refused: wrong branch: name") is the one part of
 * the reason built from the box's own file and branch names. Served publicly
 * it must be exactly that shape; anything else is cut and said to be cut.
 */
const REFUSAL_CLAUSE = /^refused: (unexpected tracked changes|wrong branch): [A-Za-z0-9._/@+(), -]{1,700}$/;
function safeReason(reason) {
  const at = reason.indexOf('; refused: ');
  if (at < 0) return reason;
  const clause = reason.slice(at + 2);
  return REFUSAL_CLAUSE.test(clause) ? reason : `${reason.slice(0, at)}; refused: (unvalidated, omitted)`;
}

/**
 * A version string as `node --version` / `npm --version` print it (X.Y.Z,
 * a leading v allowed), else null. The status file is the box's; this keeps
 * anything else in those fields off the public endpoint.
 */
function versionOrNull(v) {
  return typeof v === 'string' && /^v?\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(v) ? v : null;
}

/** An engines floor "X.Y.Z" (no leading v) or "unchecked", else null. */
function nodeFloorOrNull(v) {
  if (v === 'unchecked') return v;
  return typeof v === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(v) ? v : null;
}

/** "<skip-snapshot|skip-migrate>: <reason>" as deploy-on-box.sh audits it (reason charset-limited), else null. */
function migrateOverrideOrNull(v) {
  return typeof v === 'string' && /^skip-(snapshot|migrate): [A-Za-z0-9 .,:;_/@()#=+-]{1,200}$/.test(v) ? v : null;
}

/** A non-empty string, else null ("" in the file means "not recorded"). */
function textOrNull(v) {
  return typeof v === 'string' && v ? v : null;
}

module.exports = {
  safeReason,
  DEFAULT_STATUS_FILE,
  statusFilePath,
  readLastPullDeploy,
};
