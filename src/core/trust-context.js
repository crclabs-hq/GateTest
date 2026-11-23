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
 * own (`modules.<name>.enabled: false` is a `deferred` entry) are not here: they never hide silently.
 */
const FILE_SOFTENING = [
  { id: 'ignore', source: '.gatetestignore and `ignore` in .gatetest.json', effect: 'suppresses findings by rule, module or path' },
  { id: 'baseline', source: '.gatetest/baseline.json', effect: 'suppresses findings as already known' },
  { id: 'acceptedRisks', source: '.gatetest/accepted-risks.json', effect: 'stops a finding blocking' },
  { id: 'noise', source: 'memory.json and memory/false-positives.json in the .gatetest directory', effect: 'scales a module\'s confidence down until its findings stop blocking' },
  { id: 'flaky', source: 'the flaky-test ledger inside memory.json', effect: 'turns a failing test into a warning' },
];

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Key paths under `section` in `cfg` whose value differs from the shipped default. */
function differing(cfg, defaults, section) {
  const have = isObj(cfg[section]) ? cfg[section] : {};
  const base = isObj(defaults[section]) ? defaults[section] : {};
  return Object.keys(have).filter((k) => !same(have[k], base[k])).map((k) => [section, k]);
}

/**
 * Every committed CONFIG value that can lower a severity, stop a finding
 * blocking, change what blocks, or switch a module, suite entry or file off
 * (AUDIT-1 A, 2026-11-11). The ONE list: `find` returns the key paths present in a
 * committed config (each is put back to its shipped default); the
 * untrusted scan applies it through `applyToConfig`, and each id is a
 * `summary.trust.counts` key beside the file inputs above. A key that only
 * makes the gate stricter (`gate.modelVerdictsBlock`) is not here: ignoring
 * it would soften nothing. A new config key that reaches severity or gate
 * logic is added HERE (tests/audit-gate-untrusted-config.test.js fails
 * until it is).
 */
/**
 * `modules.<name>.<option>` options an untrusted scan KEEPS from the committed config: only options that
 * can make a scan stricter, or without which it means nothing. EMPTY by design: add an entry only when a
 * test shows the scan is meaningless without it, and write the reason beside the entry.
 * @type {ReadonlyArray<{module: string, option: string, reason: string}>}
 */
const UNTRUSTED_KEPT_MODULE_OPTIONS = Object.freeze([]);

const CONFIG_SOFTENING = Object.freeze([
  {
    id: 'configModules', roots: ['modules'], source: '`modules.<name>` in .gatetest.json (severity, enabled, allow-lists, per-module ignores and thresholds)', effect: 'rewrites severity, switches a module off, or tells a module what to skip or allow',
    find: (cfg, defaults) => {
      const mine = isObj(cfg.modules) ? cfg.modules : {};
      const base = isObj(defaults.modules) ? defaults.modules : {};
      return Object.keys(mine).filter((m) => !same(mine[m], base[m])).map((m) => ['modules', m]);
    },
  },
  {
    id: 'configReportOnly', roots: ['reportOnlyUntil'], source: '`reportOnlyUntil` in .gatetest.json', effect: 'turns the gate into report-only until a date',
    find: (cfg, defaults) => (cfg.reportOnlyUntil !== undefined && !same(cfg.reportOnlyUntil, defaults.reportOnlyUntil) ? [['reportOnlyUntil']] : []),
  },
  {
    id: 'configThresholds', roots: ['thresholds'], source: '`thresholds.*` in .gatetest.json', effect: 'moves the line a module blocks at',
    find: (cfg, defaults) => differing(cfg, defaults, 'thresholds'),
  },
  {
    id: 'configSuites', roots: ['suites'], source: '`suites.*` in .gatetest.json', effect: 'redefines which modules a named suite runs',
    find: (cfg, defaults) => differing(cfg, defaults, 'suites'),
  },
  {
    id: 'configIncremental', roots: ['incremental'], source: '`incremental.skipList`, `alwaysRunList` and `sourceExtensions` in .gatetest.json', effect: 'skips modules or file kinds in an incremental run',
    find: (cfg, defaults) => differing(cfg, defaults, 'incremental'),
  },
  {
    id: 'configLimits', roots: ['maxFileSize'], source: '`maxFileSize` in .gatetest.json', effect: 'refuses files above a size, so they are never read',
    find: (cfg, defaults) => (cfg.maxFileSize !== undefined && !same(cfg.maxFileSize, defaults.maxFileSize) ? [['maxFileSize']] : []),
  },
  {
    id: 'configPaths', roots: ['paths'], source: '`paths.include` and `paths.exclude` in .gatetest.json', effect: 'narrows the scan to some files, so the rest are never read',
    find: (cfg, defaults) => differing(cfg, defaults, 'paths'),
  },
  {
    id: 'configCi', roots: ['ci'], source: '`ci.host` in .gatetest.json', effect: 'retires CI configuration locations, so their workflows are never scanned',
    find: (cfg, defaults) => (isObj(cfg.ci) && cfg.ci.host !== undefined && !same(cfg.ci.host, isObj(defaults.ci) ? defaults.ci.host : undefined) ? [['ci', 'host']] : []),
  },
  {
    id: 'configGate', roots: ['gate'], source: '`gate.blockOnFailure: false` and `gate.enforceStanding` (either value) in .gatetest.json', effect: 'stops a blocked gate failing the process, or turns rule-standing enforcement on or off (ADR-021; an off-switch would let an unproven rule block, a hosted scan must not be switched)',
    find: (cfg) => (isObj(cfg.gate)
      ? [...(cfg.gate.blockOnFailure === false ? [['gate', 'blockOnFailure']] : []), ...(typeof cfg.gate.enforceStanding === 'boolean' ? [['gate', 'enforceStanding']] : [])]
      : []),
  },
  {
    id: 'configPolicy', roots: ['dependencyPolicy'], source: '`dependencyPolicy.exempt` in .gatetest.json', effect: 'exempts a denied dependency',
    find: (cfg) => (isObj(cfg.dependencyPolicy) && Array.isArray(cfg.dependencyPolicy.exempt) && cfg.dependencyPolicy.exempt.length > 0
      ? [['dependencyPolicy', 'exempt']] : []),
  },
]);

