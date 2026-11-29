'use strict';

/**
 * Finding registry — ONE defect is ONE finding, ranked by what matters.
 *
 * Why (2026-08-18 audit, Craig: "nailing the sore points matters most"):
 * the #1 complaint about every incumbent is noise. Ours had two shapes on
 * top of rule-level false positives:
 *   1. The same defect reported by several modules — `eval()` by security,
 *      codeQuality AND crossFileTaint (3 lines = 9 findings on NodeGoat);
 *      a secret by secrets + security:secret + a summary check (×4).
 *   2. Findings presented in module order, uncapped, with severity and
 *      confidence lost — the PR comment and hosted results were 45 flat
 *      strings, so a critical SQL injection sat under 44 style notes.
 *
 * This module is pure (no fs, no network) so it can be tested on hand-built
 * results with known answers. It never mutates counts the gate uses; it
 * annotates (`duplicateOf`) and RANKS, and reporters choose what to show.
 *
 *   normalizeFindings(results, opts)  → structured, deduped, ranked list
 *   summarizeFindings(findings)       → counts for headlines / footers
 *   annotateDuplicates(results)       → sets check.duplicateOf in place
 *   defectKey(finding)                → the ONE "same defect" identity
 *   propagateOverrides(results)       → an accepted risk covers the whole
 *                                       duplicate group, not one module's copy
 */

const { BLOCK_THRESHOLD, isBlockingFinding, foldBlockingChecks } = require('./confidence');
const { suggestLine } = require('./ignore-file');
const { toPosix } = require('./repo-path');
const { bandOf } = require('./severity-map');
const { cleanFindingText } = require('./finding-text');

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 };

// Which module "owns" a class of defect when several report it — the one
// whose finding carries the most actionable detail. Lower index wins.
const OWNER_PRIORITY = [
  'crossFileTaint', 'security', 'secrets', 'authBypass', 'ssrf', 'redos', 'cookieSecurity', 'tlsSecurity',
  'logPii', 'python', 'ruby', 'go', 'java', 'php', 'rust', 'csharp', 'kotlin', 'swift',
  'codeQuality', 'lint', 'undefinedRef', 'accessibility', 'seo', 'visual', 'links', 'documentation',
];

