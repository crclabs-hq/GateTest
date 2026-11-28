'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  OPTIONAL_CORE_MODULES,
  createCoreContext,
  loadOptionalCore,
} = require('../src/core/pack-context');
const {
  checkCoreIsolation,
  validateAllPacks,
} = require('../packs/_sdk/pack-contract');

const WAVE25_ENGINES = Object.freeze([
  {
    name: 'web-posture-auditor',
    exports: [
      'auditSecurityHeaders',
      'auditCookies',
      'auditCorsPolicy',
      'auditTlsPosture',
      'auditExposedArtifacts',
      'evaluateWebPosture',
      'renderWebPostureMarkdown',
      'collectPassiveSnapshot',
    ],
  },
  {
    name: 'staging-integrity-verifier',
    exports: [
      'buildIntegrityBaseline',
      'verifyIntegrityBaseline',
      'auditWpConfigHardening',
      'assertLoopbackBaseUrl',
      'verifyStagingAuthGuards',
      'signStagingVerification',
      'verifyStagingVerification',
    ],
  },
  {
    name: 'compliance-engagement',
    exports: [
      'createEngagementScope',
      'signEngagementScope',
      'verifyEngagementScope',
      'isTargetAuthorized',
      'buildComplianceReadinessDossier',
      'renderComplianceReadinessMarkdown',
    ],
  },
  {
    name: 'compliance-correlator',
    exports: [
      'normalizeArtifactPath',
      'computeFindingFingerprint',
      'ingestSarifFindings',
      'ingestManualFindings',
      'correlateComplianceFindings',
      'signCorrelatedDossier',
      'verifyCorrelatedDossier',
      'renderCorrelatedMarkdown',
    ],
  },
]);

describe('Wave 27A — pack-context exposure for Wave 25 compliance engines', () => {
  it('registers all 4 Wave 25 compliance engines in OPTIONAL_CORE_MODULES (29 total)', () => {
    assert.equal(Object.isFrozen(OPTIONAL_CORE_MODULES), true);
    assert.equal(OPTIONAL_CORE_MODULES.size, 29 + 8);
    for (const engine of WAVE25_ENGINES) {
      assert.equal(
        OPTIONAL_CORE_MODULES.has(engine.name),
        true,
        `OPTIONAL_CORE_MODULES missing ${engine.name}`,
      );
    }
  });

  it('positive control: createCoreContext().loadOptionalCore loads all 4 Wave 25 modules and primary exports', () => {
    const ctx = createCoreContext();
    assert.equal(Object.isFrozen(ctx), true);
    for (const engine of WAVE25_ENGINES) {
      const mod = ctx.loadOptionalCore(engine.name);
      assert.ok(mod !== null && typeof mod === 'object', `expected module object for ${engine.name}`);
      for (const fnName of engine.exports) {
        assert.equal(
          typeof mod[fnName],
          'function',
          `${engine.name} missing exported function ${fnName}`,
        );
      }
    }
  });

  it('negative/security control: refuses non-allowlisted and path-traversal module names fail-closed', () => {
    const ctx = createCoreContext();
    const disallowed = [
      '../package.json',
      '../../package.json',
      '../core/pack-context',
      './web-posture-auditor',
      'web-posture-auditor.js',
      'sovereign-compliance-cli',
      'unregistered-compliance-module',
      '',
      null,
      undefined,
      123,
      {},
    ];
    for (const candidate of disallowed) {
      assert.equal(ctx.loadOptionalCore(candidate), null, `ctx.loadOptionalCore must refuse ${String(candidate)}`);
      assert.equal(loadOptionalCore(candidate), null, `loadOptionalCore must refuse ${String(candidate)}`);
    }
  });

  it('core isolation control: zero src/ -> packs/ imports via checkCoreIsolation and validateAllPacks', () => {
    const isolation = checkCoreIsolation(REPO_ROOT);
    assert.equal(isolation.ok, true, isolation.violations.join('\n'));
    assert.deepEqual(isolation.violations, []);

    const packAudit = validateAllPacks(REPO_ROOT);
    assert.equal(packAudit.ok, true, packAudit.violations.join('\n'));
    assert.deepEqual(packAudit.violations, []);
  });
});
