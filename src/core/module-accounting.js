'use strict';

/**
 * Complete Module Accounting & Estate Precision Verifier.
 *
 * Classifies 100% of `src/modules/*.js` (registered built-in modules + internal
 * helpers) with zero unclassified regex security scanners, and evaluates real
 * human-judged estate verdicts before vs after strict Sovereign standing enforcement.
 */

const fs = require('fs');
const path = require('path');
const { BUILT_IN_MODULES } = require('./registry');
const { LEGACY_REGEX_SECURITY_MODULES, classifySecurityModule } = require('./parser-architecture-ratchet');
const { standingFor, standingDecision } = require('./rule-standing');

const AST_IMPORT_RE = /require\s*\(\s*['"]([^'"]*(?:acorn|typescript|parse-index|cfg-taint|regex-ast|ast-[a-z-]+|tree-sitter|babel|espree)[^'"]*)['"]\s*\)/g;

const CATEGORIES = Object.freeze({
  AST_CFG_SECURITY_PROVER: 'ast-cfg-security-prover',
  LEGACY_RATCHET_TRACKED: 'legacy-ratchet-tracked',
  DETERMINISTIC_STRUCTURAL: 'deterministic-structural',
  HELPER_MODULE: 'helper-module',
  UNCLASSIFIED_REGEX_SECURITY: 'unclassified-regex-security',
});

const round4 = (n) => Math.round(n * 10000) / 10000;

function extractAstImports(content) {
  const seen = new Set();
  for (const m of String(content || '').matchAll(AST_IMPORT_RE)) seen.add(m[1]);
  return [...seen].sort();
}

function classifyModuleFile(fileName, content, ctx) {
  const registeredName = ctx.registeredByFile.get(fileName) || null;
  const parserImports = extractAstImports(content);
  if (!registeredName) {
    return { file: fileName, registeredName: null, category: CATEGORIES.HELPER_MODULE, parserImports };
  }
  if (parserImports.length > 0) {
    return { file: fileName, registeredName, category: CATEGORIES.AST_CFG_SECURITY_PROVER, parserImports };
  }
  if (classifySecurityModule(fileName, content) === 'regex-scanner') {
    const allow = ctx.legacyAllowlist || new Set(LEGACY_REGEX_SECURITY_MODULES);
    const category = allow.has(fileName)
      ? CATEGORIES.LEGACY_RATCHET_TRACKED
      : CATEGORIES.UNCLASSIFIED_REGEX_SECURITY;
    return { file: fileName, registeredName, category, parserImports };
  }
  return { file: fileName, registeredName, category: CATEGORIES.DETERMINISTIC_STRUCTURAL, parserImports };
}

function auditAllModules(repoRoot, options = {}) {
  const modulesDir = path.join(repoRoot, 'src', 'modules');
  const buckets = {
    astCfgSecurityProvers: [],
    legacyRatchetTracked: [],
    deterministicStructural: [],
    helperModules: [],
    unclassifiedRegexSecurity: [],
  };
  if (!fs.existsSync(modulesDir)) {
    return {
      status: 'not-checked',
      reason: `src/modules directory not found under ${repoRoot}`,
      totalFiles: 0,
      registeredCount: 0,
      helperCount: 0,
      counts: {
        astCfgSecurityProver: 0,
        legacyRatchetTracked: 0,
        deterministicStructural: 0,
        helperModule: 0,
        unclassifiedRegexSecurity: 0,
      },
      ...buckets,
      modules: [],
    };
  }

  const registeredByFile = new Map(
    Object.entries(BUILT_IN_MODULES).map(([name, relPath]) => [path.basename(relPath), name])
  );
  const legacyAllowlist = new Set(options.legacyAllowlist || LEGACY_REGEX_SECURITY_MODULES);
  const files = fs.readdirSync(modulesDir).filter((f) => f.endsWith('.js')).sort();
  const modules = [];

  for (const fileName of files) {
    const content = fs.readFileSync(path.join(modulesDir, fileName), 'utf8');
    const entry = classifyModuleFile(fileName, content, { registeredByFile, legacyAllowlist });
    modules.push(entry);
    if (entry.category === CATEGORIES.AST_CFG_SECURITY_PROVER) buckets.astCfgSecurityProvers.push(fileName);
    else if (entry.category === CATEGORIES.LEGACY_RATCHET_TRACKED) buckets.legacyRatchetTracked.push(fileName);
    else if (entry.category === CATEGORIES.DETERMINISTIC_STRUCTURAL) buckets.deterministicStructural.push(fileName);
    else if (entry.category === CATEGORIES.HELPER_MODULE) buckets.helperModules.push(fileName);
    else buckets.unclassifiedRegexSecurity.push(fileName);
  }

  return {
    status: 'checked',
    totalFiles: files.length,
    registeredCount: files.length - buckets.helperModules.length,
    helperCount: buckets.helperModules.length,
    counts: {
      astCfgSecurityProver: buckets.astCfgSecurityProvers.length,
      legacyRatchetTracked: buckets.legacyRatchetTracked.length,
      deterministicStructural: buckets.deterministicStructural.length,
      helperModule: buckets.helperModules.length,
      unclassifiedRegexSecurity: buckets.unclassifiedRegexSecurity.length,
    },
    ...buckets,
    modules,
  };
}

function tallyVerdicts(verdicts, ledger, decisionOpts) {
  let blocking = 0;
  let downgraded = 0;
  let downgradedToWarning = 0;
  let downgradedToNotChecked = 0;
  let blockingUnderGrace = 0;
  const breakdown = { real: 0, acceptable: 0, falsePositive: 0, unsure: 0 };

  for (const v of verdicts) {
    const stamp = standingFor(v.rule, v.module, { ledger });
    const decision = standingDecision(stamp, decisionOpts);
    if (decision.effect === 'unchanged' || decision.effect === 'block') {
      blocking += 1;
      if (decision.grace) blockingUnderGrace += 1;
      if (v.verdict === 'real') breakdown.real += 1;
      else if (v.verdict === 'acceptable') breakdown.acceptable += 1;
      else if (v.verdict === 'unsure') breakdown.unsure += 1;
      else breakdown.falsePositive += 1;
    } else {
      downgraded += 1;
      if (decision.effect === 'warn') downgradedToWarning += 1;
      else downgradedToNotChecked += 1;
    }
  }

  const nonActionableBlocking = breakdown.acceptable + breakdown.falsePositive + breakdown.unsure;
  const fpBlocking = breakdown.falsePositive + breakdown.unsure;
  return {
    totalJudged: verdicts.length,
    blocking,
    downgraded,
    downgradedToWarning,
    downgradedToNotChecked,
    blockingUnderGrace,
    blockingBreakdown: breakdown,
    nonActionableBlocking,
    nonActionableRate: blocking > 0 ? round4(nonActionableBlocking / blocking) : 0,
    falsePositiveRate: blocking > 0 ? round4(fpBlocking / blocking) : 0,
  };
}

function evaluateEstatePrecision(estateVerdictsPath, ledgerPath, options = {}) {
  let estate;
  let ledger;
  try {
    estate = JSON.parse(fs.readFileSync(estateVerdictsPath, 'utf8'));
    ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  } catch (err) {
    return { status: 'not-checked', reason: `unable to read precision corpus or ledger: ${err.code || err.message}` };
  }

  const verdicts = Array.isArray(estate && estate.verdicts) ? estate.verdicts : [];
  if (verdicts.length === 0 || !Array.isArray(ledger && ledger.rules)) {
    return { status: 'not-checked', reason: 'estate verdicts or rule-standing ledger contained no rules/verdicts' };
  }

  const now = options.now || new Date('2026-11-26T00:00:00Z');
  const baselineBefore = tallyVerdicts(verdicts, ledger, { enforce: false, now });
  const stage1Grace = tallyVerdicts(verdicts, ledger, { enforce: true, now, noGrace: false });
  const sovereignAfter = tallyVerdicts(verdicts, ledger, { enforce: true, now, noGrace: true });

  return {
    status: 'checked',
    corpusId: estate.id || path.basename(estateVerdictsPath),
    ledgerCounts: ledger.counts || null,
    estateABaselineBefore: baselineBefore,
    estateAStage1Grace: stage1Grace,
    estateASovereignAfter: sovereignAfter,
    nonActionableRateBefore: baselineBefore.nonActionableRate,
    nonActionableRateAfter: sovereignAfter.nonActionableRate,
    falsePositiveRateBefore: baselineBefore.falsePositiveRate,
    falsePositiveRateAfter: sovereignAfter.falsePositiveRate,
    meetsSovereignCeiling: sovereignAfter.nonActionableRate < 0.05 && sovereignAfter.falsePositiveRate < 0.05,
  };
}

module.exports = {
  CATEGORIES,
  classifyModuleFile,
  auditAllModules,
  evaluateEstatePrecision,
};