/**
 * Every OTHER config key the engine reads, with the reason a repository-supplied value cannot reduce what is scanned or
 * reported, lower a severity, or change a verdict. One line each; tests/audit-gate-config-class.test.js fails when a key is
 * read in src/ or lib/ and is in neither this list nor CONFIG_SOFTENING.
 */
const NOT_SOFTENING_CONFIG = Object.freeze({
  ignore: 'read through the ignore matcher, which an untrusted scan does not load (COMMITTED_SOFTENING.ignore); dead-code.js reads a plain-object alias that GateTestConfig does not carry',
  moduleTimeouts: 'a shorter timeout makes a module time out, which crashes it and closes the gate (fails closed)',
  reporting: 'where reports are written and which formats; changes no finding, severity or verdict',
  scanning: 'schema only: no engine code reads it',
  flaky: 'tuning of the flaky-test ledger, which an untrusted scan does not read at all (mod.untrusted)',
  retiredHosts: 'adds hosts the hardcoded-url module flags; can only add findings',
  owner: 'grants the licensed-module entitlement (more checks run); tracked as its own audit finding, never lowers a result',
  explorer: 'names a probe URL for the live modules; adds checks, lowers nothing',
  liveCrawler: 'names a probe URL for the live modules; adds checks, lowers nothing',
  targetUrl: 'names a probe URL for the live modules; adds checks, lowers nothing',
  webUrl: 'names a probe URL for the live modules; adds checks, lowers nothing',
  wpUrl: 'names a probe URL for the WordPress modules; adds checks, lowers nothing',
});

const COMMITTED_SOFTENING = Object.freeze([
  ...FILE_SOFTENING,
  { id: 'customModule', source: 'repository modules in .gatetest/modules/*.js', effect: 'runs repository code, or replaces a built-in module of the same name' },
  { id: 'inlineMarker', source: 'inline suppression comments in the scanned source (`secrets-ok`, `error-ok`, `no-slop-ok`, `gitleaks:allow`, ...)', effect: 'silences the finding on that line' },
  ...CONFIG_SOFTENING.map(({ id, source, effect }) => ({ id, source, effect })),
]);

