'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const {
  MAX_TTL_DAYS,
  computeFindingFingerprint,
  createBaselineManifest,
  signBaselineManifest,
  verifyBaselineSignature,
  applyBaselineSuppressions,
  loadBaselineFileSafe,
} = require('../src/core/baseline-suppression');

const FIXED_NOW = new Date('2026-06-01T00:00:00.000Z');
const FUTURE_30D = '2026-07-01T00:00:00.000Z';

test('Positive control 1: line-number shift still suppresses legacy finding while NEW finding in same file stays active', () => {
  const legacyAtLine12 = {
    ruleId: 'sql-injection:taint-query',
    file: 'src\\db\\users.js',
    line: 12,
    symbol: 'findUserByEmail',
    snippet: '  db.query("SELECT * FROM users WHERE email = " + req.body.email);  ',
  };
  const manifest = createBaselineManifest([legacyAtLine12], {
    approver: 'sec-lead@example.com',
    reason: 'Legacy report query scheduled for parameterized migration in Q3',
    expiresAt: FUTURE_30D,
    now: FIXED_NOW,
  });

  const legacyShiftedToLine48 = {
    ruleId: 'sql-injection:taint-query',
    file: 'src/db/users.js',
    line: 48,
    symbol: 'findUserByEmail',
    snippet: 'db.query("SELECT * FROM users WHERE email = "   +   req.body.email);',
  };
  const brandNewFinding = {
    ruleId: 'sql-injection:taint-query',
    file: 'src/db/users.js',
    line: 72,
    symbol: 'deleteUserById',
    snippet: 'db.query("DELETE FROM users WHERE id = " + req.params.id);',
  };

  assert.equal(computeFindingFingerprint(legacyAtLine12), computeFindingFingerprint(legacyShiftedToLine48));
  assert.notEqual(computeFindingFingerprint(legacyAtLine12), computeFindingFingerprint(brandNewFinding));

  const res = applyBaselineSuppressions([legacyShiftedToLine48, brandNewFinding], manifest, { now: FIXED_NOW });
  assert.equal(res.suppressed.length, 1);
  assert.equal(res.suppressed[0].finding, legacyShiftedToLine48);
  assert.equal(res.suppressed[0].daysRemaining, 30);
  assert.equal(res.active.length, 1);
  assert.equal(res.active[0], brandNewFinding);
  assert.equal(res.expiredSuppressions.length, 0);
  assert.equal(res.staleEntries.length, 0);
  assert.equal(res.summary.activeCount, 1);
  assert.equal(res.summary.suppressedCount, 1);
});

test('Positive control 2: expired suppression automatically un-suppresses and returns finding to active[] and expiredSuppressions[]', () => {
  const legacyFinding = {
    ruleId: 'ssrf:unvalidated-fetch',
    file: 'src/net/webhook.js',
    line: 19,
    symbol: 'dispatchWebhook',
    snippet: 'await fetch(userUrl);',
  };
  const manifest = createBaselineManifest([legacyFinding], {
    approver: 'appsec@example.com',
    reason: 'Allowlist rollout tracked under ticket SEC-442',
    expiresAt: '2026-06-15T00:00:00.000Z',
    now: FIXED_NOW,
  });

  const res = applyBaselineSuppressions([legacyFinding], manifest, { now: new Date('2026-06-20T00:00:00.000Z') });
  assert.equal(res.suppressed.length, 0);
  assert.equal(res.active.length, 1);
  assert.equal(res.active[0], legacyFinding);
  assert.equal(res.expiredSuppressions.length, 1);
  assert.equal(res.expiredSuppressions[0].expiredAt, '2026-06-15T00:00:00.000Z');
  assert.equal(res.expiredSuppressions[0].daysOverdue, 5);
  assert.equal(res.summary.expiredCount, 1);
});

