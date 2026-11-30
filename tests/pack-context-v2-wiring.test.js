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

const WAVE38_46C_ENGINES = Object.freeze([
  {
    name: 'sbom-vex-diff',
    exports: ['diffCycloneDxBundles', 'diffCycloneDxFiles', 'signSbomVexDiff', 'verifySbomVexDiffEnvelope'],
  },
  {
    name: 'sarif-policy-gate',
    exports: ['computeSarifFingerprint', 'signWaiverBundle', 'verifyWaiverBundleDsse', 'evaluateSarifPolicyGate', 'evaluateSarifFiles', 'verifySarifGateDsse'],
  },
  {
    name: 'iac-policy-suite',
    exports: ['auditIacDirectory', 'verifyIacPolicyDsse', 'signIacPolicyReport', 'formatMarkdownReport'],
  },
  {
    name: 'supply-chain-lock-audit',
    exports: ['auditSupplyChainDir', 'verifySupplyChainDsse'],
  },
  {
    name: 'env-secrets-hygiene',
    exports: ['auditEnvSecretsHygiene', 'signEnvHygieneDsse', 'verifyEnvHygieneDsse', 'readRegularFileNoFollow', 'writeJsonAtomicNoFollow'],
  },
  {
    name: 'openapi-security-auditor',
    exports: ['auditOpenApiSpec', 'auditOpenApiFile', 'verifyOpenApiAuditDsse', 'readFileNoFollow', 'writeFileAtomicNoFollow'],
  },
  {
    name: 'evidence-chain-verifier',
    exports: ['readRegularFileAtomic', 'loadKeyring', 'verifyDsseEnvelope', 'verifyEvidenceDirectory', 'verifyEvidenceChain', 'signVerificationReport'],
  },
  {
    name: 'ci-workflow-posture',
    exports: ['discoverWorkflowFiles', 'auditWorkflowContent', 'auditCiWorkflows', 'toSarif', 'renderMarkdown', 'signCiPostureReport', 'verifyCiPostureEnvelope'],
  },
  {
    name: 'pki-cert-auditor',
    exports: ['auditPki', 'toSarif', 'renderMarkdown', 'signPkiAuditReport', 'verifyPkiAuditEnvelope', 'exitCodeForVerdict'],
  },
  {
    name: 'security-baseline-ratchet',
    exports: ['fingerprintSarifResult', 'createSignedBaseline', 'signBaselineSnapshot', 'evaluateRatchet', 'renderMarkdown'],
  },
  {
    name: 'audit-evidence-redactor',
    exports: ['pseudonym', 'redactText', 'redactJsonValue', 'redactFile', 'redactDirectory', 'signRedactionCertificate', 'verifyRedactionCertificate'],
  },
  {
    name: 'model-artifact-verifier',
    exports: ['verifyModelArtifacts', 'toSarif', 'renderMarkdown', 'signModelVerificationReport', 'verifyModelVerificationEnvelope'],
  },
  {
    name: 'db-governance-auditor',
    exports: ['auditDbGovernance', 'toSarif', 'renderMarkdown', 'signDbGovernanceReport', 'verifyDbGovernanceEnvelope'],
  },
]);

describe('Wave N4 — pack-context v2 sovereign engine registry expansion (37 -> 50)', () => {
  it('registers all 13 Wave 38-46C engines in frozen OPTIONAL_CORE_MODULES', () => {
    assert.equal(Object.isFrozen(OPTIONAL_CORE_MODULES), true);
    assert.equal(OPTIONAL_CORE_MODULES.size, 50);
    for (const engine of WAVE38_46C_ENGINES) {
      assert.equal(
        OPTIONAL_CORE_MODULES.has(engine.name),
        true,
        `OPTIONAL_CORE_MODULES missing ${engine.name}`,
      );
    }
  });

  it('positive control: createCoreContext().loadOptionalCore loads every Wave 38-46C engine and exported functions', () => {
    const ctx = createCoreContext();
    assert.equal(Object.isFrozen(ctx), true);
    for (const engine of WAVE38_46C_ENGINES) {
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

  it('behavioral control: engines loaded via pack-context execute offline checks cleanly', () => {
    const ctx = createCoreContext();

    const sbomDiff = ctx.loadOptionalCore('sbom-vex-diff');
    const diffRes = sbomDiff.diffCycloneDxBundles(
      { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'alpha', version: '1.0.0' }] },
      { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'alpha', version: '1.0.0' }] },
    );
    assert.equal(diffRes.verdict, 'PASSED');

    const openApi = ctx.loadOptionalCore('openapi-security-auditor');
    const apiRes = openApi.auditOpenApiSpec({
      openapi: '3.1.0',
      info: { title: 'Demo', version: '1.0.0' },
      servers: [{ url: 'https://api.example.test' }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
      security: [{ bearerAuth: [] }],
      paths: { '/health': { get: { responses: { 200: { description: 'ok' } } } } },
    });
    assert.equal(apiRes.verdict, 'PASSED');

    const redactor = ctx.loadOptionalCore('audit-evidence-redactor');
    const redacted = redactor.redactText('contact alice@example.test for details', { salt: 'wave-n4-test' });
    assert.equal(typeof redacted.text, 'string');
    assert.equal(redacted.text.includes('alice@example.test'), false);
  });

  it('negative/security control: rejects unknown, traversal, extension, prototype, and non-string names fail-closed', () => {
    const ctx = createCoreContext();
    const disallowed = [
      '../pack-context',
      '../../package.json',
      './sbom-vex-diff',
      'sbom-vex-diff.js',
      'db-governance-auditor.js',
      'sovereign-extended-cli',
      'sovereign-compliance-cli',
      'nonexistent-sovereign-engine',
      '__proto__',
      'constructor',
      'toString',
      '',
      null,
      undefined,
      42,
      {},
    ];
    for (const candidate of disallowed) {
      assert.equal(ctx.loadOptionalCore(candidate), null, `ctx.loadOptionalCore must refuse ${String(candidate)}`);
      assert.equal(loadOptionalCore(candidate), null, `loadOptionalCore must refuse ${String(candidate)}`);
    }
  });

  it('core isolation control: preserves zero src/ -> packs/ imports and valid pack contracts', () => {
    const isolation = checkCoreIsolation(REPO_ROOT);
    assert.equal(isolation.ok, true, isolation.violations.join('\n'));
    assert.deepEqual(isolation.violations, []);

    const packAudit = validateAllPacks(REPO_ROOT);
    assert.equal(packAudit.ok, true, packAudit.violations.join('\n'));
    assert.deepEqual(packAudit.violations, []);
  });
});
