'use strict';
/**
 * Rule standing — the ONE definition of how far a rule has earned the right
 * to block (ADR-021 Stage 0; Doctrine 16). Imported by the runner (stamps
 * `check.standing`), the finding registry, report provenance, the CLI
 * (`gatetest --standing`) and the generator (scripts/generate-rule-standing.js).
 * The Wilson function, the thresholds and the protected-family list live here
 * and nowhere else; tests/rule-standing.test.js refuses a second copy.
 *
 * STAGE 0 IS READ-ONLY. A standing is a label on a finding. It never changes
 * severity, confidence or `blocking`: what blocks is still decided by
 * src/core/confidence.js alone. Enforcement is Stage 1 and needs Craig's go.
 *
 * Three standings (ADR-021's `provisional` / `not_checked` read as
 * `warning` / `unproven` here; the same conditions):
 *   proven    n >= MIN_JUDGED, Wilson lower bound >= PROVEN_BOUND, and a
 *             control pair (a precondition, never evidence)
 *   warning   has a control pair and either (n < MIN_JUDGED and fp = 0) or
 *             (n >= MIN_JUDGED and WARNING_BOUND <= bound < PROVEN_BOUND)
 *   unproven  everything else: "not yet proven", never "failing"
 * Protected families (secrets, supply chain, injection) never sit below
 * `warning`. A rule on the field-demotion list steps one standing down,
 * never below `warning` for a protected family.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const Z = 1.96; // Wilson 95%
const MIN_JUDGED = 20;
const PROVEN_BOUND = 0.95;
const WARNING_BOUND = 0.8;

const STANDINGS = Object.freeze(['proven', 'warning', 'unproven']);

// Protected families, as module names (ADR-021 2.2). A test pins every name
// against src/core/registry.js. The floor is `warning`.
const PROTECTED_FAMILIES = Object.freeze({
  secrets: Object.freeze(['secrets', 'secretRotation']),
  'supply-chain': Object.freeze(['dependencies', 'sbom']),
  injection: Object.freeze(['crossFileTaint', 'liveSqlInjection', 'liveXss', 'livePathTraversal', 'promptSafety']),
});

// A control-pair marker is read with `\S+` (control-pairs.js), so a test that
// quotes the marker inside a string yields `secrets"`. Only an id shaped like a
// rule identity may enter the ledger from a marker alone.
const PLAUSIBLE_RULE_ID = /^[A-Za-z][A-Za-z0-9:_.-]*$/;

const DEFAULT_LEDGER_PATH = path.join(__dirname, '..', '..', 'website', 'app', 'data', 'rule-standing.json');

/** The family a module belongs to, or null. */
function protectedFamily(module) {
  for (const [family, modules] of Object.entries(PROTECTED_FAMILIES)) {
    if (modules.includes(module)) return family;
  }
  return null;
}

/**
 * Wilson 95% lower bound of `tp` successes in `n` trials; null when n is 0.
 * @param {number} tp
 * @param {number} n
 * @returns {number|null}
 */
function wilsonLowerBound(tp, n) {
  if (!(n > 0)) return null;
  const p = tp / n;
  const z2 = Z * Z;
  const centre = p + z2 / (2 * n);
  const margin = Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return Math.max(0, (centre - margin) / (1 + z2 / n));
}

const round4 = (x) => (x === null ? null : Math.round(x * 10000) / 10000);

/** The standing a rule's evidence earns before any demotion or family floor. */
function earnedStanding({ n, fp, bound, controlPair }) {
  if (!controlPair) return 'unproven';
  if (n >= MIN_JUDGED) {
    if (bound >= PROVEN_BOUND) return 'proven';
    return bound >= WARNING_BOUND ? 'warning' : 'unproven';
  }
  return fp === 0 ? 'warning' : 'unproven';
}

/**
 * One rule's standing from its evidence.
 * @param {{rule:string, module?:string|null, tp?:number, fp?:number, controlPairs?:number, demoted?:boolean, observed?:number}} input
 * @returns {{ruleId:string, module:string|null, n:number, tp:number, fp:number, lowerBound:number|null, controlPair:boolean, standing:string, reason:string}}
 */