// Defect CLASSES — the same class at the same file:line is the same defect
// whichever module said it. Order matters only for readability.
const CLASS_PATTERNS = [
  ['eval', /\beval\b|\bnew\s+Function\b|arbitrary code execution/i],
  ['innerhtml', /innerHTML|dangerouslySetInnerHTML|document\.write/i],
  ['secret', /secret|api[ _-]?key|password|credential|private key|token found|hardcoded/i],
  ['sqli', /sql injection|sqli\b|unsanitized .*query|string-concatenated (sql|query)/i],
  ['open-redirect', /open redirect|redirect\(req\./i],
  ['shell-exec', /command injection|shell exec|exec(Sync)? with interpolated|child_process/i],
  ['gitignore', /\.gitignore/i],
  ['console-log', /console\.(log|debug|info)/i],
  ['unused', /unused (import|variable|export)|appears unused|never used/i],
  ['missing-alt', /missing alt/i],
  ['viewport', /viewport/i],
  ['unprotected-route', /unprotected route|missing authentication|no auth/i],
  ['dead-link', /dead|broken (internal )?link|placeholder link|href="#"/i],
  ['math-random', /Math\.random/i],
];

function classify(message) {
  const m = String(message || '');
  for (const [cls, re] of CLASS_PATTERNS) if (re.test(m)) return cls;
  return null;
}

/** Strip a trailing file[:line] from a check name to get the rule key. */
function ruleKeyOf(name, file) {
  let n = String(name || '');
  if (file) {
    for (const f of [file, file.replace(/\\/g, '/'), file.replace(/\//g, '\\')]) {
      const i = n.indexOf(f);
      if (i > 0) { n = n.slice(0, i).replace(/:$/, ''); break; }
    }
  }
  // fall back: cut at the first segment that looks like a path or a number
  const segs = n.split(':');
  const out = [];
  for (const s of segs) {
    if (out.length && (/[\\/]/.test(s) || /^\d+$/.test(s) || /\.[a-z0-9]{1,5}$/i.test(s))) break;
    out.push(s);
  }
  return out.join(':') || n;
}

function normPath(p) {
  return p ? cleanFindingText(toPosix(p)) : null;
}

/**
 * Flatten module results into structured findings, mark cross-module
 * duplicates, and rank: blocking first, then severity, then confidence.
 *
 * @param {Array<{module:string, checks?:Array}>} results   summary.results from the engine
 * @param {{ threshold?: number, includePassed?: boolean, modelVerdictsBlock?: boolean }} [opts]
 * @returns {Array<Finding>}
 */
function normalizeFindings(results, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : BLOCK_THRESHOLD;
  const modelVerdictsBlock = opts.modelVerdictsBlock === true;
  const findings = [];
  // The blocking findings with the check each came from: the gate's fold
  // (confidence.js foldBlockingChecks) reads the check, not the finding.
  const blockingEntries = [];
  for (const r of results || []) {
    const mod = r.module || r.name || 'unknown';
    for (const c of r.checks || []) {
      // Suppressed (.gatetestignore / baseline) checks are out of every
      // gate count in runner.js; they must be out of the ranked view too,
      // or the host verdict built on `blocking` re-enforces what the
      // customer explicitly dismissed.
      if (!c || c.passed || c.suppressed) continue;
      const severity = (c.severity || 'error').toLowerCase();
      // Text from a scanned file never reaches a finding raw (finding-text.js); identity for normal text.
      const name = cleanFindingText(c.name);
      const file = normPath(c.file || c.filePath || (c.details && !Array.isArray(c.details) && c.details.file) || null);
      const line = Number(c.line || (c.details && !Array.isArray(c.details) && c.details.line) || 0) || null;
      const confidence = typeof c.confidence === 'number' ? c.confidence : 1;
      // verdictSource (the Fifty, move 14): set once, in runner.js
      // TestResult.addCheck — this is a read, never a second definition.
      const verdictSource = c.verdictSource || 'deterministic';
      findings.push({
        id: `${mod}:${name}`,
        module: mod,
        rule: ruleKeyOf(name, cleanFindingText(c.file)),
        severity: SEVERITY_RANK[severity] === undefined ? 'info' : severity,
        confidence,
        verdictSource,
        // What a stricter policy would decide — preserved even when the
        // gate itself does not block on it (a model-judged finding by
        // default). See `isBlockingFinding` / `gate.modelVerdictsBlock`.
        wouldBlock: c.wouldBlock === true,
        // ADR-021 Stage 0: how far this rule has earned the right to block
        // (src/core/rule-standing.js). A label only; `blocking` below does
        // not read it. Null when the standing ledger was not available.
        standing: c.standing || null,
        // ADR-021 Stage 1: what enforced standing did to this finding
        // (blocking under grace, not blocking, or not checked), with its
        // reason. Null when standing is not enforced or changed nothing.
        standingEffect: c.standingEffect || null,
        // An ACTIVE accepted-risk override (src/core/accept-risk.js, set on
        // the check by runner.js) keeps the finding visible but off the
        // gate — exactly `blockingErrorChecks`'s rule. Until move 3's audit
        // (2026-10-15) this line ignored it: an override that PASSED the
        // gate still printed `blocking: true` in `--format json`, and the
        // hosted verdict (website/app/lib/gate-verdict.js) counts
        // `f.blocking`, so the same scan read BLOCKED there.
        blocking: severity === 'error'
          && !c.overriddenBy
          && isBlockingFinding({ severity, confidence, verdictSource, standingEffect: c.standingEffect }, threshold, modelVerdictsBlock),
        // The override record's id when one is active on this finding (its
        // own, or its duplicate group's — see propagateOverrides); null
        // otherwise. An expired override is NOT here: it blocks again.
        overriddenBy: c.overriddenBy && typeof c.overriddenBy.id === 'string' ? c.overriddenBy.id : null,
        file,
        line,
        // Per-page crawl attribution (#815): every crawled page URL this
        // one finding was folded from (`BaseModule#_foldLivePages`);
        // `file` is the first of them. Absent on every other finding.
        ...(Array.isArray(c.pages) && c.pages.length > 0 ? { pages: c.pages.map(cleanFindingText) } : {}),
        message: cleanFindingText(String(c.message || c.name || '')),
        // The raw reason a failure check could not run (src/core/diagnostic.js): local output only.
        ...(typeof c.diagnostic === 'string' && c.diagnostic ? { diagnostic: cleanFindingText(c.diagnostic) } : {}),
        suggestion: cleanFindingText(c.suggestion || c.fix || null),
        // Verified code quote (AI findings pass an evidence gate before
        // this field is populated) — reporters attach it so the reader
        // never takes an AI finding on faith (advancement #5).
        evidence: typeof c.evidence === 'string' && c.evidence ? cleanFindingText(c.evidence) : null,
        // classify on the message AND the rule name — a taint sink is named
        // `taint:sink:eval` while its message talks about flows, not eval().
        // A check that appends EXPLANATION to its message (why a proof was
        // refused, what the code quoted) names the part that states the defect
        // in `classMessage`: explanatory text must never sway the class — "cannot
        // prove it isn't eval" made a console.log finding class `eval` (GT-F.81).
        class: classify(`${typeof c.classMessage === 'string' ? c.classMessage : (c.message || '')} ${c.name || ''}`),
        duplicateOf: null,
        // The exact .gatetestignore line for this one finding (move 25) —
        // computed once here so the CLI, the PR comment and the report all
        // offer the same line, and one the matcher is known to honour.
        ignoreLine: suggestLine({ module: mod, name, ruleKey: ruleKeyOf(name, cleanFindingText(c.file)), file }),
      });
      const added = findings[findings.length - 1];
      if (added.blocking) blockingEntries.push({ finding: added, check: c });
    }
  }
  markDuplicates(findings, blockingEntries);
  return rank(findings);
}

function ownerRank(module) {
  const i = OWNER_PRIORITY.indexOf(module);
  return i === -1 ? OWNER_PRIORITY.length : i;
}

/**
 * The ONE answer to "is this the same defect?" — same repo-relative file,
 * same line, same defect class, whichever module said it. Null when any
 * part is unknown: a finding without a line or a class is never folded
 * into another, and never inherits another's override.
 * @param {{file?:string|null, line?:number|null, class?:string|null}} f  a normalized finding
 * @returns {string|null}
 */
function defectKey(f) {
  if (!f || !f.file || !f.line || !f.class) return null;
  return `${f.file}:${f.line}:${f.class}`;
}

/**
 * Presentation grouping: same `defectKey` (file + line + message class) from
 * different modules → the first by severity / confidence / owner is the
 * primary. Pure: returns id → primary id. Looser than the gate's fold — a
 * class read off the message — so it is used ONLY for findings that do not
 * block (markDuplicates) and for override coverage (propagateOverrides),
 * never for a count the gate decides on.
 * @returns {Map<string, string>}
 */
function classDuplicates(findings) {
  const out = new Map();
  const groups = new Map();
  for (const f of findings) {
    const key = defectKey(f);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) =>
      (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) ||
      (b.confidence - a.confidence) ||
      (ownerRank(a.module) - ownerRank(b.module)));
    const primary = group[0];
    for (const dup of group.slice(1)) {
      if (dup.module === primary.module) continue; // same module twice is its own bug, not a cross-module dup
      out.set(dup.id, primary.id);
    }
  }
  return out;
}

/**
 * Mark duplicates in place. A BLOCKING finding is folded only by the gate's
 * own definition (src/core/confidence.js `foldBlockingChecks`, which the
 * runner's blocking count and the real-world corpus also use), so the
 * ranked view's `blocking` count is the gate's count — the class grouping
 * below once folded a secret into an eval() on the same line of `eval.js`,
 * because the file name matched the eval class. A finding that does not
 * block may still be folded by class, for presentation only.
 */
function markDuplicates(findings, blockingEntries = []) {
  const fold = foldBlockingChecks(blockingEntries.map((e) => ({ id: e.finding.id, module: e.finding.module, check: e.check })));
  blockingEntries.forEach((e, i) => {
    const p = fold.primaryOf[i];
    if (p !== -1) e.finding.duplicateOf = blockingEntries[p].finding.id;
  });
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const [id, primaryId] of classDuplicates(findings)) {
    const dup = byId.get(id);
    if (!dup || dup.blocking || dup.duplicateOf) continue;
    const primary = byId.get(primaryId);
    dup.duplicateOf = (primary && primary.duplicateOf) || primaryId;
  }
}

