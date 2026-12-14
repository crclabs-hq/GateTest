'use strict';

/**
 * GT-4.5 real-target scale & Ed25519 offline verification proof:
 *  1) Ed25519 asymmetric report signing (JsonReporter + signReport) and offline
 *     CLI `gatetest verify-report <report.json> --public-key <pub.pem>` with
 *     zero shared secret — passes on authentic reports and fails closed on
 *     tampered findings/provenance/claims, wrong public key, private-key
 *     misuse, and HMAC-vs-Ed25519 algorithm confusion.
 *  2) Content-addressed object-storage artifact offloading (object-store.js +
 *     object-storage-artifacts.js) over a real SigV4-verifying S3 HTTP server:
 *     offloads a multi-MB (>2.5 MiB) signed report payload, returns only a
 *     compact metadata/digest DB pointer, verifies round-trip integrity +
 *     Ed25519 signature, blocks cross-tenant substitution & storage tampering,
 *     and executes bounded retention expiry pruning (honouring legalHold and
 *     refusing invalid inventory).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { GateTestConfig } = require('../src/core/config');
const { GateTestRunner } = require('../src/core/runner');
const { JsonReporter } = require('../src/reporters/json-reporter');
const { signReport, signatureFor, verifyReport } = require('../src/core/report-provenance');
const { createObjectStore, signRequest } = require('../src/core/object-store');
const { offloadArtifactToStore, fetchVerifiedArtifact, pruneExpiredArtifacts } = require('../src/core/object-storage-artifacts');

const CLI_BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const S3_SECRET = 'gt45-scale-proof-s3-secret-key';
const HMAC_SECRET = 'legacy-hmac-secret-0123456789abcdef';

function generateEd25519Pair() {
  return crypto.generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

function runVerifyCli(args, envOverrides = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.GATETEST_REPORT_SIGNING_KEY;
  delete cleanEnv.GATETEST_REPORT_SIGNING_PRIVATE_KEY;
  delete cleanEnv.GATETEST_REPORT_PUBLIC_KEY;
  return spawnSync(process.execPath, [CLI_BIN, 'verify-report', ...args], {
    env: { ...cleanEnv, GATETEST_NO_TELEMETRY: '1', ...envOverrides },
    encoding: 'utf8',
    timeout: 20000,
  });
}

async function generateSignedReport(projectDir, envOverrides = {}) {
  const savedPriv = process.env.GATETEST_REPORT_SIGNING_PRIVATE_KEY;
  const savedHmac = process.env.GATETEST_REPORT_SIGNING_KEY;
  delete process.env.GATETEST_REPORT_SIGNING_PRIVATE_KEY;
  delete process.env.GATETEST_REPORT_SIGNING_KEY;
  if (envOverrides.GATETEST_REPORT_SIGNING_PRIVATE_KEY !== undefined) {
    process.env.GATETEST_REPORT_SIGNING_PRIVATE_KEY = envOverrides.GATETEST_REPORT_SIGNING_PRIVATE_KEY;
  }
  if (envOverrides.GATETEST_REPORT_SIGNING_KEY !== undefined) {
    process.env.GATETEST_REPORT_SIGNING_KEY = envOverrides.GATETEST_REPORT_SIGNING_KEY;
  }
  try {
    const config = new GateTestConfig(projectDir);
    const runner = new GateTestRunner(config);
    new JsonReporter(runner, config);
    runner.register('secrets', {
      async run(result) {
        result.addCheck('secrets:src/auth.js', false, { severity: 'error', file: 'src/auth.js', line: 14, message: 'hardcoded credential detected' });
        result.addCheck('secrets:src/index.js', true);
      },
    });
    runner.register('lint', { async run(result) { result.addCheck('lint:clean', true); } });
    await runner.run(['secrets', 'lint']);
    const reportPath = path.join(projectDir, '.gatetest', 'reports', 'gatetest-report-latest.json');
    return { reportPath, report: JSON.parse(fs.readFileSync(reportPath, 'utf8')) };
  } finally {
    if (savedPriv === undefined) delete process.env.GATETEST_REPORT_SIGNING_PRIVATE_KEY;
    else process.env.GATETEST_REPORT_SIGNING_PRIVATE_KEY = savedPriv;
    if (savedHmac === undefined) delete process.env.GATETEST_REPORT_SIGNING_KEY;
    else process.env.GATETEST_REPORT_SIGNING_KEY = savedHmac;
  }
}

describe('[GT-4.5] Ed25519 asymmetric report signing & offline CLI verify-report', () => {
  let tmpDir; let primaryKeys; let otherKeys; let pubPemPath; let otherPubPemPath; let privPemPath;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt45-ed25519-'));
    primaryKeys = generateEd25519Pair();
    otherKeys = generateEd25519Pair();
    pubPemPath = path.join(tmpDir, 'primary-pub.pem');
    otherPubPemPath = path.join(tmpDir, 'other-pub.pem');
    privPemPath = path.join(tmpDir, 'primary-priv.pem');
    fs.writeFileSync(pubPemPath, primaryKeys.publicKey, 'utf8');
    fs.writeFileSync(otherPubPemPath, otherKeys.publicKey, 'utf8');
    fs.writeFileSync(privPemPath, primaryKeys.privateKey, 'utf8');
  });
  after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('signs via JsonReporter with Ed25519 and verifies offline via CLI --public-key with zero shared secret', async () => {
    const repoDir = path.join(tmpDir, 'repo-ed25519');
    fs.mkdirSync(repoDir, { recursive: true });
    const { reportPath, report } = await generateSignedReport(repoDir, {
      GATETEST_REPORT_SIGNING_PRIVATE_KEY: primaryKeys.privateKey,
    });
    assert.equal(report.signature.algorithm, 'Ed25519');
    assert.match(report.signature.keyId, /^[0-9a-f]{64}$/);
    assert.equal(Buffer.from(report.signature.signature, 'base64').length, 64);
    assert.equal(verifyReport(report, primaryKeys.publicKey, { publicKeyOnly: true }).ok, true);

    const cliOk = runVerifyCli([reportPath, '--public-key', pubPemPath]);
    assert.equal(cliOk.status, 0, cliOk.stderr || cliOk.stdout);
    assert.match(cliOk.stdout, /^VERIFIED:/);

    // Flag-before-file order and --public-key=<path> form both work cleanly.
    const cliEq = runVerifyCli([`--public-key=${pubPemPath}`, reportPath]);
    assert.equal(cliEq.status, 0, cliEq.stderr || cliEq.stdout);
    assert.match(cliEq.stdout, /^VERIFIED:/);
  });

  it('FAILS CLOSED on tampered findings, tampered provenance, tampered reportClaims, wrong public key, and private-key misuse', async () => {
    const repoDir = path.join(tmpDir, 'repo-tamper');
    fs.mkdirSync(repoDir, { recursive: true });
    const { report } = await generateSignedReport(repoDir, {
      GATETEST_REPORT_SIGNING_PRIVATE_KEY: primaryKeys.privateKey,
    });
    const writeCase = (name, obj) => {
      const p = path.join(tmpDir, `${name}.json`);
      fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
      return p;
    };

    // 1. Tampered finding
    const tamperedFinding = structuredClone(report);
    const secretsMod = tamperedFinding.results.find((m) => m.module === 'secrets');
    assert.ok(secretsMod);
    secretsMod.checks[0].passed = true;
    const pFinding = writeCase('tampered-finding', tamperedFinding);
    const rFinding = runVerifyCli([pFinding, '--public-key', pubPemPath]);
    assert.equal(rFinding.status, 1);
    assert.match(rFinding.stdout, /NOT VERIFIED:.*findings were edited/);

    // 2. Tampered provenance
    const tamperedProv = structuredClone(report);
    tamperedProv.provenance.gateStatus = 'PASSED';
    const pProv = writeCase('tampered-prov', tamperedProv);
    const rProv = runVerifyCli([pProv, '--public-key', pubPemPath]);
    assert.equal(rProv.status, 1);
    assert.match(rProv.stdout, /NOT VERIFIED:.*provenance block was edited/);

    // 3. Tampered report claim (summary)
    const tamperedClaim = structuredClone(report);
    tamperedClaim.summary.nothingChecked = !report.summary.nothingChecked;
    const pClaim = writeCase('tampered-claim', tamperedClaim);
    const rClaim = runVerifyCli([pClaim, '--public-key', pubPemPath]);
    assert.equal(rClaim.status, 1);
    assert.match(rClaim.stdout, /NOT VERIFIED:.*edited after signing/);

    // 4. Wrong Ed25519 public key
    const pAuth = writeCase('authentic', report);
    const rWrongKey = runVerifyCli([pAuth, '--public-key', otherPubPemPath]);
    assert.equal(rWrongKey.status, 1);
    assert.match(rWrongKey.stdout, /NOT VERIFIED:.*different key/);

    // 5. Passing private key PEM to --public-key fails closed
    const rPrivKey = runVerifyCli([pAuth, '--public-key', privPemPath]);
    assert.equal(rPrivKey.status, 1);
    assert.match(rPrivKey.stdout, /NOT VERIFIED:.*invalid Ed25519 public key/);
  });

  it('prevents algorithm confusion: refuses HMAC-SHA256 reports under --public-key and preserves backward-compatible HMAC --key', async () => {
    const repoDir = path.join(tmpDir, 'repo-hmac');
    fs.mkdirSync(repoDir, { recursive: true });
    const { reportPath, report } = await generateSignedReport(repoDir, {
      GATETEST_REPORT_SIGNING_KEY: HMAC_SECRET,
    });
    assert.equal(report.signature.algorithm, 'HMAC-SHA256');

    // Backward-compatible HMAC verification still passes with --key
    const cliHmac = runVerifyCli([reportPath, '--key', HMAC_SECRET]);
    assert.equal(cliHmac.status, 0, cliHmac.stderr || cliHmac.stdout);
    assert.match(cliHmac.stdout, /^VERIFIED:/);

    // Forged report HMAC-signed using the literal public key PEM bytes as the HMAC secret
    const forgedHmacWithPubKey = signReport(report, primaryKeys.publicKey.replace('-----BEGIN PUBLIC KEY-----', 'NOT-A-PEM-HEADER'));
    assert.equal(forgedHmacWithPubKey.signature.algorithm, 'HMAC-SHA256');
    const forgedPath = path.join(tmpDir, 'forged-hmac.json');
    fs.writeFileSync(forgedPath, JSON.stringify(forgedHmacWithPubKey), 'utf8');

    const cliConfused = runVerifyCli([forgedPath, '--public-key', pubPemPath]);
    assert.equal(cliConfused.status, 1);
    assert.match(cliConfused.stdout, /NOT VERIFIED:.*refusing to verify HMAC with a public key/);

    // Direct API guard also blocks passing a public PEM to verify an HMAC report
    const direct = verifyReport(report, primaryKeys.publicKey);
    assert.equal(direct.ok, false);
    assert.match(direct.reason, /refusing to verify HMAC with a public key/);

    // Direct API guard blocks passing a PEM private key to verify an HMAC report (no throw, no Ed25519 confusion)
    const hmacWithPrivPem = verifyReport(report, primaryKeys.privateKey);
    assert.equal(hmacWithPrivPem.ok, false);
    assert.match(hmacWithPrivPem.reason, /refusing to verify HMAC with an asymmetric\/PEM key/);

    // Fake plain KeyObject must fail closed without throwing TypeError
    const edSigned = signReport(report, primaryKeys.privateKey);
    const fakeKeyRes = verifyReport(edSigned, { type: 'public', asymmetricKeyType: 'ed25519' });
    assert.equal(fakeKeyRes.ok, false);
    assert.match(fakeKeyRes.reason, /invalid Ed25519 public key/);

    // Malformed & truncated Ed25519 base64 signatures fail closed cleanly
    for (const badSig of ['not!valid!base64', Buffer.from('short-sig').toString('base64')]) {
      const badReport = structuredClone(edSigned);
      badReport.signature.signature = badSig;
      const res = verifyReport(badReport, primaryKeys.publicKey, { publicKeyOnly: true });
      assert.equal(res.ok, false);
      assert.match(res.reason, /malformed Ed25519 signature/);
    }

    // CLI verify-report handles JSON `null` report and malformed provenance fields cleanly (no uncaught TypeError)
    const nullReportPath = path.join(tmpDir, 'null-report.json');
    fs.writeFileSync(nullReportPath, 'null\n', 'utf8');
    const rNull = runVerifyCli([nullReportPath, '--public-key', pubPemPath]);
    assert.equal(rNull.status, 1, rNull.stderr);
    assert.match(rNull.stdout, /NOT VERIFIED:.*not an object/);
    assert.equal(rNull.stderr, '');

    const badFindingsPath = path.join(tmpDir, 'bad-findings-report.json');
    fs.writeFileSync(badFindingsPath, JSON.stringify({
      provenance: { engine: { name: 'gatetest', version: '1.0.0' }, findings: { sha256: null }, policy: { configFile: null, ignoreFile: { present: true, sha256: 42 } } },
      signature: { signature: null },
    }), 'utf8');
    const rBadFindings = runVerifyCli([badFindingsPath, '--public-key', pubPemPath]);
    assert.equal(rBadFindings.status, 1, rBadFindings.stderr);
    assert.match(rBadFindings.stdout, /NOT VERIFIED:.*unsigned/);
    assert.equal(rBadFindings.stderr, '');

    // Non-PEM / wrong-type GATETEST_REPORT_SIGNING_PRIVATE_KEY must fail closed as UNSIGNED, never downgrade to HMAC-SHA256
    for (const badPriv of ['/etc/gatetest/ed25519.pem', 'x', primaryKeys.publicKey]) {
      const sig = signatureFor(report.provenance, { GATETEST_REPORT_SIGNING_PRIVATE_KEY: badPriv });
      assert.equal(sig.algorithm, null, `must not downgrade ${badPriv.slice(0, 24)} to ${sig.algorithm}`);
      assert.equal(sig.signature, null);
      assert.ok(typeof sig.unsigned === 'string' && sig.unsigned.length > 0);
    }
  });
});

describe('[GT-4.5] Content-addressed object-storage multi-MB report offload & retention pruning', () => {
  let server;
  let port;
  const objects = new Map();
  const operations = [];

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const auth = req.headers.authorization || '';
        const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=(\w+)/.exec(auth);
        const expect = m && signRequest({
          method: req.method, host: req.headers.host, canonicalPath: req.url, body,
          region: m[3], accessKeyId: m[1], secretAccessKey: S3_SECRET,
          now: new Date(Date.UTC(+m[2].slice(0, 4), +m[2].slice(4, 6) - 1, +m[2].slice(6), ...req.headers['x-amz-date'].slice(9).match(/../g).map(Number))),
        });
        if (!expect || expect.authorization !== auth) { res.statusCode = 403; res.end(); return; }
        operations.push({ method: req.method, url: req.url, bytes: body.byteLength });
        if (req.method === 'PUT') { objects.set(req.url, body); res.statusCode = 200; res.end(); return; }
        if (req.method === 'DELETE') { res.statusCode = objects.delete(req.url) ? 204 : 404; res.end(); return; }
        if (req.method === 'GET') {
          if (objects.has(req.url)) { res.statusCode = 200; res.end(objects.get(req.url)); return; }
          res.statusCode = 404; res.end(); return;
        }
        res.statusCode = 405; res.end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  function makeStore() {
    return createObjectStore({
      endpoint: new URL(`http://127.0.0.1:${port}`),
      bucket: 'gt-artifacts',
      region: 'us-east-1',
      accessKeyId: 'AKIAGT45SCALE',
      secretAccessKey: S3_SECRET,
    }, { allowAddresses: ['127.0.0.1'] });
  }

  it('offloads a >2.5 MiB Ed25519-signed report to object storage leaving only a compact DB pointer, then fetches & verifies end-to-end', async () => {
    const store = makeStore();
    const { privateKey, publicKey } = generateEd25519Pair();

    // Build a realistic multi-MB scan report (10,000 findings => > 2.5 MiB JSON)
    const checks = Array.from({ length: 10000 }, (_, i) => ({
      name: `rule-check-${i}`,
      passed: false,
      severity: 'warning',
      file: `src/pkg-${String(i % 50).padStart(2, '0')}/module-${i}.js`,
      line: (i % 400) + 1,
      message: `Advisory finding #${i}: deterministic payload padding ${'x'.repeat(160)}`,
    }));
    const rawReport = {
      schemaVersion: 1,
      gatetest: { version: '2.0.0', timestamp: '2026-12-10T00:00:00.000Z', gateStatus: 'ADVISORY' },
      summary: { totalChecks: checks.length, gateStatus: 'ADVISORY' },
      failures: [],
      findings: checks.slice(0, 50),
      findingSummary: { total: checks.length },
      overrides: [],
      flaky: [],
      deprecated: [],
      results: [{ module: 'scale-audit', status: 'warn', checks }],
      provenance: {
        engine: { name: 'gatetest', version: '2.0.0', commit: null },
        gateStatus: 'ADVISORY',
        findings: {
          count: checks.length,
          sha256: crypto.createHash('sha256').update(
            require('../src/core/report-provenance').fingerprintFindings([{ module: 'scale-audit', checks }]).join('\n'),
          ).digest('hex'),
        },
      },
    };
    const signedReport = signReport(rawReport, privateKey);
    const serialized = Buffer.from(JSON.stringify(signedReport), 'utf8');
    assert.ok(serialized.byteLength > 2.5 * 1024 * 1024, `expected >2.5 MiB payload, got ${serialized.byteLength}`);

    const offloaded = await offloadArtifactToStore(store, {
      tenantId: 'tenant-scale-01',
      kind: 'scan-report',
      content: serialized,
      extension: 'json',
      metadata: { scanId: 'scan-scale-001', gateStatus: 'ADVISORY', keyId: signedReport.signature.keyId },
      now: '2026-12-10T00:00:00.000Z',
    });
    assert.equal(offloaded.ok, true);
    assert.equal(offloaded.status, 'PASSED');

    // DB pointer is compact (< 512 bytes) and NEVER embeds the multi-MB report payload.
    const pointerJson = JSON.stringify(offloaded.pointer);
    assert.ok(pointerJson.length < 512, `pointer must stay compact, got ${pointerJson.length} bytes`);
    assert.equal(offloaded.pointer.bytes, serialized.byteLength);
    assert.equal(offloaded.pointer.sha256, crypto.createHash('sha256').update(serialized).digest('hex'));
    assert.equal(offloaded.pointer.tenantId, 'tenant-scale-01');
    assert.equal(offloaded.pointer.kind, 'scan-report');
    assert.ok(objects.get(`/gt-artifacts/${offloaded.pointer.key}`).byteLength === serialized.byteLength);

    // Fetch back with full SHA-256 + tenant verification, then verify Ed25519 signature offline.
    const fetched = await fetchVerifiedArtifact(store, {
      key: offloaded.pointer.key,
      expectedSha256: offloaded.pointer.sha256,
      expectedTenantId: 'tenant-scale-01',
    });
    assert.equal(fetched.status, 'PASSED');
    assert.equal(fetched.bytes, serialized.byteLength);
    const parsedBack = JSON.parse(fetched.body.toString('utf8'));
    assert.equal(verifyReport(parsedBack, publicKey, { publicKeyOnly: true }).ok, true);

    // Negative control: cross-tenant fetch is BLOCKED before returning data.
    const crossTenant = await fetchVerifiedArtifact(store, {
      key: offloaded.pointer.key,
      expectedSha256: offloaded.pointer.sha256,
      expectedTenantId: 'tenant-other-99',
    });
    assert.equal(crossTenant.status, 'BLOCKED');
    assert.equal(crossTenant.reason, 'cross_tenant_key_substitution');
    assert.equal(crossTenant.body, null);

    // Negative control: storage-side corruption is BLOCKED by digest verification.
    const rawUrl = `/gt-artifacts/${offloaded.pointer.key}`;
    const originalBuf = objects.get(rawUrl);
    objects.set(rawUrl, Buffer.concat([originalBuf.subarray(0, originalBuf.length - 1), Buffer.from(' ')]));
    const corrupted = await fetchVerifiedArtifact(store, {
      key: offloaded.pointer.key,
      expectedSha256: offloaded.pointer.sha256,
      expectedTenantId: 'tenant-scale-01',
    });
    assert.equal(corrupted.status, 'BLOCKED');
    assert.equal(corrupted.reason, 'digest_mismatch');
    assert.equal(corrupted.body, null);
    objects.set(rawUrl, originalBuf);
  });

  it('prunes expired artifacts from object storage, preserves fresh and legalHold items, and refuses invalid inventory', async () => {
    const store = makeStore();
    const policy = { 'scan-report': 30, sbom: 90, 'evidence-pack': 365, snapshot: 7 };
    const now = '2026-12-10T00:00:00.000Z';

    const expiredA = await offloadArtifactToStore(store, {
      tenantId: 'tenant-prune', kind: 'scan-report', content: '{"id":"expired-a"}', now: '2026-10-01T00:00:00.000Z',
    });
    const expiredB = await offloadArtifactToStore(store, {
      tenantId: 'tenant-prune', kind: 'snapshot', content: '{"id":"expired-b"}', now: '2026-11-15T00:00:00.000Z',
    });
    const fresh = await offloadArtifactToStore(store, {
      tenantId: 'tenant-prune', kind: 'scan-report', content: '{"id":"fresh"}', now: '2026-12-05T00:00:00.000Z',
    });
    const held = await offloadArtifactToStore(store, {
      tenantId: 'tenant-prune', kind: 'sbom', content: '{"id":"legal-hold"}', now: '2025-01-01T00:00:00.000Z',
    });

    const inventory = [
      { key: expiredA.pointer.key, kind: 'scan-report', createdAt: expiredA.pointer.storedAt },
      { key: expiredB.pointer.key, kind: 'snapshot', createdAt: expiredB.pointer.storedAt },
      { key: fresh.pointer.key, kind: 'scan-report', createdAt: fresh.pointer.storedAt },
      { key: held.pointer.key, kind: 'sbom', createdAt: held.pointer.storedAt, legalHold: true },
    ];

    const pruned = await pruneExpiredArtifacts(store, { objects: inventory, retentionDaysByKind: policy, now });
    assert.equal(pruned.status, 'PASSED');
    assert.deepEqual(
      pruned.deleted.map((d) => d.key).sort(),
      [expiredA.pointer.key, expiredB.pointer.key].sort(),
    );
    assert.equal(pruned.failed.length, 0);
    assert.deepEqual(pruned.heldByLegalHold.map((h) => h.key), [held.pointer.key]);
    assert.deepEqual(pruned.retained.map((r) => r.key), [fresh.pointer.key]);

    // Expired objects are actually gone from the object store; fresh & held remain readable.
    assert.equal((await store.get(expiredA.pointer.key)).found, false);
    assert.equal((await store.get(expiredB.pointer.key)).found, false);
    assert.equal((await store.get(fresh.pointer.key)).found, true);
    assert.equal((await store.get(held.pointer.key)).found, true);

    // Negative control: invalid timestamp in inventory yields NOT CHECKED and deletes NOTHING.
    const badPrune = await pruneExpiredArtifacts(store, {
      objects: [
        { key: fresh.pointer.key, kind: 'scan-report', createdAt: 'not-a-timestamp' },
      ],
      retentionDaysByKind: policy,
      now,
    });
    assert.equal(badPrune.status, 'NOT CHECKED');
    assert.equal(badPrune.deleted.length, 0);
    assert.equal((await store.get(fresh.pointer.key)).found, true);

    // Negative control: object-store rejects empty, traversal, leading/trailing slash, and non-string keys BEFORE any HTTP request.
    const opsBefore = operations.length;
    for (const badKey of ['', '../other-bucket/secret', 'a/../../x', '/leading/slash', 'trailing/', 'a//b', 'a\\b', 'a\x00b', null, undefined, 42]) {
      const delRes = await store.del(badKey);
      assert.equal(delRes.ok, false, `del(${String(badKey)}) must fail closed`);
      assert.equal(delRes.status, 'BLOCKED');
      assert.equal(delRes.code, 'INVALID_OBJECT_KEY');
      const getRes = await store.get(badKey);
      assert.equal(getRes.ok, false);
      assert.equal(getRes.code, 'INVALID_OBJECT_KEY');
      const putRes = await store.put(badKey, 'x');
      assert.equal(putRes.ok, false);
      assert.equal(putRes.code, 'INVALID_OBJECT_KEY');
    }
    assert.equal(operations.length, opsBefore, 'invalid object keys must never emit any outbound HTTP request');
  });
});
