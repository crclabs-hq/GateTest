'use strict';

/**
 * GateTest Ops app — constants with one home (Doctrine #4).
 * Nothing here is a secret; every secret is read from the environment at the
 * call that needs it.
 */

/** The repository the app administers (the code of record lives on Gluecron). */
const OPS_REPO = Object.freeze({ owner: 'ccantynz', repo: 'gatetest' });

/**
 * Who may post a review verdict that counts (approval.js). Owner and reviewer
 * agents post as the repository owner's account, so the list is that login.
 * Derived from OPS_REPO, never typed twice; lower-case, compared case-blind.
 */
const APPROVER_LOGINS = Object.freeze([OPS_REPO.owner.toLowerCase()]);

/** How many of main's newest commits are read to prove a merge parent is on main. */
const MAIN_HISTORY_LIMIT = 200;

/** Path of the owner queue inside that repository. */
const OWNER_QUEUE_PATH = 'docs/ops/blocking-on-craig.json';

/** Pairing codes: 8 characters, no 0/O/1/I/L, valid ten minutes. */
const PAIRING_CODE_LENGTH = 8;
const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
/** Failed pairing attempts allowed per window before /pair answers 429. */
const PAIR_MAX_FAILURES = 20;
const PAIR_FAILURE_WINDOW_MS = 15 * 60 * 1000;

/** A device token lives a year unless revoked sooner. */
const TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** Signed actions: the largest clock difference accepted, in seconds. */
const MAX_SKEW_SECONDS = 300;
/** A nonce is remembered for twice the skew window. */
const NONCE_TTL_MS = MAX_SKEW_SECONDS * 2 * 1000;

/** An alert condition is pushed at most once per this long. */
const ALERT_DEDUPE_MS = 6 * 60 * 60 * 1000;

/** Production counts as behind main once the oldest undeployed commit is this old. */
const BEHIND_GRACE_MS = 30 * 60 * 1000;

/** Merged PRs younger than this are checked for a missing approval. */
const UNAPPROVED_MERGE_DAYS = 14;

/** A merged-PR audit examines at most this many PRs per request. */
const MERGED_PR_CAP = 40;

/** The push categories notifyAdmins accepts. */
const ALERT_CATEGORIES = Object.freeze([
  'production_behind', 'deploy_failed', 'main_red', 'unapproved_merge', 'ticket_opened', 'spend_cap',
]);

module.exports = {
  OPS_REPO, APPROVER_LOGINS, MAIN_HISTORY_LIMIT, OWNER_QUEUE_PATH, PAIRING_CODE_LENGTH, PAIRING_CODE_ALPHABET, PAIRING_CODE_TTL_MS,
  PAIR_MAX_FAILURES, PAIR_FAILURE_WINDOW_MS, TOKEN_TTL_MS, MAX_SKEW_SECONDS, NONCE_TTL_MS,
  ALERT_DEDUPE_MS, BEHIND_GRACE_MS, UNAPPROVED_MERGE_DAYS, MERGED_PR_CAP, ALERT_CATEGORIES,
};