// Within one severity band: exploitable classes before hygiene, and a
// concrete file:line before an aggregate summary ("12 broken links").
const CLASS_WEIGHT = { sqli: 0, eval: 0, 'shell-exec': 0, secret: 1, 'open-redirect': 1, innerhtml: 1, 'unprotected-route': 1, 'math-random': 2 };
function classWeight(f) {
  if (f.class && CLASS_WEIGHT[f.class] !== undefined) return CLASS_WEIGHT[f.class];
  if (/security|taint|ssrf|redos|auth|secret|tls|cookie|pii/i.test(f.module + ':' + f.rule)) return 3;
  return 5;
}
function rank(findings) {
  return findings.slice().sort((a, b) =>
    (Number(Boolean(a.duplicateOf)) - Number(Boolean(b.duplicateOf))) ||
    (Number(b.blocking) - Number(a.blocking)) ||
    (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) ||
    (b.confidence - a.confidence) ||
    (classWeight(a) - classWeight(b)) ||
    (Number(!(a.file && a.line)) - Number(!(b.file && b.line))) ||
    (ownerRank(a.module) - ownerRank(b.module)) ||
    String(a.file || '').localeCompare(String(b.file || '')) ||
    ((a.line || 0) - (b.line || 0)));
}

/** Headline numbers for reporters. Duplicates are excluded from every count. */
function summarizeFindings(findings) {
  const s = {
    total: 0, blocking: 0, softErrors: 0, warnings: 0, info: 0,
    duplicatesCollapsed: 0, hiddenLowConfidence: 0,
    // Findings an active accepted-risk override keeps off the gate.
    overridden: 0,
    // ADR-034: errors of a rule that has not earned blocking, reported and not blocking.
    reportedNotBlocking: 0,
    // The Fifty, move 14: model-judged findings — never in `blocking` unless
    // the gate opted in — counted separately from `softErrors` so a model
    // opinion held back by POLICY is never reported as "low confidence".
    modelJudged: 0, modelJudgedWouldBlock: 0,
  };
  for (const f of findings) {
    if (f.duplicateOf) { s.duplicatesCollapsed++; continue; }
    s.total++;
    if (f.verdictSource === 'model') {
      s.modelJudged++;
      if (f.wouldBlock) s.modelJudgedWouldBlock++;
    }
    if (f.overriddenBy) {
      // Accepted risk: real, recorded, not blocking — and NOT "low
      // confidence" either, so an overridden error never lands in
      // softErrors. A warning/info keeps its own bucket. This runs BEFORE
      // the band bucketing below: an overridden error is never blocking,
      // so bandOf would file it as 'held' and wrongly count a softError.
      s.overridden++;
      if (f.severity === 'error') continue;
    }
    // The band is the severity map's answer (src/core/severity-map.js), the
    // same one the PR comment and the hosted free suite print per finding.
    const band = bandOf(f);
    if (band === 'blocking') s.blocking++;
    else if (band === 'held') {
      // Held by standing (report-first) is its own reason, never "low confidence".
      if (f.standingEffect && f.standingEffect.effect === 'report') s.reportedNotBlocking++;
      else if (f.verdictSource !== 'model') { s.softErrors++; s.hiddenLowConfidence++; }
    } else if (band === 'warning') s.warnings++;
    else s.info++;
  }
  return s;
}

