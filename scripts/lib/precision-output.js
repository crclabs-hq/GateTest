'use strict';
/**
 * Verdict-gate resolution (GT-S.14) and public precision payload assembly with
 * honesty audit (GT-F.323) for scripts/real-world-precision.js.
 */

const fs = require('fs');
const path = require('path');
const verdictsLib = require('../corpus-verdicts');
const {
  buildPublicPrecisionPageData,
  auditPublicPrecisionHonesty,
} = require('../../src/core/public-precision-page-data');

/** Build the CLI flag array expected by resolveRequireVerdictsMode from parsed opts. */
function verdictCliArgs(opts = {}) {
  const args = [];
  if (opts.requireVerdicts) args.push('--require-verdicts');
  if (opts.noRequireVerdicts) args.push('--no-require-verdicts');
  return args;
}

/**
 * Resolve GT-S.14 corpus verdict coverage and effective `--require-verdicts` mode.
 * When `verdictsDoc` is omitted and `corpusDir` is given, loads from disk via
 * `loadAndEvaluateCorpusVerdicts` so missing/corrupt files surface as NOT CHECKED.
 */
function resolvePrecisionVerdictMode(manifest, verdictsDoc, opts = {}, corpusDir = null) {
  const cliArgs = verdictCliArgs(opts);
  if (!verdictsDoc && corpusDir) {
    const coverage = verdictsLib.loadCorpusVerdictCoverage(corpusDir);
    const mode = verdictsLib.resolveRequireVerdictsMode(cliArgs, coverage);
    return { coverage, mode };
  }
  return verdictsLib.evaluateCoverageForGate(manifest, verdictsDoc, cliArgs);
}

/**
 * Resolve GT-S.14 verdict gate with `--require-verdicts` ON by default (20/20
 * corpus repos judged). Opt out explicitly with `--no-require-verdicts`, which
 * reports unjudged repos as honest NOT CHECKED rather than a silent pass.
 */
function resolveDefaultPrecisionVerdictGate(manifest, verdictsDoc, opts = {}, corpusDir = null) {
  const effectiveOpts = opts && typeof opts === 'object' ? opts : {};
  const cliArgs = verdictCliArgs(effectiveOpts);
  const coverage = (!verdictsDoc && corpusDir)
    ? verdictsLib.loadCorpusVerdictCoverage(corpusDir)
    : verdictsLib.evaluateCorpusVerdictCoverage(manifest, verdictsDoc);
  const baseMode = verdictsLib.resolveRequireVerdictsMode(cliArgs, coverage);
  if (baseMode.source === 'conflict' || effectiveOpts.noRequireVerdicts) {
    return { coverage, mode: baseMode, failures: baseMode.status === 'BLOCKED' ? [baseMode.reason] : [] };
  }
  const enforcedSource = effectiveOpts.requireVerdicts ? 'cli-flag' : 'default-on';
  if (coverage.status === 'NOT CHECKED') {
    return {
      coverage,
      mode: { ...baseMode, enabled: true, source: enforcedSource, status: 'NOT CHECKED' },
      failures: [`corpus verdict coverage NOT CHECKED (--require-verdicts is ON by default): ${coverage.reason}`],
    };
  }
  if (coverage.status === 'PASSED') {
    const mode = baseMode.enabled
      ? baseMode
      : {
        ...baseMode,
        enabled: true,
        source: enforcedSource,
        status: 'PASSED',
        reason: 'all corpus repos have verified verdicts under --require-verdicts (default ON)',
      };
    return { coverage, mode, failures: [] };
  }
  const mode = baseMode.enabled
    ? baseMode
    : {
      ...baseMode,
      enabled: true,
      source: enforcedSource,
      status: 'BLOCKED',
      reason: `enforced --require-verdicts (default ON) refuses silent bypass: ${coverage.missingRepos.length} unjudged repo(s), ${coverage.invalidVerdicts.length} invalid verdict(s)`,
    };
  const missingList = coverage.missingRepos.length ? ` — missing: ${coverage.missingRepos.join(', ')}` : '';
  const invalidNote = coverage.invalidVerdicts.length ? `; ${coverage.invalidVerdicts.length} invalid verdict(s)` : '';
  const extraNote = coverage.extraVerdictRepos && coverage.extraVerdictRepos.length ? `; ${coverage.extraVerdictRepos.length} unknown repo(s)` : '';
  const failures = [`corpus verdict coverage ${coverage.judgedCount}/${coverage.totalCount} (${coverage.status}; --require-verdicts ON by default)${missingList}${invalidNote}${extraNote}`];
  return { coverage, mode, failures };
}