function computeStanding(input) {
  const tp = input.tp || 0;
  const fp = input.fp || 0;
  const n = tp + fp;
  const controlPair = (input.controlPairs || 0) > 0;
  const module = input.module || null;
  const bound = wilsonLowerBound(tp, n);
  let standing = earnedStanding({ n, fp, bound, controlPair });
  const notes = [];
  if (input.demoted && standing !== 'unproven') {
    standing = standing === 'proven' ? 'warning' : 'unproven';
    notes.push('stepped down one standing by field-measured demotion');
  }
  const family = protectedFamily(module);
  if (family && standing === 'unproven') {
    standing = 'warning';
    notes.push(`protected family "${family}": never below warning`);
  }
  return {
    ruleId: input.rule,
    module,
    n,
    tp,
    fp,
    lowerBound: round4(bound),
    controlPair,
    standing,
    reason: reasonFor({ standing, n, fp, bound, controlPair, notes }),
  };
}

function reasonFor({ standing, n, fp, bound, controlPair, notes }) {
  const base = [];
  if (!controlPair) base.push('no control pair');
  if (n === 0) base.push('no judged findings');
  else base.push(`${n} judged finding${n === 1 ? '' : 's'}, ${fp} false positive${fp === 1 ? '' : 's'}, precision lower bound ${round4(bound)}`);
  if (standing === 'proven') return `proven: ${base.join('; ')}`;
  const need = n >= MIN_JUDGED ? `needs a lower bound of ${PROVEN_BOUND}` : `needs at least ${MIN_JUDGED} judged findings with a lower bound of ${PROVEN_BOUND}`;
  return `not yet proven: ${[...base, need, ...notes].join('; ')}`;
}

/** One line of plain words for a finding's standing (the one wording function). */
function explain(entry) {
  if (!entry) return 'rule standing not checked';
  return entry.standing === 'proven'
    ? `proven rule (${entry.reason.replace(/^proven: /, '')})`
    : `unproven rule: ${entry.reason.replace(/^not yet proven: /, 'not yet proven; ')}`;
}

/**
 * The generated ledger, from evidence. Pure.
 * @param {object} inputs
 * @param {Array<{rule:string, module?:string, verdict:string}>} inputs.verdicts judged corpus verdicts
 * @param {Array<{rule:string, module?:string}>} inputs.plantedHits planted vulnerabilities credited to exactly one rule
 * @param {Array<{rule:string, module?:string, findings?:number}>} inputs.precisionRules the published per-rule table
 * @param {Map<string, number>} inputs.controlPairs rule id to marker count
 * @param {Object<string, object>} [inputs.demotions] active field demotions
 * @param {string} [inputs.engineVersion]
 * @param {string} [inputs.sourceGeneratedAt]
 */
function buildLedger(inputs) {
  const byRule = new Map();
  const get = (rule, module) => {
    if (!byRule.has(rule)) byRule.set(rule, { rule, module: module || null, tp: 0, fp: 0, observed: 0 });
    const e = byRule.get(rule);
    if (!e.module && module) e.module = module;
    return e;
  };
  for (const r of inputs.precisionRules || []) get(r.rule, r.module).observed = r.findings || 0;
  for (const v of inputs.verdicts || []) {
    if (v.verdict === 'real') get(v.rule, v.module).tp += 1;
    else if (v.verdict === 'false-positive') get(v.rule, v.module).fp += 1;
  }
  for (const p of inputs.plantedHits || []) get(p.rule, p.module).tp += 1;
  for (const [rule, count] of inputs.controlPairs || []) if (count > 0 && PLAUSIBLE_RULE_ID.test(rule)) get(rule, null);
  const demotions = inputs.demotions || {};
  const rules = [...byRule.values()]
    .map((e) => {
      const controlPairs = (inputs.controlPairs && inputs.controlPairs.get(e.rule)) || 0;
      const demoted = Object.prototype.hasOwnProperty.call(demotions, e.rule);
      return { ...computeStanding({ ...e, controlPairs, demoted }), controlPairs, demoted, observed: e.observed };
    })
    .sort((a, b) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));
  return {
    schemaVersion: 1,
    note: 'Generated by scripts/generate-rule-standing.js; never hand-edited. Stage 0 of ADR-021: a label, not a gate. "unproven" means not yet proven, not failing.',
    engineVersion: inputs.engineVersion || null,
    sourceGeneratedAt: inputs.sourceGeneratedAt || null,
    thresholds: { z: Z, minJudged: MIN_JUDGED, provenBound: PROVEN_BOUND, warningBound: WARNING_BOUND },
    protectedFamilies: PROTECTED_FAMILIES,
    counts: countStandings(rules),
    // Ids that embed message text: a rename of the message forks the rule's
    // evidence (ADR-021 2.2 "Unstable ids"; the stable-id map is a later stage).
    unstableIds: rules.filter((r) => /\s/.test(r.ruleId)).map((r) => r.ruleId),
    rules,
  };
}

