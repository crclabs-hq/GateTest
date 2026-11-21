'use strict';
/**
 * HOSTED_PRIORITY — the one definition of the order the HOSTED engine runs
 * its modules in (Doctrine 4).
 *
 * A hosted scan has a wall-clock budget (240 s). When it cuts, the modules
 * left unrun are a suffix of the list, so the list's tail should be the modules
 * least able to judge a change. Tier 1 finds real defects in code a change
 * touches; tier 3 is whole-repository inventory and presence checking, which a
 * change rarely moves. The CLI keeps the suite's own order: only the hosted
 * runner calls `orderForHosted`. Suite membership never changes; the sort is
 * stable, so within a tier the suite order stands.
 *
 * Every module in every suite must have a tier (tests/hosted-priority.test.js):
 * a new module that is not tiered fails the test, never ships unordered.
 */

const TIER_DEFECT = 1;
const TIER_HYGIENE = 2;
const TIER_INVENTORY = 3;

const tiers = (tier, names) => names.split(/\s+/).filter(Boolean).map((n) => [n, tier]);

const HOSTED_PRIORITY = Object.freeze(Object.fromEntries([
  ...tiers(TIER_DEFECT, `syntax secrets security crossFileTaint ssrf authBypass errorSwallow
    redos raceCondition resourceLeak undefinedRef logPii tlsSecurity cookieSecurity homoglyph
    moneyFloat datetimeBug asyncIteration nPlusOne promptSafety fakeFixDetector forensicStub
    noSlop codeQuality bashSafety ciSecurity dockerfile dependencies cveFeed secretRotation
    aiHallucination retryHygiene shell sqlMigrations lint unitTests integrationTests e2e mutation chaos`),
  ...tiers(TIER_INVENTORY, `systemd monorepoConstraints serviceConsistency zodSchemaPresence
    webhookPayload trpcContract envIntegrity rollbackHonesty nativeBundlerGuard deployContract
    deployReadiness deployScriptValidator ciParamValidator cacheHeaders bundleSize estate sbom
    envVars openapiDrift documentation spineHealth prSize prQuality duplicateCode
    architectureDrift intentVerification regressionPredictor aiGuardrails claudeCompliance`),
  ...tiers(TIER_HYGIENE, `memory typescriptStrictness deadCode hardcodedUrl flakyTests cronExpression
    importCycle featureFlag terraform kubernetes webHeaders compatibility dataIntegrity seo links
    accessibility performance visual python go rust java ruby php csharp kotlin swift aiReview agentic
    liveCrawler explorer wpExposedFiles wpVersionLeak wpXmlrpcExposed wpPluginCveCheck
    wpMalwarePatterns wpUserEnumerate wpAdminProtection wpPhpVersionEol wpThemeAbandonment
    wpBackupValidation runtimeErrors visualRegression interactiveElements apiHealth performanceBudget
    mobileRendering formTesting consoleErrors designSystemCompliance crossBrowser`),
]));

/** Tier of a module; an unlisted name sorts with the hygiene middle, never first. */
function tierOf(name) {
  return HOSTED_PRIORITY[name] || TIER_HYGIENE;
}

/** Stable reorder of a suite's module list for the hosted run; same members. */
function orderForHosted(modules) {
  return modules
    .map((name, i) => ({ name, i, tier: tierOf(name) }))
    .sort((a, b) => a.tier - b.tier || a.i - b.i)
    .map((e) => e.name);
}

module.exports = { HOSTED_PRIORITY, TIER_DEFECT, TIER_HYGIENE, TIER_INVENTORY, tierOf, orderForHosted };
