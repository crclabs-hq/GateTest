'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyzeJsCryptoKeys } = require('../src/core/ast-crypto-keys');
const { analyzePythonCryptoKeys } = require('../src/core/ast-crypto-keys-python');

const ROOT = path.resolve(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1u-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1u-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

const PROMOTED = [
  'security:hardcoded-crypto-key',
  'terraform:gcp-gke-open-master',
];

function normSlug(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

describe('P2.1u Wave 21 standing proof (security:hardcoded-crypto-key & terraform:gcp-gke-open-master)', () => {
  it('promotes both Wave 21 rules to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');

    const standing = JSON.parse(webRaw);
    for (const id of PROMOTED) {
      const entry = standing.rules.find((r) => r.ruleId === id);
      assert.ok(entry, `missing standing entry for ${id}`);
      assert.equal(entry.standing, 'proven', `${id} must be proven`);
      assert.equal(entry.controlPair, true, `${id} must retain controlPair=true`);
      assert.ok(entry.n >= 73, `${id} needs n >= 73 (got ${entry.n})`);
      assert.ok(entry.lowerBound >= 0.95, `${id} needs Wilson 95% lower bound >= 0.95 (got ${entry.lowerBound})`);
      assert.equal(entry.fp, 0);
    }
  });

  it('has zero overlap with holdout/list.json and enforces per-repo caps', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normSlug(r.url || r.repo || r)));

    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);

    const perRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      assert.ok(!holdoutSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const key = `${v.rule}::${v.repo}`;
      const next = (perRuleRepo.get(key) || 0) + 1;
      assert.ok(next <= 3, `per-repo cap exceeded for ${key}`);
      perRuleRepo.set(key, next);
    }

    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  it('exempts Telegram WebAppData HMAC-Extract KDF salt in JS and Python while still flagging hardcoded secrets', () => {
    const jsSafe = analyzeJsCryptoKeys([
      'const crypto = require("node:crypto");',
      'const key = crypto.createHmac("sha256", "WebAppData").update(process.env.BOT_TOKEN).digest();',
      'const sig = crypto.createHmac("sha256", key).update(checkString).digest("hex");',
    ].join('\n'), 'tg.js');
    assert.equal(jsSafe.ok, true);
    assert.equal(jsSafe.findings.length, 0, 'JS Telegram WebAppData KDF salt must stay quiet');

    const jsBad = analyzeJsCryptoKeys([
      'const crypto = require("node:crypto");',
      'const jwt = require("jsonwebtoken");',
      'crypto.createHmac("sha256", "hardcoded-hmac-secret").update(msg).digest("hex");',
      'jwt.sign({ sub: 1 }, "WebAppData");',
    ].join('\n'), 'bad.js');
    assert.equal(jsBad.ok, true);
    assert.equal(jsBad.findings.length, 2, 'hardcoded HMAC secret and JWT literal key must still fire');

    const pySafe = analyzePythonCryptoKeys([
      'import hmac, hashlib, os',
      'secret = hmac.new(b"WebAppData", os.environ["BOT_TOKEN"].encode(), hashlib.sha256).digest()',
      'secret2 = hmac.new("WebAppData".encode("utf-8"), bot_token, hashlib.sha256).digest()',
    ].join('\n'));
    assert.equal(pySafe.ok, true);
    assert.equal(pySafe.findings.length, 0, 'Python Telegram WebAppData KDF salt (bytes and .encode) must stay quiet');

    const pyBad = analyzePythonCryptoKeys([
      'import hmac, hashlib, jwt',
      'from Crypto.Cipher import AES',
      'sig = hmac.new(b"hardcoded-secret", msg, hashlib.sha256).hexdigest()',
      'concat_sig = hmac.new(b"WebAppData" b"hardcoded-secret", msg, hashlib.sha256).hexdigest()',
      'tok = jwt.encode({"sub": 1}, "WebAppData")',
      'cipher = AES.new(b"WebAppData", AES.MODE_GCM)',
    ].join('\n'));
    assert.equal(pyBad.ok, true);
    assert.equal(pyBad.findings.length, 4, 'Python hardcoded secret, adjacent-concat HMAC salt, and non-HMAC WebAppData sinks must fire');
    assert.deepEqual(
      pyBad.findings.map((f) => ({ id: f.id, sink: f.sink })),
      [
        { id: 'hardcoded-crypto-key', sink: 'hmac.new' },
        { id: 'hardcoded-crypto-key', sink: 'hmac.new' },
        { id: 'hardcoded-crypto-key', sink: 'jwt.encode' },
        { id: 'hardcoded-crypto-key', sink: 'AES.new' },
      ],
    );
  });
});