test('Positive control 3: secrets:aws-access-key refused suppression by default in creation and evaluation', () => {
  const secretFinding = {
    ruleId: 'secrets:aws-access-key',
    file: 'src/config/aws.js',
    line: 4,
    symbol: 'loadCredentials',
    snippet: 'const key = "AKIAEXAMPLEKEY000001";',
  };

  assert.throws(
    () => createBaselineManifest([secretFinding], {
      approver: 'dev@example.com',
      reason: 'Attempting to baseline hardcoded secret credential',
      expiresAt: FUTURE_30D,
      now: FIXED_NOW,
    }),
    /non-suppressible secret family/i
  );

  const audited = createBaselineManifest([secretFinding], {
    approver: 'ciso@example.com',
    reason: 'Audited synthetic fixture token rotating within 7 days',
    expiresAt: '2026-06-08T00:00:00.000Z',
    now: FIXED_NOW,
    allowSecretSuppression: true,
  });
  assert.equal(audited.allowSecretSuppression, true);

  const defaultEval = applyBaselineSuppressions([secretFinding], audited, { now: FIXED_NOW });
  assert.equal(defaultEval.suppressed.length, 0);
  assert.equal(defaultEval.active.length, 1);
  assert.equal(defaultEval.refusedSuppressions.length, 1);
  assert.match(defaultEval.refusedSuppressions[0].reason, /Non-suppressible secret rule/i);
  assert.equal(defaultEval.staleEntries.length, 0);

  const optedIn = applyBaselineSuppressions([secretFinding], audited, { now: FIXED_NOW, allowSecretSuppression: true });
  assert.equal(optedIn.suppressed.length, 1);
  assert.equal(optedIn.active.length, 0);
});

test('Positive control 4: permanent, over-90-day, past, or invalid-metadata baselines rejected fail-closed', () => {
  const finding = {
    ruleId: 'xss:innerhtml-sink',
    file: 'src/ui/banner.js',
    symbol: 'renderBanner',
    snippet: 'el.innerHTML = msg;',
  };
  assert.equal(MAX_TTL_DAYS, 90);

  assert.throws(() => createBaselineManifest([finding], {
    approver: 'sec@example.com', reason: 'Trying to exceed 90-day maximum suppression window',
    expiresAt: '2026-08-31T00:00:00.000Z', now: FIXED_NOW,
  }), /exceeds maximum allowed TTL of 90 days/i);

  assert.throws(() => createBaselineManifest([finding], {
    approver: 'sec@example.com', reason: 'Trying to register permanent baseline suppression',
    expiresAt: 'never', now: FIXED_NOW,
  }), /valid ISO-8601/i);

  assert.throws(() => createBaselineManifest([finding], {
    approver: 'sec@example.com', reason: 'Trying to register already-expired suppression',
    expiresAt: '2026-05-01T00:00:00.000Z', now: FIXED_NOW,
  }), /strictly in the future/i);

  assert.throws(() => createBaselineManifest([finding], {
    approver: 'sec@example.com', reason: 'short', expiresAt: FUTURE_30D, now: FIXED_NOW,
  }), /at least 8 characters/i);

  assert.throws(() => createBaselineManifest([finding], {
    approver: '   ', reason: 'Valid long justification text here', expiresAt: FUTURE_30D, now: FIXED_NOW,
  }), /approver/i);
});

