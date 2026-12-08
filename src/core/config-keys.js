'use strict';
/**
 * Unknown `.gatetest.json` key detection (Doctrine #1 and #6): a key nothing
 * reads must be reported with its dotted path, never dropped in silence.
 *
 * The SCHEMA is not defined here. `KNOWN_ROOT_KEYS` and `DEFAULT_CONFIG` in
 * config.js are its one home; this module takes them as arguments so there is
 * no second list to drift (Doctrine #4). Sections whose children are not
 * fixed (`thresholds`, `suites`, `ignore`, `maxFileSize`) are not descended
 * into: a module reads thresholds by names that are not in the defaults.
 */

const GATING_MODE_NOTE = 'gating.mode is not supported: this gate blocks on error-severity findings. '
  + 'To run advisory, use `--report-only` (never blocks) or `"reportOnlyUntil": "YYYY-MM-DD"` '
  + '(advisory until that date, then enforcing)';

/** Same-concept substitutes, keyed on the exact unknown dotted path. */
const KEY_HINTS = {
  gating: 'gate',
  // Per-module severity overrides exist (runner.js honours modules.<name>.severity); only the root key is inert.
  severity: 'modules.<name>.severity',
};

const NO_EQUIVALENT_NOTE = 'no effect; use --sarif/--junit';
const SCANNING_NOTE = 'no effect; continuous scanning is driven by git-host webhooks or scheduled CI workflows, not .gatetest.json';

/**
 * Keys that look like settings but have no equivalent in `.gatetest.json`.
 * A "did you mean" hint at an unrelated key (e.g. `reporting` for `output`)
 * would be false, so the honest answer is "no equivalent" plus where to look.
 */
const KEY_NOTES = {
  output: 'no equivalent; use --sarif/--junit',
  artifacts: 'no equivalent; use --sarif/--junit',
  'reporting.formats': NO_EQUIVALENT_NOTE,
  scanning: SCANNING_NOTE,
};

/** What runner.js accepts for `modules.<name>.severity`; "warn" is an alias for "warning". */
const SEVERITY_ALIASES = { warn: 'warning' };
const SEVERITIES = new Set(['error', 'warning', 'info']);

/** One definition of the owner's severity word: the canonical value, or null when it is none of them. */
function normalizeSeverity(value) {
  if (typeof value !== 'string') return null;
  const v = SEVERITY_ALIASES[value] || value;
  return SEVERITIES.has(v) ? v : null;
}

/** Sections whose child keys are fixed by DEFAULT_CONFIG, so a typo inside is detectable. */
const CLOSED_SECTIONS = ['reporting', 'gate', 'flaky', 'incremental', 'paths', 'ci', 'dependencyPolicy'];

/** Optimal-string-alignment distance (insert, delete, substitute, adjacent swap). */
function editDistance(a, b) {
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  const d = Array.from({ length: x.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= y.length; j++) d[0][j] = j;
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[x.length][y.length];
}

/** The closest candidate within a typo-sized distance, or null. */
function nearestKey(key, candidates) {
  const limit = Math.max(1, Math.floor(String(key).length / 3));
  let best = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const dist = editDistance(key, c);
    if (dist < bestD) { best = c; bestD = dist; }
  }
  return bestD <= limit ? best : null;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function entry(path, hint, note) {
  return { path, hint: hint || null, note: note || null };
}

function nestedUnknown(section, fileSection, knownChildren) {
  const out = [];
  for (const child of Object.keys(fileSection)) {
    if (child.startsWith('$') || knownChildren.has(child)) continue;
    const near = nearestKey(child, knownChildren);
    const dotted = `${section}.${child}`;
    if (KEY_NOTES[dotted]) { out.push(entry(dotted, null, KEY_NOTES[dotted])); continue; }
    out.push(entry(dotted, near ? `${section}.${near}` : null));
  }
  return out;
}

/** `modules.<name>.severity` set to something the runner would drop: named, with its value. */
function invalidSeverities(modules) {
  const out = [];
  for (const [name, cfg] of Object.entries(modules)) {
    if (name.startsWith('$') || !isPlainObject(cfg) || !('severity' in cfg)) continue;
    if (normalizeSeverity(cfg.severity) !== null) continue;
    out.push(entry(`modules.${name}.severity`, null,
      `value ${JSON.stringify(cfg.severity)} is not one of error, warning, info (or "warn"); it is ignored`));
  }
  return out;
}

/**
 * @param {object} fileConfig parsed `.gatetest.json`
 * @param {{rootKeys:Set<string>, defaults:object, moduleNames:Set<string>}} schema
 * @returns {{path:string, hint:string|null, note:string|null}[]}
 */
function findUnknownKeys(fileConfig, schema) {
  if (!isPlainObject(fileConfig)) return [];
  const { rootKeys, defaults, moduleNames } = schema;
  const out = [];
  for (const key of Object.keys(fileConfig)) {
    if (key.startsWith('$')) continue;
    if (!rootKeys.has(key)) {
      const hint = moduleNames.has(key) ? `modules.${key}` : (KEY_HINTS[key] || (KEY_NOTES[key] ? null : nearestKey(key, rootKeys)));
      const note = key === 'gating' && isPlainObject(fileConfig[key]) && 'mode' in fileConfig[key]
        ? GATING_MODE_NOTE : (KEY_NOTES[key] || null);
      out.push(entry(key, hint, note));
    } else if (CLOSED_SECTIONS.includes(key) && isPlainObject(fileConfig[key]) && isPlainObject(defaults[key])) {
      out.push(...nestedUnknown(key, fileConfig[key], new Set(Object.keys(defaults[key]))));
    } else if (key === 'modules' && isPlainObject(fileConfig.modules)) {
      const known = new Set([...moduleNames, ...Object.keys(defaults.modules || {})]);
      if (known.size > 0) out.push(...nestedUnknown('modules', fileConfig.modules, known));
      out.push(...invalidSeverities(fileConfig.modules));
    } else if (key === 'ignore' && isPlainObject(fileConfig.ignore)) {
      // Only `ignore.paths` is read (runner.js _configIgnoreLines).
      out.push(...nestedUnknown('ignore', fileConfig.ignore, new Set(['paths'])));
    }
  }
  return out;
}

/** One human phrase for an entry, shared by the warning, the check and the doctor. */
function describeUnknownKey(e) {
  const base = e.hint ? `${e.path} (did you mean "${e.hint}"?)` : `${e.path} (no equivalent in this version)`;
  return e.note ? `${base}. ${e.note}` : base;
}

/** The console header line, or null when the config has nothing unrecognised. */
function configIgnoredLine(config) {
  const keys = config && Array.isArray(config.unknownKeys) ? config.unknownKeys : [];
  if (keys.length === 0) return null;
  return `config: ${keys.length} keys not recognised and ignored: ${keys.join(', ')}`;
}

module.exports = { normalizeSeverity, configIgnoredLine, findUnknownKeys, describeUnknownKey, nearestKey, editDistance, GATING_MODE_NOTE };