/**
 * In-place: stamp `duplicateOf` on the underlying checks so every reporter
 * that walks `summary.results` can hide cross-module duplicates without
 * changing the counts the gate decided on.
 */
function annotateDuplicates(results, opts = {}) {
  const findings = normalizeFindings(results, opts);
  const dupIds = new Map(findings.filter((f) => f.duplicateOf).map((f) => [f.id, f.duplicateOf]));
  let stamped = 0;
  for (const r of results || []) {
    const mod = r.module || r.name || 'unknown';
    for (const c of r.checks || []) {
      if (!c || c.passed) continue;
      const dup = dupIds.get(`${mod}:${c.name}`);
      if (dup) { c.duplicateOf = dup; stamped++; }
    }
  }
  return stamped;
}

/**
 * In-place: an ACTIVE accepted-risk override on any member of a duplicate
 * group (same `defectKey`) covers every member of that group.
 *
 * Why (move 3 audit, reproduced 2026-10-15 on a one-line `eval(input)` gluecron:allow-static-scan - comment describing the eval fixture, not code
 * fixture, `--suite standard`): security and codeQuality both report the
 * line; the registry folds codeQuality's copy under security's, so
 * `--format json` shows ONE issue, `security:security:eval():src/a.js:2`.
 * Accepting THAT id left the hidden codeQuality copy blocking — BLOCKED,
 * with the only id the customer could see already overridden. An override
 * is a decision about a defect, not about which module happened to say it.
 *
 * A member's OWN record wins: one with its own active override keeps it,
 * and one with its own EXPIRED override keeps blocking (the expiry is the
 * owner's explicit "stop accepting this"). Suppressed checks are out of
 * every count already and are left alone.
 *
 * Returns the module names whose checks gained an override, so the runner
 * can settle their pass/fail state again.
 *
 * @param {Array<{module:string, checks?:Array}>} results  live results (checks by reference)
 * @param {{ threshold?: number, modelVerdictsBlock?: boolean }} [opts]
 * @returns {{ covered: number, modules: string[] }}
 */
