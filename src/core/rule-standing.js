'use strict';
/**
 * Rule standing — the ONE definition of how far a rule has earned the right
 * to block (ADR-021 Stage 0; Doctrine 16). Imported by the runner (stamps
 * `check.standing`), the finding registry, report provenance, the CLI
 * (`gatetest --standing`) and the generator (scripts/generate-rule-standing.js).
 * The Wilson function, the thresholds and the protected-family list live here
 * and nowhere else; tests/rule-standing.test.js refuses a second copy.
 *
 * Stage 0 labelled; STAGE 1 (ADR-021, decided by the lead) ENFORCES, with a
 * grace period. `standingDecision` is the ONE function that turns a stamp
 * into an effect (block / warn / not checked); the runner applies it once in
 * `addCheck`, so every reporter and the hosted verdict read the finding's
 * severity and need no second rule. ADR-034 section 4 (Craig 2026-11-25:
 * "execute it"): the DEFAULT mode on every surface is `report-first`, which
 * ends grace early: only a proven rule blocks. `resolveStandingMode` is the
 * ONE switch (GATETEST_STANDING_MODE, `.gatetest.json` "standing"); `strict`
 * keeps every error blocking, `grace` is the ADR-021 Stage 1 behaviour.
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

// Stage 1 grace (ADR-021 section 4): for GRACE_DAYS from GRACE_START a rule
// that blocks today but has too few judged findings to be decided keeps
// blocking, labelled. The one home of these two values; the end date is derived.
const GRACE_START = '2026-11-18';
const GRACE_DAYS = 60;

const STANDINGS = Object.freeze(['proven', 'warning', 'unproven']);

// A finding the module marks `liveFormatCredential: true` blocks under report-first whatever its rule's standing (lead
// decision 2026-11-26, revised same day, reversible by Craig; docs/ROADMAP.md KI 242): a provider-format credential
// (live-format-line.js, which reads every format list) that could be live and sits outside a test tree. NOT a module name or a
// message class: `security:plaintext-password-compare` or `hardcoded-url:localhost` are not leaked credentials.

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
// A judged-only rule id must look stable: lower-case segments joined by ':', no digit runs of 4+ (model ids, dates).
const STABLE_RULE_ID = /^[a-z][a-z0-9-]*(:[a-z0-9._-]+){0,2}$/;
const PLAUSIBLE_RULE_ID = /^[A-Za-z][A-Za-z0-9:_.-]*$/;

const DEFAULT_LEDGER_PATH = path.join(__dirname, '..', '..', 'website', 'app', 'data', 'rule-standing.json');

// A finding is in a protected family by WHAT IT IS, whichever module emits it
// (`security:secret`, `dataIntegrity:sql-injection` ...), not only by module name:
// its defect class (finding-registry.js CLASS_PATTERNS, the one taxonomy) or a
// token of its rule id. The module-name list above is the fallback.
const FAMILY_CLASSES = Object.freeze({
  secret: 'secrets',
  sqli: 'injection', 'shell-exec': 'injection', eval: 'injection', innerhtml: 'injection',
});
const FAMILY_RULE_TOKENS = Object.freeze({
  secrets: ['secret', 'secrets', 'credential', 'credentials', 'password', 'passwords', 'apikey', 'token'],
  injection: ['injection', 'sqli', 'nosql', 'xss', 'xxe', 'ldap', 'xpath', 'traversal', 'ssrf', 'prototype',
    'pollution', 'rce', 'eval', 'exec', 'shell', 'deserial', 'deserialize', 'deserialization', 'ssti'],
  'supply-chain': ['supply', 'dependency', 'dependencies', 'sbom', 'typosquat', 'lockfile'],
});
// A TOPIC word floors only beside a SINK word: `sql` is migration safety on its own
// (`sql:drop-table`) and `command` a UI noun (`command-palette`); `sql-concat` and
// `command-exec` are injection. A sink word is a whole token, or an `interpolat*` token.
const FAMILY_TOPIC_WITH_SINK = Object.freeze({
  injection: Object.freeze({ topics: ['sql', 'command'], sinks: ['injection', 'concat', 'sprintf', 'format', 'raw', 'exec', 'shell'], sinkPrefixes: ['interpolat'] }),
});
// Two-word rule ids (adjacent whole tokens): `hardcoded-key`, `private-key`, `jwt-none`.
const FAMILY_RULE_PHRASES = Object.freeze({
  secrets: ['hardcoded key', 'private key', 'jwt none'],
});

/**
 * Lower-cased word tokens of a rule id's NAME, split on non-alphanumerics and
 * camelCase. The first segment of a `module:rule` id is the module (a topic, `sql:`,
 * `env-vars:`), never evidence of a defect, and an ALL-CAPS segment is a data name
 * (`AUTH_GITHUB_SECRET`): neither floors on its own.
 */