test('Positive control 5: Ed25519 signed baseline verifies cleanly and 1-byte tamper fails closed suppressing 0 findings', () => {
  const kp = generateAttestationKeypair();
  const otherKp = generateAttestationKeypair();
  const finding = {
    ruleId: 'path-traversal:fs-read',
    file: 'src/files/export.js',
    symbol: 'readExport',
    snippet: 'fs.readFileSync(path.join(dir, req.query.name));',
  };

  const manifest = createBaselineManifest([finding], {
    approver: 'security-team@example.com',
    reason: 'Path containment refactor planned for sprint 14',
    expiresAt: FUTURE_30D,
    now: FIXED_NOW,
  });
  const envelope = signBaselineManifest(manifest, kp.privateKeyPem);

  const ver = verifyBaselineSignature(envelope, kp.publicKeyPem);
  assert.equal(ver.ok, true);
  assert.equal(ver.status, 'verified');
  assert.equal(ver.keyId, kp.keyId);

  const okEval = applyBaselineSuppressions([finding], envelope, { now: FIXED_NOW, publicKeyPem: kp.publicKeyPem });
  assert.equal(okEval.signatureVerified, true);
  assert.equal(okEval.signatureValid, true);
  assert.equal(okEval.suppressed.length, 1);
  assert.equal(okEval.active.length, 0);

  const rawPayload = Buffer.from(envelope.payload, 'base64');
  rawPayload[rawPayload.length - 2] ^= 0x01;
  const tampered = { ...envelope, payload: rawPayload.toString('base64') };

  assert.equal(verifyBaselineSignature(tampered, kp.publicKeyPem).ok, false);
  const tamperedEval = applyBaselineSuppressions([finding], tampered, { now: FIXED_NOW, publicKeyPem: kp.publicKeyPem });
  assert.equal(tamperedEval.signatureVerified, false);
  assert.equal(tamperedEval.signatureValid, false);
  assert.equal(tamperedEval.suppressed.length, 0);
  assert.equal(tamperedEval.active.length, 1);

  const wrongKeyEval = applyBaselineSuppressions([finding], envelope, { now: FIXED_NOW, publicKeyPem: otherKp.publicKeyPem });
  assert.equal(wrongKeyEval.signatureVerified, false);
  assert.equal(wrongKeyEval.signatureValid, false);
  assert.equal(wrongKeyEval.suppressed.length, 0);
  assert.equal(wrongKeyEval.active.length, 1);
});

test('Negative control: resolved legacy defect surfaces in staleEntries[] and symlink baseline file is rejected via O_NOFOLLOW', () => {
  const resolvedFinding = {
    ruleId: 'cmd-injection:exec-template',
    file: 'src/ops/backup.js',
    symbol: 'runBackup',
    snippet: 'execSync(`tar -czf ${dest} ${src}`);',
  };
  const remainingFinding = {
    ruleId: 'crypto:weak-hash',
    file: 'src/util/etag.js',
    symbol: 'makeEtag',
    snippet: 'crypto.createHash("md5").update(body).digest("hex");',
  };

  const manifest = createBaselineManifest([resolvedFinding, remainingFinding], {
    approver: 'release-eng@example.com',
    reason: 'Tracking legacy findings during Q2 hardening milestone',
    expiresAt: FUTURE_30D,
    now: FIXED_NOW,
  });

  const res = applyBaselineSuppressions([remainingFinding], manifest, { now: FIXED_NOW });
  assert.equal(res.active.length, 0);
  assert.equal(res.suppressed.length, 1);
  assert.equal(res.staleEntries.length, 1);
  assert.equal(res.staleEntries[0].baselineEntry.ruleId, 'cmd-injection:exec-template');
  assert.equal(res.summary.staleCount, 1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-baseline-suppression-'));
  try {
    const kp = generateAttestationKeypair();
    const signedEnvelope = signBaselineManifest(manifest, kp.privateKeyPem);
    const realFile = path.join(tmpDir, 'baseline.signed.json');
    const linkFile = path.join(tmpDir, 'baseline.symlink.json');
    fs.writeFileSync(realFile, JSON.stringify(signedEnvelope, null, 2), 'utf8');
    fs.symlinkSync(realFile, linkFile);

    const okLoad = loadBaselineFileSafe(realFile, { publicKeyPem: kp.publicKeyPem });
    assert.equal(okLoad.ok, true);
    assert.equal(okLoad.signed, true);
    assert.equal(okLoad.verified, true);
    assert.equal(okLoad.manifest.entries.length, 2);

    const symlinkLoad = loadBaselineFileSafe(linkFile, { publicKeyPem: kp.publicKeyPem });
    assert.equal(symlinkLoad.ok, false);
    assert.equal(symlinkLoad.code, 'ELOOP');
    assert.match(symlinkLoad.reason, /O_NOFOLLOW/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
