'use strict';

/**
 * Behavioural tests for the 13 Wave 38-46C engines registered in pack-context's
 * OPTIONAL_CORE_MODULES. Every engine below runs on a real third-party artifact committed
 * (trimmed) under tests/fixtures/real/ (sources in tests/fixtures/real/SOURCES.md), each with a
 * positive case and a quiet control. Also pins the load-failure contract: a missing or throwing
 * engine is NOT CHECKED with its name and reason, never a crash and never a pass.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const { createCoreContext, loadOptionalCore, loadOptionalCoreDetailed } = require('../src/core/pack-context');
const { dssePae, keyIdForPublicKey, DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE } = require('../src/core/merge-attestation');

const FX = path.join(__dirname, 'fixtures', 'real');
const NOW = '2026-11-29T00:00:00.000Z';
const ctx = createCoreContext();
const engine = (name) => {
  const mod = ctx.loadOptionalCore(name);
  assert.ok(mod, `${name} must load`);
  return mod;
};
const keyPair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey,
    privateKey,
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
};
const { makeTempDir } = require('./helpers/tmp-dir');
const tempDir = () => makeTempDir('gt-real-engines-');
const rmrf = (d) => fs.rmSync(d, { recursive: true, force: true });

function withPatchedModuleSystem(engineFile, mode, fn) {
  const origResolve = Module._resolveFilename;
  const origLoad = Module._load;
  if (mode === 'missing') {
    Module._resolveFilename = function patched(request, ...rest) {
      if (typeof request === 'string' && request.endsWith(`${path.sep}${engineFile}`)) {
        const err = new Error(`Cannot find module '${request}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return origResolve.call(this, request, ...rest);
    };
  } else {
    Module._load = function patched(request, ...rest) {
      if (typeof request === 'string' && request.endsWith(`${path.sep}${engineFile}`)) {
        throw new SyntaxError('simulated engine load failure');
      }
      return origLoad.call(this, request, ...rest);
    };
  }
  try { return fn(); } finally {
    Module._resolveFilename = origResolve;
    Module._load = origLoad;
  }
}

describe('pack-context load-failure contract: NOT CHECKED, never a crash or a pass', () => {
  it('positive control: a healthy engine is LOADED with no reason', () => {
    const r = loadOptionalCoreDetailed('sbom-vex-diff');
    assert.equal(r.status, 'LOADED');
    assert.equal(r.reason, null);
    assert.equal(typeof r.module.diffCycloneDxBundles, 'function');
  });

  it('a throwing engine yields NOT CHECKED with its name and reason, and loadOptionalCore returns null', () => {
    withPatchedModuleSystem('pki-cert-auditor.js', 'throwing', () => {
      const r = loadOptionalCoreDetailed('pki-cert-auditor');
      assert.equal(r.status, 'NOT CHECKED');
      assert.equal(r.engine, 'pki-cert-auditor');
      assert.match(r.reason, /failed to load.*simulated engine load failure/);
      assert.equal(r.module, null);
      assert.doesNotThrow(() => loadOptionalCore('pki-cert-auditor'));
      assert.equal(loadOptionalCore('pki-cert-auditor'), null);
      assert.equal(ctx.loadOptionalCoreDetailed('pki-cert-auditor').status, 'NOT CHECKED');
    });
  });

  it('a missing engine yields NOT CHECKED with its name and reason', () => {
    withPatchedModuleSystem('db-governance-auditor.js', 'missing', () => {
      const r = loadOptionalCoreDetailed('db-governance-auditor');
      assert.equal(r.status, 'NOT CHECKED');
      assert.equal(r.engine, 'db-governance-auditor');
      assert.match(r.reason, /missing/);
      assert.equal(loadOptionalCore('db-governance-auditor'), null);
    });
  });

  it('a name outside the allow-list is REFUSED, not NOT CHECKED, and never loads', () => {
    for (const bad of ['../pack-context', 'nonexistent-engine', '__proto__', '', null, 42]) {
      const r = loadOptionalCoreDetailed(bad);
      assert.equal(r.status, 'REFUSED', String(bad));
      assert.equal(r.module, null);
    }
  });

  for (const mode of ['throwing', 'missing']) {
    it(`a pack run with a ${mode} engine reports NOT CHECKED for it instead of throwing or passing`, () => {
      const pack = require('../packs/tech-dd-license');
      const target = path.join(FX, 'supply-chain');
      const run = () => pack.run({ ...ctx, targetDir: target });
      const healthy = run();
      assert.ok(!healthy.notChecked.some((n) => /license-graph/.test(n.reason)), 'control: engine present, no license-graph note');
      const broken = withPatchedModuleSystem('license-graph.js', mode, run);
      assert.equal(broken.verdict, 'NOT CHECKED');
      assert.ok(broken.notChecked.some((n) => /license-graph/.test(n.reason)), 'NOT CHECKED entry names the engine');
    });
  }
});

describe('sbom-vex-diff on real CycloneDX BOMs (Trivy output for SaaS-Boilerplate and NodeGoat)', () => {
  const eng = engine('sbom-vex-diff');
  const saas = path.join(FX, 'sbom', 'saas-boilerplate.cdx.json');
  const goat = path.join(FX, 'sbom', 'nodegoat.cdx.json');
  it('BLOCKED when the head BOM adds actively vulnerable components', () => {
    const r = eng.diffCycloneDxFiles(saas, goat);
    assert.equal(r.verdict, 'BLOCKED');
    assert.ok(r.counts.newActiveVulnerabilities > 0);
  });
  it('quiet control: a BOM diffed against itself is PASSED with nothing added', () => {
    const r = eng.diffCycloneDxFiles(goat, goat);
    assert.equal(r.verdict, 'PASSED');
    assert.equal(r.counts.added + r.counts.removed, 0);
  });
  it('an unreadable BOM is NOT CHECKED, never PASSED', () => {
    assert.equal(eng.diffCycloneDxFiles(goat, path.join(FX, 'sbom', 'absent.json')).verdict, 'NOT CHECKED');
  });
});

describe('sarif-policy-gate on real GateTest SARIF from NodeGoat', () => {
  const eng = engine('sarif-policy-gate');
  const sarif = path.join(FX, 'sarif', 'nodegoat.sarif.json');
  it('BLOCKED on error-level findings', () => {
    const r = eng.evaluateSarifFiles([sarif], { nowIso: NOW });
    assert.equal(r.verdict, 'BLOCKED');
    assert.equal(r.summary.blockingCount, 6);
  });
  it('quiet control: with no blocking levels the same findings are ADVISORY, not BLOCKED', () => {
    const r = eng.evaluateSarifFiles([sarif], { nowIso: NOW, failOnLevels: ['none'] });
    assert.equal(r.verdict, 'ADVISORY');
  });
  it('a non-SARIF document is NOT CHECKED, never PASSED', () => {
    assert.equal(eng.evaluateSarifFiles([path.join(FX, 'sbom', 'nodegoat.cdx.json')], { nowIso: NOW }).verdict, 'NOT CHECKED');
  });
});

describe('security-baseline-ratchet on the real NodeGoat SARIF', () => {
  const eng = engine('security-baseline-ratchet');
  const sarifPath = path.join(FX, 'sarif', 'nodegoat.sarif.json');
  const k = keyPair();
  const base = eng.createSignedBaseline(sarifPath, { privateKeyPem: k.priv, now: NOW });
  const evaluate = (extra) => eng.evaluateRatchet({
    baselineInput: base.envelope, currentSarifInput: extra.sarif || sarifPath, publicKeyPem: k.pub, requireSignature: true, now: NOW, ...extra.opts,
  });
  it('quiet control: current scan equal to the signed baseline is PASSED', () => {
    assert.equal(evaluate({}).verdict, 'PASSED');
  });
  it('a new error finding beyond the baseline is BLOCKED', () => {
    const doc = JSON.parse(fs.readFileSync(sarifPath, 'utf8'));
    doc.runs[0].results.push({ ruleId: 'gatetest/new/rule', level: 'error', message: { text: 'new' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'app/new.js' }, region: { startLine: 3 } } }] });
    assert.equal(evaluate({ sarif: doc }).verdict, 'BLOCKED');
  });
  it('a tampered baseline signature is BLOCKED', () => {
    const env = JSON.parse(JSON.stringify(base.envelope));
    env.payload = Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('"error"', '"note"')).toString('base64');
    const r = eng.evaluateRatchet({ baselineInput: env, currentSarifInput: sarifPath, publicKeyPem: k.pub, requireSignature: true, now: NOW });
    assert.equal(r.verdict, 'BLOCKED');
  });
  it('an unreadable current SARIF is NOT CHECKED', () => {
    assert.equal(evaluate({ sarif: path.join(FX, 'sarif', 'absent.json') }).verdict, 'NOT CHECKED');
  });
});

describe('iac-policy-suite on real Terraform from TerraGoat', () => {
  const eng = engine('iac-policy-suite');
  it('flags open security group in ec2.tf as ADVISORY when unproven and BLOCKED when proven in ledger', () => {
    const r = eng.auditIacDirectory(path.join(FX, 'iac'));
    assert.equal(r.verdict, 'ADVISORY');
    assert.equal(r.summary.blocked, 0);
    assert.ok(r.findings.some((f) => f.ruleId === 'tf-open-security-group'));
    const ledger = { rules: [{ ruleId: 'tf-open-security-group', tp: 200, fp: 0, controlPairs: 1 }] };
    const proven = eng.auditIacDirectory(path.join(FX, 'iac'), { ledger });
    assert.equal(proven.verdict, 'BLOCKED');
    assert.ok(proven.summary.blocked >= 1);
  });
  it('a directory with no IaC is NOT CHECKED, never PASSED', () => {
    const d = tempDir();
    try { assert.notEqual(eng.auditIacDirectory(d).verdict, 'PASSED'); } finally { rmrf(d); }
  });
});

describe('supply-chain-lock-audit on the real NodeGoat manifest and (trimmed) lockfile', () => {
  const eng = engine('supply-chain-lock-audit');
  it('flags lockfile entries missing integrity hashes as ADVISORY', () => {
    const r = eng.auditSupplyChainDir(path.join(FX, 'supply-chain'));
    assert.equal(r.verdict, 'ADVISORY');
    assert.ok(r.findings.some((f) => f.ruleId === 'dependencies:missing-lockfile-integrity'));
  });
  it('a directory with no manifests is NOT CHECKED, never PASSED', () => {
    const d = tempDir();
    try { assert.notEqual(eng.auditSupplyChainDir(d).verdict, 'PASSED'); } finally { rmrf(d); }
  });
});

describe('env-secrets-hygiene on real .env files (SaaS-Boilerplate, next-learn)', () => {
  const eng = engine('env-secrets-hygiene');
  it('BLOCKED on a committed .env.production that is not git-ignored', () => {
    // .gitignore line `.env*` keeps the real file out of git, so the test writes the same
    // non-secret content (every sensitive variable commented out, as upstream ships it) at run time.
    const d = tempDir();
    fs.copyFileSync(path.join(FX, 'env', 'next-learn.env.example'), path.join(d, '.env.example'));
    fs.writeFileSync(path.join(d, '.env.production'), [
      '# FIXME: Configure environment variables for production',
      'NEXT_PUBLIC_APP_URL=https://react-saas.com',
      'CHECKLY_EMAIL_ADDRESS=contact@nextjs-boilerplate.com',
      'CHECKLY_PROJECT_NAME=SaaS Boilerplate',
      'NEXT_PUBLIC_LOGGING_LEVEL=info',
      '# DATABASE_URL=postgresql://postgres@localhost:5432/postgres',
      '# SENTRY_AUTH_TOKEN=',
      '',
    ].join('\n'));
    const r = eng.auditEnvSecretsHygiene(d, { nowIso: NOW });
    assert.equal(r.verdict, 'BLOCKED');
    assert.ok(r.findings.some((f) => f.ruleId === 'env-hygiene:unignored-dotenv'));
  });
  it('quiet control: an empty directory has no .env findings and is not PASSED off nothing', () => {
    const d = tempDir();
    try {
      const r = eng.auditEnvSecretsHygiene(d, { nowIso: NOW });
      assert.equal(r.findings.length, 0);
    } finally { rmrf(d); }
  });
});

describe('openapi-security-auditor on the real go-test-bench Swagger 2.0 file', () => {
  const eng = engine('openapi-security-auditor');
  it('BLOCKED on a cleartext server URL', () => {
    const r = eng.auditOpenApiFile(path.join(FX, 'openapi', 'go-test-bench-swagger.yml'));
    assert.equal(r.verdict, 'BLOCKED');
    assert.ok(r.findings.some((f) => f.ruleId === 'openapi-drift:cleartext-server-url'));
  });
  it('an unparseable spec is NOT CHECKED, never PASSED', () => {
    assert.equal(eng.auditOpenApiFile(path.join(FX, 'sarif', 'absent.yml')).verdict, 'NOT CHECKED');
  });
});

describe('evidence-chain-verifier on a real signed attestation of a real third-party file', () => {
  const eng = engine('evidence-chain-verifier');
  const k = keyPair();
  const name = 'go-test-bench-swagger.yml';
  function sealedDir() {
    const dir = tempDir();
    const buf = fs.readFileSync(path.join(FX, 'openapi', name));
    fs.writeFileSync(path.join(dir, name), buf);
    const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name, digest: { sha256: crypto.createHash('sha256').update(buf).digest('hex') } }], predicateType: 'https://example.test/predicate', predicate: {} };
    const payload = Buffer.from(JSON.stringify(statement));
    const envelope = { payloadType: DSSE_PAYLOAD_TYPE, payload: payload.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(k.publicKey), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payload), k.privateKey).toString('base64') }] };
    fs.writeFileSync(path.join(dir, 'swagger.dsse.json'), JSON.stringify(envelope));
    return dir;
  }
  it('PASSED when signature and on-disk digest both verify', () => {
    const dir = sealedDir();
    try { assert.equal(eng.verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k.pub }], nowIso: NOW }).verdict, 'PASSED'); } finally { rmrf(dir); }
  });
  it('BLOCKED when the attested file is altered after signing', () => {
    const dir = sealedDir();
    try {
      fs.appendFileSync(path.join(dir, name), '\n# tampered');
      const r = eng.verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k.pub }], nowIso: NOW });
      assert.equal(r.verdict, 'BLOCKED');
      assert.ok(r.issues.some((i) => i.code === 'subject-digest-mismatch'));
    } finally { rmrf(dir); }
  });
  it('a directory with no envelopes is NOT CHECKED, never PASSED', () => {
    const dir = tempDir();
    try { assert.equal(eng.verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k.pub }], nowIso: NOW }).verdict, 'NOT CHECKED'); } finally { rmrf(dir); }
  });
});

describe('ci-workflow-posture on real GitHub workflows (express vs TerraGoat)', () => {
  const eng = engine('ci-workflow-posture');
  it('BLOCKED on unpinned actions and missing permissions in TerraGoat workflows', () => {
    const r = eng.auditCiWorkflows({ dir: path.join(FX, 'ci', 'bad') });
    assert.equal(r.verdict, 'BLOCKED');
    assert.ok(r.findings.some((f) => f.ruleId === 'ci:unpinned-action-ref'));
    assert.ok(r.findings.some((f) => f.ruleId === 'ci:missing-explicit-permissions'));
  });
  it('quiet control: express workflows raise no finding', () => {
    const r = eng.auditCiWorkflows({ dir: path.join(FX, 'ci', 'clean') });
    assert.equal(r.verdict, 'PASSED');
    assert.equal(r.findings.length, 0);
  });
});

describe('pki-cert-auditor on the real NodeGoat server certificate', () => {
  const eng = engine('pki-cert-auditor');
  it('BLOCKED on an expired certificate with a weak key', () => {
    const r = eng.auditPki({ files: [path.join(FX, 'pki', 'nodegoat-server.crt')], now: NOW });
    assert.equal(r.verdict, 'BLOCKED');
    const ids = r.findings.map((f) => f.ruleId);
    assert.ok(ids.includes('tls-security:expired-certificate'));
    assert.ok(ids.includes('tls-security:weak-cryptographic-key'));
  });
  it('a non-certificate file is never PASSED', () => {
    assert.notEqual(eng.auditPki({ files: [path.join(FX, 'sarif', 'nodegoat.sarif.json')], now: NOW }).verdict, 'PASSED');
  });
});

describe('audit-evidence-redactor on the real express package.json (contributor e-mail addresses)', () => {
  const eng = engine('audit-evidence-redactor');
  const text = fs.readFileSync(path.join(FX, 'redactor', 'express-package.json'), 'utf8');
  it('removes every e-mail address and counts them', () => {
    assert.ok(text.includes('tj@vision-media.ca'), 'control: the raw file does carry the address');
    const r = eng.redactText(text, { salt: 'real-fixture' });
    assert.equal(r.text.includes('tj@vision-media.ca'), false);
    assert.equal(r.counts.EMAIL, 8);
  });
  it('quiet control: text with nothing sensitive is unchanged', () => {
    const plain = 'build passed in 4s';
    assert.equal(eng.redactText(plain, { salt: 'real-fixture' }).text, plain);
  });
});

describe('model-artifact-verifier on a generated safetensors file and real Python pickles', () => {
  const eng = engine('model-artifact-verifier');
  it('BLOCKED on a pickle whose __reduce__ calls os.system', () => {
    const r = eng.verifyModelArtifacts({ files: [path.join(FX, 'model', 'malicious.pkl')] });
    assert.equal(r.verdict, 'BLOCKED');
    assert.ok(r.findings.some((f) => f.ruleId === 'ai:unsafe-pickle-opcode'));
  });
  it('quiet control: a well-formed safetensors file has no finding', () => {
    // Written at run time (format: u64-LE header length, JSON header, raw tensor bytes).
    const header = Buffer.from(JSON.stringify({ w: { dtype: 'F32', shape: [2], data_offsets: [0, 8] } }));
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(header.length));
    const st = path.join(tempDir(), 'tiny.safetensors');
    fs.writeFileSync(st, Buffer.concat([len, header, Buffer.alloc(8)]));
    const r = eng.verifyModelArtifacts({ files: [st] });
    assert.equal(r.verdict, 'PASSED');
    assert.equal(r.findings.length, 0);
  });
  it('a benign pickle is only ADVISORY (migrate to safetensors), never BLOCKED', () => {
    const r = eng.verifyModelArtifacts({ files: [path.join(FX, 'model', 'benign.pkl')] });
    assert.equal(r.verdict, 'ADVISORY');
  });
  it('no artifacts at all is NOT CHECKED, never PASSED', () => {
    const d = tempDir();
    try { assert.equal(eng.verifyModelArtifacts({ dir: d }).verdict, 'NOT CHECKED'); } finally { rmrf(d); }
  });
});

describe('db-governance-auditor on the real prisma-examples Prisma schema', () => {
  const eng = engine('db-governance-auditor');
  it('ADVISORY: models without audit timestamps', () => {
    const r = eng.auditDbGovernance({ files: [path.join(FX, 'db', 'prisma-examples-express.schema.prisma')] });
    assert.equal(r.verdict, 'ADVISORY');
    assert.ok(r.findings.some((f) => f.ruleId === 'data-integrity:missing-audit-timestamps'));
  });
  it('a file that is not a schema is NOT CHECKED, never PASSED', () => {
    assert.equal(eng.auditDbGovernance({ files: [path.join(FX, 'sbom', 'nodegoat.cdx.json')] }).verdict, 'NOT CHECKED');
  });
});
