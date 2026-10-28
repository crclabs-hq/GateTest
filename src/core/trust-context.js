'use strict';
/**
 * TRUST CONTEXT: the one definition of whether a scan may believe what the
 * scanned repository says about itself (GT-F.93).
 *
 * A repository can COMMIT inputs that lower its own findings or grade: a
 * `.gatetestignore`, an `ignore` list in `.gatetest.json`, a baseline, an
 * accepted-risk list, and a `.gatetest/memory.json` the noise model reads as
 * "the team keeps dismissing this module" (and the flaky-test ledger reads as
 * "this failing test is a known flake"). For the owner's own CLI or CI run
 * that is the point: it is their false-positive control. On a surface other
 * people trust it is the author grading their own homework: the free public PR
 * comment, the public / website grade, and a hosted scan of a repository the
 * requester has not been proven to own.
 *
 *   trusted    committed softening is honoured (today's behaviour). The
 *              default for the local CLI and the repo-owner CI Action.
 *   untrusted  committed softening is IGNORED, and the report says how much
 *              was not applied, never silently.
 *
 * How a scan becomes untrusted (it can only ever be tightened, never relaxed
 * by something weaker than the caller that asked):
 *   1. `options.trust === 'untrusted'`                 the caller asked;
 *   2. `GATETEST_TRUST=untrusted` in the environment    the CI step asked;
 *   3. a value that is neither word                     fail closed;
 *   4. `options.hosted === true`, unless the caller passes `trust: 'trusted'`.
 *      A hosted scan has no proof of ownership today, so it does not believe
 *      the repository (no caller passes `trusted`; the first one that can
 *      prove ownership does).
 *
 * `GATETEST_TRUST=trusted` and an unset variable are the same: the environment
 * can lower trust, never raise it.
 *
 * The committed inputs and what each one does are listed ONCE, in
 * `COMMITTED_SOFTENING`; the runner, the reporters, the public comment and the
 * tests all read that list (Doctrine #4). `.gatetestignore` decision: honoured
 * for the owner, ignored and disclosed everywhere else, path-glob lines
 * included (a `**` line hides a whole tree, the easiest way to grade yourself
 * up). It is a false-positive control for the person who owns the repository,
 * not a claim a stranger can read as proof.
 *
 * Pure. No I/O.
 */

const TRUST = Object.freeze({ TRUSTED: 'trusted', UNTRUSTED: 'untrusted' });

/** The environment variable a CI step sets to run a scan untrusted. */
const TRUST_ENV = 'GATETEST_TRUST';

/**
 * Every committed input that can lower a finding, stop it blocking or change a
 * grade, and what untrusted mode does about it. `id` is the key of
 * `summary.trust.counts`. Inputs that already read as "not checked" on their
 * own (`modules.<name>.enabled: false` is a `deferred` entry, `paths.exclude`
 * is the reported `pathFilter`) are not here: they never hide silently.
 */
const COMMITTED_SOFTENING = Object.freeze([
  { id: 'ignore', source: '.gatetestignore and `ignore` in .gatetest.json', effect: 'suppresses findings by rule, module or path' },
  { id: 'baseline', source: '.gatetest/baseline.json', effect: 'suppresses findings as already known' },
  { id: 'acceptedRisks', source: '.gatetest/accepted-risks.json', effect: 'stops a finding blocking' },
  { id: 'noise', source: 'memory.json and memory/false-positives.json in the .gatetest directory', effect: 'scales a module\'s confidence down until its findings stop blocking' },
  { id: 'flaky', source: 'the flaky-test ledger inside memory.json', effect: 'turns a failing test into a warning' },
]);

const VALID = new Set(Object.values(TRUST));

/**
 * @param {{trust?: unknown, hosted?: unknown}} [options]  engine options
 * @param {Record<string, string|undefined>} [env]
 * @returns {{mode: 'trusted'|'untrusted', untrusted: boolean, reason: string|null}}
 */