/** Format the final PASS banner suffix for scripts/real-world-precision.js without hiding NOT CHECKED verdict status. */
function formatPrecisionBannerSuffix({ shard = null, affectedPlan = null, verdictGate = null } = {}) {
  const base = shard
    ? `, shard ${shard.index}/${shard.of}`
    : (affectedPlan && affectedPlan.skipped && affectedPlan.skipped.length
      ? `; ${affectedPlan.skipped.length} unaffected repo(s) NOT CHECKED`
      : '');
  const verdictSuffix = verdictGate && verdictGate.mode && verdictGate.mode.status === 'NOT CHECKED'
    ? '; verdict coverage NOT CHECKED'
    : '';
  return `${base}${verdictSuffix}`;
}

/** Load website/app/data/rule-standing.json; returns null when missing/unreadable (NOT CHECKED). */
function loadRuleStandingLedger(rootDir) {
  const ledgerPath = path.join(rootDir, 'website', 'app', 'data', 'rule-standing.json');
  try {
    return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  } catch (err) {
    return { _loadError: err && err.message ? err.message : String(err) };
  }
}

/**
 * Assemble the public precision.json payload and audit its rule-standing honesty
 * via src/core/public-precision-page-data.js (GT-F.323). Never hides unjudged or
 * noisy rules, and refuses dishonest claims (honestyAudit.status === 'BLOCKED').
 */
function buildPrecisionOutput({
  measured,
  allFindings,
  manifest,
  engineVersion,
  engineCommit,
  standingLedger,
  testsDir,
  generatedAt = new Date().toISOString(),
  aggregateRulesByCorpus,
  controlPairCounts,
  calibrate,
  blockThreshold,
}) {
  const allReadable = allFindings.every((r) => Array.isArray(r.findings));
  const validLedger = standingLedger && !standingLedger._loadError ? standingLedger : null;
  const standing = buildPublicPrecisionPageData(validLedger, { generatedAt });
  const honestyAudit = auditPublicPrecisionHonesty(standing);
  const out = {
    generatedAt,
    source: 'scripts/real-world-precision.js',
    note: 'Measured on every run against pinned commits of repositories we do not control. Ceilings only ratchet down. Do not hand-edit — run the script.',
    engineVersion,
    engineCommit,
    repos: measured,
    rules: aggregateRulesByCorpus(allFindings, manifest, controlPairCounts(testsDir)),
    rulesNote: 'Per-rule findings across the corpus, with the count on repositories held to a zero ceiling (our cleanest controls) and how many tests under tests/ are tagged as that rule\'s control pair. Same run as the table above; regenerated by the nightly dogfood scan, not on every merge.',
    calibration: allReadable ? calibrate({ repos: allFindings, threshold: blockThreshold }) : null,
    calibrationNote: allReadable
      ? `Every error-severity finding of this run, by confidence, against the shipped block threshold ${blockThreshold}. Written by the same run as the table above.`
      : 'Not measured: a JSON report could not be read on this run.',
    standing,
    honestyAudit,
  };
  return { out, standing, honestyAudit };
}

/** Assemble one shard's evidence JSON for scripts/ops/precision-verdict.js. */
function buildShardPayload({ engineVersion, engineCommit, shard, repos, measured, failures }) {
  return {
    generatedAt: new Date().toISOString(),
    source: 'scripts/real-world-precision.js',
    note: 'One shard of the real-world corpus, written for scripts/ops/precision-verdict.js. A repo absent from `repos` was NOT measured by this shard; `failures` says why. Not the public precision table.',
    engineVersion,
    engineCommit,
    shard: { index: shard.index, of: shard.of },
    expected: repos.map((r) => r.name),
    repos: measured,
    failures,
    complete: measured.length + failures.filter((f) => /could not be measured/.test(f)).length === repos.length,
  };
}

module.exports = {
  verdictCliArgs,
  resolvePrecisionVerdictMode,
  resolveDefaultPrecisionVerdictGate,
  formatPrecisionBannerSuffix,
  loadRuleStandingLedger,
  buildPrecisionOutput,
  buildShardPayload,
};