function keptOptions(entry, moduleName) {
  const out = {};
  for (const k of UNTRUSTED_KEPT_MODULE_OPTIONS) {
    if (k.module === moduleName && isObj(entry) && entry[k.option] !== undefined) out[k.option] = entry[k.option];
  }
  return out;
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/**
 * The effective config of a scan: the committed config with every softening
 * value put back to the shipped default when the scan is untrusted, and the
 * list of what was withheld (`[{id, key}]`). Trusted: the config as it is,
 * nothing withheld. Pure: `raw` is not mutated (copy on write).
 *
 * @param {object} raw       the merged config object (`GateTestConfig.config`)
 * @param {object} defaults  the shipped defaults (`DEFAULT_CONFIG`)
 * @param {{untrusted: boolean}} resolved  from resolveTrust
 * @returns {{config: object, withheld: Array<{id: string, key: string}>}}
 */
function effectiveConfig(raw, defaults, resolved) {
  if (!resolved || resolved.untrusted !== true || !isObj(raw)) return { config: raw, withheld: [] };
  // Copy on write along each withheld path only: every other value is the SAME object the
  // trusted run reads (a JSON round trip would change values it cannot represent).
  const config = { ...raw };
  const base = isObj(defaults) ? defaults : {};
  const withheld = [];
  for (const rule of CONFIG_SOFTENING) {
    for (const keyPath of rule.find(raw, base)) {
      withheld.push({ id: rule.id, key: keyPath.join('.') });
      let parent = config;
      for (const k of keyPath.slice(0, -1)) {
        parent[k] = isObj(parent[k]) ? { ...parent[k] } : parent[k];
        parent = parent[k];
      }
      const last = keyPath[keyPath.length - 1];
      const fallback = keyPath.reduce((o, k) => (isObj(o) ? o[k] : undefined), base);
      const kept = keyPath[0] === 'modules' && keyPath.length === 2 ? keptOptions(raw.modules[keyPath[1]], keyPath[1]) : null;
      if (fallback === undefined) delete parent[last];
      else parent[last] = clone(fallback);
      if (kept && Object.keys(kept).length > 0) parent[last] = { ...(isObj(parent[last]) ? parent[last] : {}), ...kept };
    }
  }
  return { config, withheld };
}

/**
 * Apply `effectiveConfig` to a GateTestConfig in place, once. Both the facade
 * (`GateTest`, which reads suites and `enabled` before any runner exists) and
 * the runner (which can be built straight on a config) call it; the second
 * call returns the first call's list. The list is kept on the config as
 * `trustWithheld`. Trusted: nothing changes and the list is empty.
 *
 * @param {{config: object, trustWithheld?: Array}} cfg  a GateTestConfig
 * @param {{untrusted: boolean}} resolved
 * @param {object} DEFAULT_CONFIG  the shipped defaults, from config.js (the caller's require)
 * @returns {Array<{id: string, key: string}>}
 */
function applyToConfig(cfg, resolved, DEFAULT_CONFIG) {
  if (!cfg || typeof cfg !== 'object' || !isObj(cfg.config)) return [];
  if (Array.isArray(cfg.trustWithheld) && cfg.trustAppliedAs === (resolved && resolved.mode)) return cfg.trustWithheld;
  // The shipped defaults are passed in, never required here: a require of config.js would make every module that reads
  // an inline marker reach registry.js (a computed-path load; tests/privacy-no-code-execution.test.js).
  if (!isObj(DEFAULT_CONFIG)) throw new Error('applyToConfig needs the shipped defaults (third argument): refusing to guess them');
  const { config, withheld } = effectiveConfig(cfg.config, DEFAULT_CONFIG, resolved);
  if (resolved && resolved.untrusted === true) cfg.config = config;
  // A trusted run applies the committed config, and records what an untrusted one would have withheld
  // (`summary.trust.configPresent`), so a public view knows its result is softened by config.
  const pending = resolved && resolved.untrusted === true ? [] : effectiveConfig(cfg.config, DEFAULT_CONFIG, { untrusted: true }).withheld;
  Object.defineProperty(cfg, 'trustPending', { value: pending, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(cfg, 'trustWithheld', { value: withheld, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(cfg, 'trustAppliedAs', { value: resolved && resolved.mode, writable: true, configurable: true, enumerable: false });
  return withheld;
}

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

/**
 * The scope a module runs in (AUDIT-1, review blocker 2): who it is, whether the scan is untrusted, and the run's
 * marker ledger. `src/core/inline-markers.js` reads it, so every inline suppression marker a module tests goes
 * through one predicate without the module being handed the trust flag.
 * @template T
 * @param {{untrusted: boolean, module: string, ledger: object}} ctx
 * @param {() => T} fn
 * @returns {T}
 */
function runWithMarkerScope(ctx, fn) {
  return scope().run({ ...scope().getStore(), marker: ctx }, fn);
}

/** The enclosing marker scope, or undefined outside a runner's module run. */
function markerScope() {
  const store = scope().getStore();
  return store ? store.marker : undefined;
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

/**
 * The public comment's view of a trusted run whose committed CONFIG softened it (`trust.configPresent`):
 * run the scan again as untrusted and carry that result as `trust.publicView` ({findings, findingSummary, engineMeta}), which
 * `publicView` in lib/public-pr-comment.js reads. A run with no config softening costs nothing extra.
 * A failed second run leaves the record as it was: the public view then says "not checked", never clean.
 * @param {object} result  a ScanResult from the trusted run
 * @param {() => Promise<object>} rerunUntrusted  runs the same scan inside runWithTrust('untrusted', ...)
 * @returns {Promise<object>}
 */
/** The most findings `trust.publicView` carries (the same ceiling as the carried suppressed records). */
const PUBLIC_VIEW_MAX_FINDINGS = 200;

async function withUnsoftenedConfigView(result, rerunUntrusted) {
  const trust = result && result.engineMeta && result.engineMeta.trust;
  const honoured = trust && trust.inlineMarkers && Array.isArray(trust.inlineMarkers.honoured) ? trust.inlineMarkers.honoured.length : 0;
  if (!trust || ((!Array.isArray(trust.configPresent) || trust.configPresent.length === 0) && honoured === 0)) return result;
  try {
    const again = await rerunUntrusted();
    const t = again && again.engineMeta && again.engineMeta.trust;
    if (!again || !Array.isArray(again.findings) || !t || t.mode !== TRUST.UNTRUSTED) return result;
    const capped = again.findings.slice(0, PUBLIC_VIEW_MAX_FINDINGS);
    return { ...result, engineMeta: { ...result.engineMeta, trust: { ...trust, publicView: { findings: capped, truncated: capped.length < again.findings.length, total: again.findings.length, findingSummary: again.findingSummary || null, engineMeta: { ...again.engineMeta, trust: { ...t, suppressed: [] } } } } } };
  } catch { // error-ok — the second run is best effort; without it the public view says "not checked"
    return result;
  }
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
function buildTrustRecord(resolved, counts, suppressed, foreign, withheld, pending, inline) {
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
    // Untrusted: the committed config keys that were NOT applied, named. Trusted: none were withheld.
    withheld: isUntrusted ? [...cleanWithheld(withheld), ...inlineWithheld(inline)] : [],
    // Trusted: the committed config keys that softened this run and that an untrusted scan would not apply.
    configPresent: isUntrusted ? [] : cleanWithheld(pending),
    // Inline suppression markers a module tested: honoured (trusted) or not honoured (untrusted), per module and marker.
    inlineMarkers: cleanInline(inline),
    foreignMarkers: cleanForeign(foreign),
    // Which findings a suppression marker was refused on (also inside foreignMarkers); [] says none.
    refusedSuppressions: cleanRefused(foreign && foreign.refusedSuppressions),
    disclosure: disclosureSentence({ mode: resolved.mode, counts: clean, total, foreignMarkers: cleanForeign(foreign), withheld: isUntrusted ? [...cleanWithheld(withheld), ...inlineWithheld(inline)] : [] }),
    // Untrusted: it hid nothing, so the list is empty. Trusted: the list the run
    // built, or null when it could not be built (a failure is "not listed", which
    // a public comment says out loud; it is never an empty list that reads clean).
    suppressed: isUntrusted ? [] : (suppressed && Array.isArray(suppressed.entries) ? suppressed.entries : null),
    suppressedTotal: !isUntrusted && suppressed && Number.isInteger(suppressed.total) ? suppressed.total : 0,
    suppressedTruncated: !isUntrusted && Boolean(suppressed && suppressed.truncated),
  };
}

function cleanWithheld(list) {
  return (Array.isArray(list) ? list : [])
    .filter((w) => w && typeof w.key === 'string' && typeof w.id === 'string')
    .map((w) => ({ id: w.id, key: w.key, ...(typeof w.module === 'string' ? { module: w.module } : {}), ...(Number.isInteger(w.count) ? { count: w.count } : {}) }));
}

const cleanTally = (list) => (Array.isArray(list) ? list : [])
  .filter((m) => m && typeof m.marker === 'string' && typeof m.module === 'string' && Number.isInteger(m.count) && m.count > 0)
  .map((m) => ({ module: m.module, marker: m.marker, count: m.count }));

/** `{honoured: [{module, marker, count}], notHonoured: [...]}` of a run's marker ledger, cleaned. */
function cleanInline(inline) {
  return { honoured: cleanTally(inline && inline.honoured), notHonoured: cleanTally(inline && inline.notHonoured) };
}

/** The untrusted run's markers it did not honour, as `withheld` entries named by marker. */
function inlineWithheld(inline) {
  return cleanInline(inline).notHonoured.map((m) => ({ id: 'inlineMarker', key: m.marker, module: m.module, count: m.count }));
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
  return { honoured: n(f && f.honoured), notHonoured: n(f && f.notHonoured), refused: n(f && f.refused), ineffective: n(f && f.ineffective), byMarker, lineWide: n(f && f.lineWide), refusedSuppressions: cleanRefused(f && f.refusedSuppressions) };
}

/** The refused suppressions a report names: identity and place only (no value). */
function cleanRefused(list) {
  const str = (v) => (typeof v === 'string' ? v : null);
  return (Array.isArray(list) ? list : []).map((e) => ({
    ruleId: str(e && e.ruleId), module: str(e && e.module), file: str(e && e.file),
    line: Number.isInteger(e && e.line) ? e.line : null, findingId: str(e && e.findingId),
    suppressedBy: Array.isArray(e && e.suppressedBy) ? e.suppressedBy.filter((m) => typeof m === 'string') : [],
    reason: str(e && e.reason),
    credentialTypes: Array.isArray(e && e.credentialTypes) ? e.credentialTypes.filter((m) => typeof m === 'string') : [],
    severity: str(e && e.severity),
  }));
}

/** " Refused: file:line (marker), ..." — where to look, capped so the line stays one line. */
function refusedNames(list) {
  const l = Array.isArray(list) ? list : [];
  if (l.length === 0) return '';
  const shown = l.slice(0, 5).map((e) => `${e.file || 'unknown file'}${e.line ? `:${e.line}` : ''} (${(e.suppressedBy || []).join(', ') || 'marker'})`);
  return ` Refused: ${shown.join('; ')}${l.length > 5 ? `; and ${l.length - 5} more` : ''}.`;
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
  if (f.refused > 0) out.push(`${f.refused} suppression${f.refused === 1 ? '' : 's'} refused (high-confidence live credential, or credential type not classified).${refusedNames(f.refusedSuppressions)}`);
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
    const w = Array.isArray(trust.withheld) ? trust.withheld : [];
    const cust = w.filter((x) => x.id === 'customModule');
    const cfg = w.filter((x) => x.id !== 'inlineMarker' && x.id !== 'customModule');
    const inl = w.filter((x) => x.id === 'inlineMarker');
    const named = (cfg.length > 0 ? ` Config not applied: ${cfg.map((x) => x.key).join(', ')}.` : '')
      + (cust.length > 0 ? ` Repository modules not loaded: ${cust.map((x) => x.key).join(', ')}.` : '')
      + (inl.length > 0 ? ` Inline suppressions not applied: ${inl.map((x) => `${x.key} (${x.count || 1})`).join(', ')}.` : '');
    return join(total > 0 ? `Repository-committed softening was not applied (${total} rule${total === 1 ? '' : 's'}): this scan does not take the repository's word for its own findings.${named}` : null);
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
  CONFIG_SOFTENING,
  NOT_SOFTENING_CONFIG,
  UNTRUSTED_KEPT_MODULE_OPTIONS,
  effectiveConfig,
  applyToConfig,
  resolveTrust,
  isUntrustedEnv,
  runWithTrust,
  runWithMarkerScope,
  markerScope,
  scopedTrust,
  runWithSuppressedCarried,
  carriesSuppressed,
  carryAsFindings,
  splitCarried,
  withUnsoftenedConfigView,
  PUBLIC_VIEW_MAX_FINDINGS,
  stripSuppressed,
  buildTrustRecord,
  disclosureSentence,
  untrustedDisclosure,
  foreignMarkerNote,
  totalOf,
};