function resolveTrust(options, env) {
  const opts = options && typeof options === 'object' ? options : {};
  const e = env && typeof env === 'object' ? env : process.env;
  const fromEnv = typeof e[TRUST_ENV] === 'string' ? e[TRUST_ENV].trim().toLowerCase() : '';

  if (opts.trust === TRUST.UNTRUSTED) return untrusted('the caller asked for an untrusted scan');
  if (fromEnv !== '' && fromEnv !== TRUST.TRUSTED) {
    return untrusted(fromEnv === TRUST.UNTRUSTED
      ? `${TRUST_ENV}=untrusted`
      : `${TRUST_ENV} is not "trusted" or "untrusted", so it fails closed`);
  }
  if (opts.trust !== undefined && opts.trust !== null && !VALID.has(opts.trust)) {
    return untrusted('the trust option is not "trusted" or "untrusted", so it fails closed');
  }
  if (opts.hosted === true && opts.trust !== TRUST.TRUSTED) {
    return untrusted('a hosted scan: the requester is not proven to own the repository');
  }
  return { mode: TRUST.TRUSTED, untrusted: false, reason: null };
}

function untrusted(reason) {
  return { mode: TRUST.UNTRUSTED, untrusted: true, reason };
}

/** Is the environment alone asking for an untrusted scan? (for code that holds no engine options) */
function isUntrustedEnv(env) {
  return resolveTrust({}, env).untrusted;
}

/** @param {Record<string, number>|null|undefined} counts @returns {number} */
function totalOf(counts) {
  if (!counts || typeof counts !== 'object') return 0;
  return COMMITTED_SOFTENING.reduce((sum, { id }) => {
    const n = Number(counts[id]);
    return sum + (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  }, 0);
}

/**
 * The record a report carries as `summary.trust`. Three states, never two:
 *   untrusted + total 0   nothing committed was there to ignore (said, not omitted);
 *   untrusted + total N   N committed rules / entries were present and NOT applied;
 *   trusted               N findings were suppressed or softened by committed input.
 * `counts` is per `COMMITTED_SOFTENING` id.
 *
 * @param {{mode: string, reason: string|null}} resolved  from resolveTrust
 * @param {Record<string, number>} counts
 */
function buildTrustRecord(resolved, counts) {
  const clean = {};
  for (const { id } of COMMITTED_SOFTENING) clean[id] = Math.max(0, Math.floor(Number(counts && counts[id]) || 0));
  const total = totalOf(clean);
  const isUntrusted = resolved.mode === TRUST.UNTRUSTED;
  return {
    mode: resolved.mode,
    reason: resolved.reason || null,
    softeningApplied: !isUntrusted && total > 0,
    counts: clean,
    total,
    disclosure: disclosureSentence({ mode: resolved.mode, counts: clean, total }),
  };
}

/**
 * The one sentence every surface prints. Null when there is nothing to say.
 * @param {{mode?: string, total?: number, counts?: object}|null|undefined} trust a `summary.trust`
 * @returns {string|null}
 */
function disclosureSentence(trust) {
  if (!trust || typeof trust !== 'object') return null;
  const total = Number.isInteger(trust.total) ? trust.total : totalOf(trust.counts);
  if (total <= 0) return null;
  if (trust.mode === TRUST.UNTRUSTED) {
    return `Repository-committed softening was not applied (${total} rule${total === 1 ? '' : 's'}): this scan does not take the repository's word for its own findings.`;
  }
  if (trust.mode === TRUST.TRUSTED) {
    return `Repository-committed softening was applied to ${total} finding${total === 1 ? '' : 's'} in this run.`;
  }
  return null;
}

/**
 * The sentence an UNTRUSTED run prints on a console or plain summary: null for
 * a trusted run (today's output is unchanged) and for an untrusted run with
 * nothing committed to ignore.
 * @param {{mode?: string}|null|undefined} trust a `summary.trust`
 * @returns {string|null}
 */
function untrustedDisclosure(trust) {
  return trust && trust.mode === TRUST.UNTRUSTED ? disclosureSentence(trust) : null;
}

module.exports = {
  TRUST,
  TRUST_ENV,
  COMMITTED_SOFTENING,
  resolveTrust,
  isUntrustedEnv,
  buildTrustRecord,
  disclosureSentence,
  untrustedDisclosure,
  totalOf,
};