/** {proven, warning, unproven, total} over ledger rules. */
function countStandings(rules) {
  const counts = { proven: 0, warning: 0, unproven: 0, total: 0 };
  for (const r of rules) { counts[r.standing] += 1; counts.total += 1; }
  return counts;
}

let _cache = null;
let _ledgerOverride = null;

/**
 * Load the ledger once per process (`_useLedger` points it at another file, for tests). Never throws: a missing or malformed
 * file is `{status:'not-checked'}` and the scan carries on unstamped.
 * @returns {{status:'ok'|'not-checked', ledger?:object, sha256?:string, byRule?:Map<string,object>, reason?:string}}
 */
function loadLedger(filePath = _ledgerOverride || DEFAULT_LEDGER_PATH) {
  if (_cache && _cache.filePath === filePath) return _cache.value;
  let value;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const ledger = JSON.parse(raw);
    if (!ledger || !Array.isArray(ledger.rules)) throw new Error('no rules array');
    value = {
      status: 'ok',
      ledger,
      sha256: crypto.createHash('sha256').update(raw).digest('hex'),
      byRule: new Map(ledger.rules.map((r) => [r.ruleId, r])),
      memo: new Map(),
    };
  } catch (err) {
    value = { status: 'not-checked', reason: `rule-standing ledger unavailable (${err.code || err.message})` };
  }
  _cache = { filePath, value };
  return value;
}

/** Test-only: forget the cached ledger. */
function _resetCache() { _cache = null; _ledgerOverride = null; }

/** Test-only: read this ledger file instead of the committed one. */
function _useLedger(file) { _ledgerOverride = file; _cache = null; }

/**
 * The stamp for one finding, or null when there is no ledger (not checked).
 * A rule the ledger has never seen has no judged finding and no control pair,
 * so it is computed by the same function from empty evidence.
 * @param {string} ruleId rule identity (src/core/rule-identity.js)
 * @param {string|null} module
 */
function standingFor(ruleId, module, opts = {}) {
  const loaded = opts.ledger
    ? { status: 'ok', byRule: new Map(opts.ledger.rules.map((r) => [r.ruleId, r])), memo: new Map() }
    : loadLedger(opts.ledgerPath);
  if (loaded.status !== 'ok' || !ruleId) return null;
  const key = `${module || ''}\u0000${ruleId}`;
  let stamp = loaded.memo.get(key);
  if (!stamp) {
    const e = loaded.byRule.get(ruleId) || {};
    // Recomputed from the ledger's evidence with the module the finding came
    // from, so a protected family's floor holds even for a rule the ledger
    // learned from a control-pair marker alone (module unknown there).
    const c = computeStanding({ rule: ruleId, module: e.module || module, tp: e.tp, fp: e.fp, controlPairs: e.controlPairs, demoted: e.demoted });
    stamp = Object.freeze({ state: c.standing, n: c.n, fp: c.fp, bound: c.lowerBound, controlPair: c.controlPair, reason: c.reason });
    loaded.memo.set(key, stamp);
  }
  return stamp;
}

/**
 * The one provenance line (ADR-021 2.4): which ledger stamped this report.
 * `enforcement` is always 'shadow' in Stage 0.
 */
function provenanceLine(opts = {}) {
  const loaded = loadLedger(opts.ledgerPath);
  if (loaded.status !== 'ok') return { status: 'not checked', reason: loaded.reason, enforcement: 'shadow' };
  const l = loaded.ledger;
  return {
    status: 'ok',
    source: 'website/app/data/rule-standing.json',
    sourceGeneratedAt: l.sourceGeneratedAt || null,
    sha256: loaded.sha256,
    counts: l.counts,
    enforcement: 'shadow',
  };
}

module.exports = {
  Z, MIN_JUDGED, PROVEN_BOUND, WARNING_BOUND, STANDINGS, PROTECTED_FAMILIES, DEFAULT_LEDGER_PATH,
  wilsonLowerBound, computeStanding, buildLedger, countStandings, protectedFamily, explain,
  loadLedger, standingFor, provenanceLine, _resetCache, _useLedger,
};