function propagateOverrides(results, opts = {}) {
  const findings = normalizeFindings(results, opts);
  const checkById = new Map();
  for (const r of results || []) {
    const mod = r.module || r.name || 'unknown';
    for (const c of r.checks || []) {
      if (c && !c.passed && !c.suppressed) {
        const id = `${mod}:${c.name}`;
        if (!checkById.has(id)) checkById.set(id, { check: c, module: mod });
      }
    }
  }
  // group id = the primary's id; the primary is its own group. The class
  // grouping, not the ranked view's `duplicateOf`: an override is a decision
  // about a defect, and this coverage predates (and is unchanged by) the
  // gate's stricter fold of the blocking count.
  const classDup = classDuplicates(findings);
  const groups = new Map();
  for (const f of findings) {
    if (!defectKey(f)) continue;
    const gid = classDup.get(f.id) || f.id;
    if (!groups.has(gid)) groups.set(gid, []);
    groups.get(gid).push(f.id);
  }
  let covered = 0;
  const modules = new Set();
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const entries = ids.map((id) => checkById.get(id)).filter(Boolean);
    const source = entries.find((e) => e.check.overriddenBy);
    if (!source) continue;
    for (const e of entries) {
      if (e.check.overriddenBy || e.check.expiredOverride) continue;
      e.check.overriddenBy = source.check.overriddenBy;
      // Which finding carried the record — so a reader of THIS check can
      // see it was covered through its duplicate, not by its own id.
      e.check.overrideVia = `${source.module}:${source.check.name}`;
      covered++;
      modules.add(e.module);
    }
  }
  return { covered, modules: [...modules] };
}

/** The `suppressReason` values a repository's own committed softening sets (runner.js TestResult.addCheck). */
const COMMITTED_SUPPRESS_REASONS = Object.freeze({ gatetestignore: 'ignore', baseline: 'baseline', 'foreign-marker': 'marker' });
/** Longest message a suppressed record carries. */
const SUPPRESSED_MESSAGE_MAX = 300;

/**
 * The findings the repository's own committed softening removed from the ranked
 * view (GT-F.93): what `.gatetestignore`, `ignore` in `.gatetest.json` and a
 * baseline suppressed. The runner already marked each check
 * (`suppressed` + `suppressReason`) and counts them ("N findings suppressed by
 * ignore"); this reads those marks and builds the records with the SAME
 * builder as `normalizeFindings` (one shape, one rank), never a second pass over
 * the sources. A public comment re-lists them: the repository's softening is not
 * evidence to a reader who did not write it.
 *
 * Each record carries the finding's own fields and the `reason` it was hidden
 * ('ignore' | 'baseline'). It does NOT carry `evidence` (a code quote),
 * `suggestion`, `ignoreLine`, `standing`, `standingEffect` or crawl `pages`, and its message is clipped: the
 * list is capped and holds nothing a finding does not already show.
 *
 * @param {Array<{module:string, checks?:Array}>} results  summary results (JSON shape)
 * @param {{ threshold?: number, modelVerdictsBlock?: boolean, cap?: number }} [opts]
 * @returns {{ entries: Array<object>, total: number, truncated: boolean }}
 */
function suppressedFindings(results, opts = {}) {
  const cap = Number.isInteger(opts.cap) && opts.cap >= 0 ? opts.cap : 200;
  const reasonOf = new Map();
  const shadow = [];
  for (const r of results || []) {
    const mod = r.module || r.name || 'unknown';
    const checks = [];
    for (const c of r.checks || []) {
      const reason = c && !c.passed && c.suppressed ? COMMITTED_SUPPRESS_REASONS[c.suppressReason] : undefined;
      if (!reason) continue;
      if (!reasonOf.has(`${mod}:${c.name}`)) reasonOf.set(`${mod}:${c.name}`, reason);
      checks.push({ ...c, suppressed: false, overriddenBy: undefined });
    }
    if (checks.length > 0) shadow.push({ module: mod, checks });
  }
  const all = shadow.length > 0 ? normalizeFindings(shadow, opts) : [];
  const entries = all.slice(0, cap).map((f) => {
    const { evidence, suggestion, ignoreLine, pages, standing, standingEffect, ...rest } = f; // eslint-disable-line no-unused-vars
    return { ...rest, message: rest.message.slice(0, SUPPRESSED_MESSAGE_MAX), reason: reasonOf.get(f.id) || 'ignore' };
  });
  return { entries, total: all.length, truncated: all.length > entries.length };
}

module.exports = {
  suppressedFindings, SUPPRESSED_MESSAGE_MAX,
  normalizeFindings, summarizeFindings, annotateDuplicates, propagateOverrides,
  defectKey, classify, ruleKeyOf, CLASS_PATTERNS,
};