function ruleTokens(ruleId) {
  const segs = String(ruleId || '').split(':');
  const name = segs.length > 1 ? segs.slice(1).filter((s) => !/^[A-Z0-9_]+$/.test(s)).join(' ') : segs[0];
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// A module segment that IS a defect, never a topic: `ssrf:tainted-url`.
const DEFECT_MODULE_SEGMENTS = Object.freeze({ ssrf: 'injection' });

/** The protected family of a finding: its defect class, then its rule id tokens, then its module. */
function protectedFamilyFor({ module, rule, cls }) {
  if (cls && FAMILY_CLASSES[cls]) return FAMILY_CLASSES[cls];
  const lead = String(rule || '').split(':')[0].toLowerCase();
  if (DEFECT_MODULE_SEGMENTS[lead]) return DEFECT_MODULE_SEGMENTS[lead];
  const tokens = ruleTokens(rule);
  for (const [family, words] of Object.entries(FAMILY_RULE_TOKENS)) {
    if (tokens.some((t) => words.includes(t))) return family;
  }
  for (const [family, { topics, sinks, sinkPrefixes }] of Object.entries(FAMILY_TOPIC_WITH_SINK)) {
    const hasSink = tokens.some((t) => sinks.includes(t) || sinkPrefixes.some((p) => t.startsWith(p)));
    if (hasSink && tokens.some((t) => topics.includes(t))) return family;
  }
  const spaced = ` ${tokens.join(' ')} `;
  for (const [family, phrases] of Object.entries(FAMILY_RULE_PHRASES)) {
    if (phrases.some((p) => spaced.includes(` ${p} `))) return family;
  }
  return protectedFamily(module);
}

/** The grace end date (YYYY-MM-DD, UTC): GRACE_START plus GRACE_DAYS. */
function graceEnd() {
  const d = new Date(`${GRACE_START}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + GRACE_DAYS);
  return d.toISOString().slice(0, 10);
}

/** Is the grace period still running at `now` (a Date or epoch ms; default the clock)? */
function graceActive(now = Date.now()) {
  const t = now instanceof Date ? now.getTime() : Number(now);
  return t < Date.parse(`${graceEnd()}T00:00:00Z`);
}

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
  const family = protectedFamilyFor({ module, rule: input.rule, cls: input.cls });
  if (input.evidenceNote) {
    notes.push(input.evidenceNote);
    // Precision is not the cause when the bound clears the warning bar: only the precondition is missing.
    if (!controlPair && bound !== null && bound >= WARNING_BOUND) notes.push('not checked because it has no control pair, not because of its precision');
  }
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
 * Does the stamp rest on enough judged evidence to decide the rule? Fewer than
 * MIN_JUDGED findings, or a precision that would prove it but for the missing
 * control pair (a precondition, not a verdict on precision), is not enough.
 */
function hasEnoughEvidence(stamp) {
  if (!stamp) return false;
  if (stamp.n < MIN_JUDGED) return false;
  if (!stamp.controlPair && stamp.bound !== null && stamp.bound >= PROVEN_BOUND) return false;
  return true;
}

/**
 * THE decision (ADR-021 Stage 1; ADR-034 section 4 adds the default mode). What a
 * finding's standing does to the gate, by mode (`resolveStandingMode`):
 *   strict       standing never changes blocking: every error blocks (`unchanged`)
 *   grace        proven blocks; an unproven rule with too little evidence keeps
 *                blocking until the grace end, labelled (the ADR-021 behaviour)
 *   report-first the default: ONLY a proven rule blocks, plus every error whose module marked it a live-format credential (`liveFormatCredential`). `warning` standing
 *                is a warning; an unproven rule with too little evidence is
 *                `report` (keeps its own severity, never blocks); a rule
 *                measured below the warning bar is `not-checked` (info)
 * `legacy` is `strict` (accepted for GATETEST_STANDING_MODE only).
 * A protected family never reaches `not-checked`: computeStanding floors it at `warning`.
 * @param {object|null} stamp check.standing
 * @param {{mode?:string, enforce?:boolean, now?:Date|number}} [opts] `enforce: true` without a mode is `grace` (the pre-ADR-034 call); `now` is injected so grace is testable
 * @returns {{effect:string, grace?:boolean, until?:string, label:string|null}}
 */
function standingDecision(stamp, opts = {}) {
  const mode = opts.mode || (opts.enforce ? 'grace' : 'strict');
  if (mode === 'strict' || mode === 'legacy' || !stamp) return { effect: 'unchanged', label: null };
  if (mode === 'report-first' && opts.liveFormat === true) return { effect: 'block', enforced: true, label: ALWAYS_ENFORCED_LABEL };
  if (stamp.state === 'proven') return { effect: 'block', label: null };
  if (mode === 'grace' && !opts.noGrace && !hasEnoughEvidence(stamp) && graceActive(opts.now)) {
    const until = graceEnd();
    return { effect: 'block', grace: true, until, label: `unproven — blocking under grace until ${until}` };
  }
  const detail = String(stamp.reason || '').replace(/^not yet proven: /, '');
  if (stamp.state === 'warning') return { effect: 'warn', label: `not blocking: unproven rule (${detail})` };
  if (mode === 'report-first' && !hasEnoughEvidence(stamp)) {
    return { effect: 'report', label: `reported, not blocking: rule not yet proven (${detail})` };
  }
  return { effect: 'not-checked', label: `not checked: unproven rule (${detail})` };
}

/**
 * Apply the decision to one failing error check, once. A warn lowers severity
 * to warning, not-checked to info (never `notChecked: true`, which closes the
 * gate on a module); `report` keeps the severity and only stamps `standingEffect`
 * (confidence.js `wouldBlockFinding` reads it, the one place blocking is decided);
 * `wouldBlock` is left as the confidence rule set it.
 * @returns {string} the effect applied
 */
function applyStanding(check, opts = {}) {
  if (!check || check.passed === true || check.severity !== 'error') return 'unchanged';
  const d = standingDecision(check.standing, { ...opts, liveFormat: check.liveFormatCredential === true });
  if (d.effect === 'warn') check.severity = 'warning';
  else if (d.effect === 'not-checked') check.severity = 'info';
  if (d.label) check.standingEffect = { effect: d.effect, label: d.label, ...(d.grace ? { grace: true, until: d.until } : {}), ...(d.enforced ? { enforced: true } : {}) };
  return d.effect;
}

/** The standing modes (ADR-034 section 4). `legacy` is an accepted alias of `strict`. */
const STANDING_MODES = Object.freeze(['report-first', 'grace', 'strict']);
const DEFAULT_STANDING_MODE = 'report-first';

function normalizeMode(v) {
  const m = String(v == null ? '' : v).trim().toLowerCase();
  if (m === 'legacy') return 'strict';
  return STANDING_MODES.includes(m) ? m : null;
}

/**
 * THE one switch: which standing mode does this run use? (ADR-034 section 4.)
 * Precedence, first that names a mode wins:
 *   1. env GATETEST_STANDING_MODE = report-first | grace | strict | legacy
 *   2. env GATETEST_ENFORCE_STANDING (the ADR-021 switch): `1` is grace, `0` is strict
 *   3. `explicit`: the `standingMode` option, then `.gatetest.json` `"standing"`
 *   4. the legacy boolean `gate.enforceStanding` / `--enforce-standing`: true is grace, false is strict
 *   5. the default, `report-first`, on every surface (hosted, Action, webhook, CLI)
 * An unrecognised value is ignored and the next source decides (the runner
 * says so in `summary.standing.ignoredMode`).
 * @param {{explicit?:string|null, enforceBoolean?:boolean|null, env?:object}} [p]
 * @returns {{mode:string, source:string, ignored?:string}}
 */
function resolveStandingMode({ explicit, enforceBoolean, env = process.env } = {}) {
  let ignored;
  const tryMode = (raw, source) => {
    if (raw === undefined || raw === null || raw === '') return null;
    const m = normalizeMode(raw);
    if (m) return { mode: m, source };
    ignored = String(raw);
    return null;
  };
  // off-by-default: 2026-11-25 the ADR-021 switch kept for compatibility (class b): `=1` is the stricter `grace` mode, `=0` is `strict`; the default is report-first (docs/ops/FEATURE-SWITCHES.md)
  const legacyEnforce = env.GATETEST_ENFORCE_STANDING === '1' ? { mode: 'grace', source: 'env GATETEST_ENFORCE_STANDING=1' } : null;
  const hit = tryMode(env.GATETEST_STANDING_MODE, 'env GATETEST_STANDING_MODE')
    || legacyEnforce
    || (env.GATETEST_ENFORCE_STANDING === '0' ? { mode: 'strict', source: 'env GATETEST_ENFORCE_STANDING=0' } : null)
    || tryMode(explicit, 'option or .gatetest.json "standing"')
    || (enforceBoolean === true ? { mode: 'grace', source: 'enforceStanding: true' } : null)
    || (enforceBoolean === false ? { mode: 'strict', source: 'enforceStanding: false' } : null)
    || { mode: DEFAULT_STANDING_MODE, source: 'default' };
  return ignored ? { ...hit, ignored } : hit;
}

const { blockingLine, passedLine, reportFirstReported, ALWAYS_ENFORCED_LABEL } = require('./standing-wording');

const { verdictKeys, bySourceOrder, VERDICT_CLASS, clusterRows, resolveRows } = require('./rule-standing-verdict-rows');


/**
 * Fold every human-judged source (reliability-corpus/verdicts/*.json) into the
 * per-rule accumulator `get(rule, module)`, ONCE, across all files (ADR-021
 * "Accumulation"). `acceptable` (a true finding the owner lives with) counts as a
 * true positive, `real` likewise, `false-positive` as a false one, `unsure` against the rule.
 *  - Identity: a finding judged in several files counts once; rows unify on a shared
 *    fingerprint OR a shared (repo, file, line, rule), so no finding gets two identities.
 *  - Conflicts: conservative. Any false-positive judgement makes the finding one; else any
 *    unsure makes it unsure; a true positive stands only when every judgement is true. A
 *    real/false-positive disagreement is returned as a conflict.
 *  - Opt-in: a finding counts toward a rule only if a source whose OWN `apply` lists the rule
 *    judged it; its verdict is still resolved over every judgement of it, opted in or not, so a
 *    false positive from any file drags it down. The rule's standing moves only when that
 *    deduplicated total reaches MIN_JUDGED. A protected
 *    family takes evidence from every source (its floor holds, so evidence cannot demote it).
 *    Every other judged rule is recorded with its counts and `held`.
 *  - Order: sources are processed in (judgedOn, id) order, so the result does not
 *    depend on the order the files were read.
 * Rows carry no repository name, sha or path: the source is "one estate repository".
 * @returns {{skipped: string[], conflicts: Array<{rule:string, n:number}>}}
 */
function applyJudgedSources(sources, get) {
  const srcs = [...sources].sort(bySourceOrder);
  const rows = [];
  for (const src of srcs) {
    (src.verdicts || []).forEach((v) => {
      const cls = VERDICT_CLASS[v.verdict];
      if (cls) rows.push({ index: rows.length, rule: v.rule, module: v.module, cls, src, keys: verdictKeys(v, src) });
    });
  }
  const rootOf = clusterRows(rows);
  const byRule = new Map();
  for (const r of rows) { if (!byRule.has(r.rule)) byRule.set(r.rule, []); byRule.get(r.rule).push(r); }
  const skipped = [];
  const conflicts = [];
  for (const rule of [...byRule.keys()].sort()) {
    const all = byRule.get(rule);
    const appliers = new Set(srcs.filter((x) => (x.apply || []).includes(rule)));
    // A rule named by an explicit `apply` entry is always kept; any other id must be a stable
    // lower-case shape (no message text, no data names, no digit runs such as model ids).
    if (!appliers.size && (!STABLE_RULE_ID.test(rule) || /\d{4,}/.test(rule))) { skipped.push(rule); continue; }
    const module = (all.find((r) => r.module) || {}).module || null;
    const protectedRule = protectedFamilyFor({ module, rule });
    // A finding is evidence for the rule only if an opted-in source judged it (or the rule is protected, or
    // nobody opted in and the counts are informational); its verdict is resolved over EVERY judgement of it.
    const mine = (members) => members.filter((m) => appliers.has(m.src));
    const gated = appliers.size && !protectedRule;
    const findings = resolveRows(all, rootOf, (members) => !gated || mine(members).length > 0, (members) => (gated ? mine(members) : members));
    const tally = { real: 0, acceptable: 0, fp: 0, unsure: 0 };
    for (const f of findings) tally[f.cls] += 1;
    const nConflicts = findings.filter((f) => f.conflict).length;
    if (nConflicts) conflicts.push({ rule, n: nConflicts });
    const e = get(rule, module);
    const n = findings.length;
    const against = tally.fp + tally.unsure;
    e.judged = e.judged || [];
    for (const src of srcs) {
      const mineF = findings.filter((f) => f.last === src);
      if (mineF.length) e.judged.push({ source: src.id, judgedOn: (src.source || {}).judgedOn, n: mineF.length, real: mineF.filter((f) => f.cls === 'real').length, acceptable: mineF.filter((f) => f.cls === 'acceptable').length, falsePositive: mineF.filter((f) => f.cls === 'fp').length, ...(tally.unsure ? { unsure: mineF.filter((f) => f.cls === 'unsure').length } : {}) });
    }
    if ((appliers.size && n >= MIN_JUDGED) || protectedRule) {
      e.tp += tally.real + tally.acceptable;
      e.fp += against;
      if (appliers.size) {
        const from = e.judged.length === 1 ? 'one estate repository' : `${e.judged.length} judging runs`;
        const last = e.judged[e.judged.length - 1];
        e.evidenceNote = `judged on ${n} findings from ${from} (${last.judgedOn}): ${tally.real} real, ${tally.acceptable} acceptable (counted true), ${tally.fp} false positive${tally.unsure ? `, ${tally.unsure} unsure (counted against)` : ''}`;
      }
    } else {
      const why = appliers.size ? `held: n=${n} of the ${MIN_JUDGED} needed` : 'held: not in the apply list';
      e.held = { reason: why, evidence: { n, tp: tally.real + tally.acceptable, fp: against, lowerBound: round4(wilsonLowerBound(tally.real + tally.acceptable, n)) } };
    }
  }
  return { skipped, conflicts: conflicts.sort((x, y) => (x.rule < y.rule ? -1 : 1)) };
}

/**
 * The generated ledger, from evidence. Pure.
 * @param {object} inputs
 * @param {Array<{rule:string, module?:string, verdict:string}>} inputs.verdicts judged corpus verdicts
 * @param {Array<{rule:string, module?:string}>} inputs.plantedHits planted vulnerabilities credited to exactly one rule
 * @param {Array<{rule:string, module?:string, findings?:number}>} inputs.precisionRules the published per-rule table
 * @param {Map<string, number>} inputs.controlPairs rule id to marker count
 * @param {Array<object>} [inputs.judgedSources] human-judged verdict documents (applyJudgedSource)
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
  const { skipped: judgedSkipped, conflicts: judgedConflicts } = applyJudgedSources(inputs.judgedSources || [], get);
  for (const [rule, count] of inputs.controlPairs || []) if (count > 0 && PLAUSIBLE_RULE_ID.test(rule)) get(rule, null);
  const demotions = inputs.demotions || {};
  const rules = [...byRule.values()]
    .map((e) => {
      const controlPairs = (inputs.controlPairs && inputs.controlPairs.get(e.rule)) || 0;
      const demoted = Object.prototype.hasOwnProperty.call(demotions, e.rule);
      const c = computeStanding({ ...e, controlPairs, demoted });
      if (e.held) c.reason = `${c.reason}; ${e.held.reason}`;
      return {
        ...c, controlPairs, demoted, observed: e.observed,
        ...(e.judged ? { judged: e.judged } : {}), ...(e.evidenceNote ? { evidenceNote: e.evidenceNote } : {}), ...(e.held ? { held: e.held } : {}),
      };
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
    ...(judgedSkipped.length ? { judgedRulesSkippedUnstableId: judgedSkipped.length } : {}),
    ...(judgedConflicts.length ? { judgedConflicts } : {}),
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

/**
 * Separate genuinely actionable blocking true positives (`real`) from
 * non-blocking `acceptable` findings and false positives (`falsePositive` + `unsure`)
 * for a single ledger rule entry so `acceptable` verdicts never inflate
 * blocking precision metrics.
 */
function actionableMetricsForRule(ruleEntry) {
  const judged = Array.isArray(ruleEntry && ruleEntry.judged) ? ruleEntry.judged : [];
  let real = 0;
  let acceptable = 0;
  let fp = 0;
  for (const j of judged) {
    real += Number(j.real) || 0;
    acceptable += Number(j.acceptable) || 0;
    fp += (Number(j.falsePositive) || 0) + (Number(j.unsure) || 0);
  }
  const n = real + acceptable + fp;
  return {
    ruleId: (ruleEntry && ruleEntry.ruleId) || null,
    n,
    real,
    acceptable,
    fp,
    actionableRate: n > 0 ? round4(real / n) : null,
    actionableLowerBound: round4(wilsonLowerBound(real, n)),
    nonActionableRate: n > 0 ? round4((acceptable + fp) / n) : null,
    inflatedByAcceptable: n > 0 && acceptable > 0,
  };
}

/**
 * Aggregate actionable vs acceptable vs false-positive precision across an entire
 * rule-standing ledger. Never folds `acceptable` into actionable precision.
 */
function actionableSummary(ledger) {
  const rules = (ledger && Array.isArray(ledger.rules)) ? ledger.rules : [];
  let judgedRules = 0;
  let real = 0;
  let acceptable = 0;
  let fp = 0;
  let inflatedRules = 0;
  for (const r of rules) {
    const m = actionableMetricsForRule(r);
    if (m.n === 0) continue;
    judgedRules += 1;
    real += m.real;
    acceptable += m.acceptable;
    fp += m.fp;
    if (m.inflatedByAcceptable) inflatedRules += 1;
  }
  const n = real + acceptable + fp;
  return {
    judgedRules,
    inflatedRules,
    n,
    real,
    acceptable,
    fp,
    actionableRate: n > 0 ? round4(real / n) : null,
    actionableLowerBound: round4(wilsonLowerBound(real, n)),
    nonActionableRate: n > 0 ? round4((acceptable + fp) / n) : null,
  };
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
  const key = `${module || ''}\u0000${ruleId}\u0000${opts.cls || ''}`;
  let stamp = loaded.memo.get(key);
  if (!stamp) {
    const e = loaded.byRule.get(ruleId) || {};
    // Recomputed from the ledger's evidence with the module the finding came
    // from, so a protected family's floor holds even for a rule the ledger
    // learned from a control-pair marker alone (module unknown there).
    const c = computeStanding({ rule: ruleId, module: e.module || module, tp: e.tp, fp: e.fp, controlPairs: e.controlPairs, demoted: e.demoted, cls: opts.cls, evidenceNote: e.evidenceNote });
    stamp = Object.freeze({ state: c.standing, n: c.n, fp: c.fp, bound: c.lowerBound, controlPair: c.controlPair, reason: c.reason });
    loaded.memo.set(key, stamp);
  }
  return stamp;
}

/**
 * The one provenance line (ADR-021 2.4): which ledger stamped this report.
 * `enforcement` is 'shadow' or 'enforced'; under grace it names the end date.
 */
function provenanceLine(opts = {}) {
  const mode = opts.mode || (opts.enforce ? 'grace' : 'strict');
  const enforcement = mode === 'strict' ? 'shadow' : 'enforced';
  const loaded = loadLedger(opts.ledgerPath);
  if (loaded.status !== 'ok') return { status: 'not checked', reason: loaded.reason, enforcement, mode };
  const l = loaded.ledger;
  return {
    status: 'ok',
    source: 'website/app/data/rule-standing.json',
    sourceGeneratedAt: l.sourceGeneratedAt || null,
    sha256: loaded.sha256,
    counts: l.counts,
    enforcement,
    mode,
    ...(mode === 'grace' ? { grace: { start: GRACE_START, until: graceEnd(), active: graceActive(opts.now) } } : {}),
  };
}

module.exports = {
  Z, MIN_JUDGED, PROVEN_BOUND, WARNING_BOUND, GRACE_START, GRACE_DAYS, STANDINGS,
  FAMILY_CLASSES, FAMILY_RULE_TOKENS, STANDING_MODES, DEFAULT_STANDING_MODE, ALWAYS_ENFORCED_LABEL, resolveStandingMode, blockingLine, passedLine, reportFirstReported, protectedFamilyFor, graceEnd, graceActive, hasEnoughEvidence, standingDecision, applyStanding, PROTECTED_FAMILIES, DEFAULT_LEDGER_PATH,
  wilsonLowerBound, computeStanding, buildLedger, countStandings, actionableMetricsForRule, actionableSummary, protectedFamily, explain,
  loadLedger, standingFor, provenanceLine, _resetCache, _useLedger,
};
