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
 * people rely on it is the author grading their own homework: the free public
 * PR comment, and any public grade or page about someone else's repository
 * (future public pages pass `untrusted`). A paid hosted scan of a customer's own
 * repository is delivered to the payer only, so their softening applies to
 * their own result and `options.hosted` has no effect on trust.
 *
 *   trusted    committed softening is honoured (today's behaviour). The
 *              default for the local CLI and the repo-owner CI Action.
 *   untrusted  committed softening is IGNORED, and the report says how much
 *              was not applied, never silently.
 *
 * How a scan becomes untrusted:
 *   1. `options.trust === 'untrusted'`                 the caller asked;
 *   2. `GATETEST_TRUST=untrusted` in the environment    the CI step asked;
 *   3. a value that is neither word                     fail closed.
 * `GATETEST_TRUST=trusted` and an unset variable are the same: the environment
 * can lower trust, never raise it.
 *
 * A caller that cannot pass an option down a long call chain (the hosted worker
 * reaches the engine through scan-executor, scan-engine-dispatch and
 * cli-engine-runner) runs the scan inside `runWithTrust('untrusted', fn)`; the
 * innermost caller of the engine reads `scopedTrust()` and passes it as
 * `options.trust`. An explicit option still wins over the scope.
 *
 * The committed inputs and what each one does are listed ONCE, in
 * `COMMITTED_SOFTENING`; the runner, the reporters, the public comment and the
 * tests all read that list (Doctrine #4). `.gatetestignore` decision: honoured
 * for the owner, ignored and disclosed everywhere else, path-glob lines
 * included (a `**` line hides a whole tree, the easiest way to grade yourself
 * up). It is a false-positive control for the person who owns the repository,
 * not a claim a stranger can read as proof.
 *
 * No I/O.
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
 * @param {{trust?: unknown}} [options]  engine options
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
  return { mode: TRUST.TRUSTED, untrusted: false, reason: null };
}

function untrusted(reason) {
  return { mode: TRUST.UNTRUSTED, untrusted: true, reason };
}

const SCOPE_KEY = Symbol.for('gatetest.trustScope');

/** One store per process, shared by every copy of this file a bundler makes. */
function scope() {
  if (!globalThis[SCOPE_KEY]) {
    const { AsyncLocalStorage } = require('async_hooks');
    globalThis[SCOPE_KEY] = new AsyncLocalStorage();
  }
  return globalThis[SCOPE_KEY];
}

/**
 * Run `fn` with `mode` as the trust every engine run inside it passes down.
 * @template T
 * @param {'trusted'|'untrusted'} mode
 * @param {() => T} fn
 * @returns {T}
 */
function runWithTrust(mode, fn) {
  return scope().run({ ...scope().getStore(), trust: mode }, fn);
}

/** The trust of the enclosing `runWithTrust`, or undefined outside one. */
function scopedTrust() {
  const store = scope().getStore();
  return store ? store.trust : undefined;
}

/**
 * Run `fn` so that a hosted engine run inside it carries the findings the
 * repository's committed softening hid (`summary.trust.suppressed`) in its
 * `findings`, flagged, where the scan executor's own change attribution
 * (`inDiff`) reaches them. The caller MUST pass the result through
 * `splitCarried` before anything else reads `findings`: the flagged records are
 * not findings of the owner's gate. Only the scan worker's public-repository
 * jobs use it; every other caller of the engine never sees them.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
function runWithSuppressedCarried(fn) {
  return scope().run({ ...scope().getStore(), carrySuppressed: true }, fn);
}

/** Is the enclosing scope one that carries suppressed records? */
function carriesSuppressed() {
  const store = scope().getStore();
  return Boolean(store && store.carrySuppressed === true);
}

/**
 * `summary.trust.suppressed` as finding-shaped records for `runWithSuppressedCarried`.
 * Never blocking while carried (a missed `splitCarried` must not move a gate);
 * `blockingIfListed` keeps what the record would be on a public comment.
 * @param {{suppressed?: Array<object>}|null|undefined} trust
 */
function carryAsFindings(trust) {
  const list = trust && Array.isArray(trust.suppressed) ? trust.suppressed : [];
  return list.map((e) => ({ ...e, blocking: false, blockingIfListed: e.blocking === true, carriedSuppressed: true }));
}

/**
 * Move the carried records out of `result.findings` into
 * `result.engineMeta.trust.suppressed`, with the attribution the executor gave
 * them. The owner's `findings`, status and verdict are exactly what they were
 * without the carriage. With no trust record to hold them they are dropped.
 * @param {object} result  a ScanResult
 * @returns {object}
 */
function splitCarried(result) {
  if (!result || !Array.isArray(result.findings)) return result;
  const kept = [];
  const carried = [];
  for (const f of result.findings) (f && f.carriedSuppressed === true ? carried : kept).push(f);
  if (carried.length === 0) return result;
  const trust = result.engineMeta && result.engineMeta.trust;
  if (!trust || typeof trust !== 'object') return { ...result, findings: kept };
  const suppressed = carried.map(({ carriedSuppressed, blockingIfListed, ...rest }) => ({ ...rest, blocking: blockingIfListed === true })); // eslint-disable-line no-unused-vars
  return { ...result, findings: kept, engineMeta: { ...result.engineMeta, trust: { ...trust, suppressed } } };
}

/**
 * A result that will not be rendered by a public comment (a private or
 * unchecked repository's job) keeps the counts of `engineMeta.trust` but not the
 * records: storage does not grow by up to 200 records nobody reads. The list
 * becomes `null` (not kept), never an empty list that would read as "none hid".
 * @param {object} result  a ScanResult
 * @returns {object}
 */
function stripSuppressed(result) {
  const trust = result && result.engineMeta && result.engineMeta.trust;
  if (!trust || typeof trust !== 'object' || !Array.isArray(trust.suppressed) || trust.suppressed.length === 0) return result;
  return { ...result, engineMeta: { ...result.engineMeta, trust: { ...trust, suppressed: null } } };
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
 * @param {{entries?: Array<object>, total?: number, truncated?: boolean}} [suppressed]
 *   what committed softening hid (finding-registry `suppressedFindings`): carried
 *   so a public comment can list it. Empty when nothing was hidden or the scan was
 *   untrusted (it hid nothing); `null` on a trusted run whose list was not built.
 */
function buildTrustRecord(resolved, counts, suppressed, foreign) {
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
    foreignMarkers: cleanForeign(foreign),
    disclosure: disclosureSentence({ mode: resolved.mode, counts: clean, total, foreignMarkers: cleanForeign(foreign) }),
    // Untrusted: it hid nothing, so the list is empty. Trusted: the list the run
    // built, or null when it could not be built (a failure is "not listed", which
    // a public comment says out loud; it is never an empty list that reads clean).
    suppressed: isUntrusted ? [] : (suppressed && Array.isArray(suppressed.entries) ? suppressed.entries : null),
    suppressedTotal: !isUntrusted && suppressed && Number.isInteger(suppressed.total) ? suppressed.total : 0,
    suppressedTruncated: !isUntrusted && Boolean(suppressed && suppressed.truncated),
  };
}

/**
 * Inline markers from other tools (`gitleaks:allow`, `nosec`, `NOSONAR`, ...;
 * src/core/foreign-markers.js). Trusted: `honoured` findings were suppressed,
 * `byMarker` says by which. Untrusted: `notHonoured` findings carry a marker
 * that was not believed. Either mode: `refused` were not suppressed because the
 * value is a live credential (or could not be ruled out as one).
 * @returns {{honoured:number, notHonoured:number, refused:number, byMarker:Object<string,number>, lineWide:number}}
 */
function cleanForeign(f) {
  const n = (v) => Math.max(0, Math.floor(Number(v) || 0));
  const byMarker = {};
  for (const [k, v] of Object.entries((f && f.byMarker) || {})) if (n(v) > 0) byMarker[k] = n(v);
  return { honoured: n(f && f.honoured), notHonoured: n(f && f.notHonoured), refused: n(f && f.refused), ineffective: n(f && f.ineffective), byMarker, lineWide: n(f && f.lineWide) };
}

/** The foreign-marker sentence(s) of a `summary.trust`, or null. */
function foreignSentence(trust) {
  const f = trust && trust.foreignMarkers;
  if (!f || typeof f !== 'object') return null;
  const out = [];
  const plural = (n) => `${n} finding${n === 1 ? '' : 's'}`;
  if (trust.mode === TRUST.UNTRUSTED && f.notHonoured > 0) {
    out.push(`${plural(f.notHonoured)} ${f.notHonoured === 1 ? 'carries' : 'carry'} a foreign suppression marker that this untrusted scan did not honour.`);
  }
  if (trust.mode === TRUST.TRUSTED && f.honoured > 0) {
    const by = Object.entries(f.byMarker).map(([k, v]) => `${k}: ${v}${k === 'NOSONAR' ? ' line-wide' : ''}`).join(', ');
    out.push(`${plural(f.honoured)} suppressed by inline markers (${by}).`);
  }
  if (f.refused > 0) out.push(`${f.refused} suppression${f.refused === 1 ? '' : 's'} refused (high-confidence live credential, or credential type not classified).`);
  if (f.ineffective > 0) out.push(`${f.ineffective} inline marker${f.ineffective === 1 ? '' : 's'} present but not effective (wrong rule family, another rule, partial lines or JSX text).`);
  return out.length ? out.join(' ') : null;
}

/**
 * The foreign-marker note for a console or plain summary, in ANY mode (an
 * untrusted run's full disclosure already contains it): null when no marker was
 * seen. Console, JSON `disclosure` and the PR comment all read this sentence.
 * @param {{mode?: string, foreignMarkers?: object}|null|undefined} trust a `summary.trust`
 * @returns {string|null}
 */
function foreignMarkerNote(trust) {
  return foreignSentence(trust);
}

/**
 * The one sentence every surface prints. Null when there is nothing to say.
 * @param {{mode?: string, total?: number, counts?: object}|null|undefined} trust a `summary.trust`
 * @returns {string|null}
 */
function disclosureSentence(trust) {
  if (!trust || typeof trust !== 'object') return null;
  const total = Number.isInteger(trust.total) ? trust.total : totalOf(trust.counts);
  const foreign = foreignSentence(trust);
  const join = (base) => (base && foreign ? `${base} ${foreign}` : (base || foreign));
  if (trust.mode === TRUST.UNTRUSTED) {
    return join(total > 0 ? `Repository-committed softening was not applied (${total} rule${total === 1 ? '' : 's'}): this scan does not take the repository's word for its own findings.` : null);
  }
  if (trust.mode === TRUST.TRUSTED) {
    return join(total > 0 ? `Repository-committed softening was applied to ${total} finding${total === 1 ? '' : 's'} in this run.` : null);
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
  runWithTrust,
  scopedTrust,
  runWithSuppressedCarried,
  carriesSuppressed,
  carryAsFindings,
  splitCarried,
  stripSuppressed,
  buildTrustRecord,
  disclosureSentence,
  untrustedDisclosure,
  foreignMarkerNote,
  totalOf,
};
