// GT-F.235 / KI 184: the three recall gaps of weak-integrity-hash. Each
// positive has its safe idiom beside it (Doctrine 3), through the real module.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

const root = makeTempDir('gt-weak-integrity-gaps-');
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

async function findings(source) {
  const dir = path.join(root, `p${n++}`);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(dir, 'src', 'x.js'), source);
  const mod = new SecurityModule();
  mod._checkDependencies = () => {};
  const checks = [];
  await mod.run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: dir });
  return checks.filter((c) => !c.passed && /^security:weak-(integrity|password)-hash/.test(c.name));
}
const integrity = async (s) => (await findings(s)).filter((c) => c.name.startsWith('security:weak-integrity-hash'));

describe('gap 1: a multi-line WebCrypto signature object is read as one object', () => {
  it('RSASSA-PKCS1-v1_5 with SHA-1 across lines fires (either key order); ECDSA SHA-256 stays quiet', async () => {
    const a = "async function f(k, s, d) {\n  return crypto.subtle.verify(\n    {\n      name: 'RSASSA-PKCS1-v1_5',\n      saltLength: 0,\n      label: 'a',\n      extra: 1,\n      more: 2,\n      hash: 'SHA-1',\n    },\n    k, s, d);\n}\n";
    const b = "async function f(k, s, d) {\n  return crypto.subtle.verify(\n    {\n      hash: { name: 'SHA-1' },\n      name: 'RSA-PSS',\n    },\n    k, s, d);\n}\n";
    const ok = a.replace('RSASSA-PKCS1-v1_5', 'ECDSA').replace('SHA-1', 'SHA-256');
    assert.equal((await integrity(a)).length, 1);
    assert.equal((await integrity(b)).length, 1);
    assert.deepStrictEqual(await integrity(ok), []);
  });
  it('a multi-line HMAC SHA-1 object stays quiet', async () => {
    const src = "async function f(raw) {\n  return crypto.subtle.importKey('raw', raw, {\n    name: 'HMAC',\n    length: 160,\n    hash: 'SHA-1',\n  }, false, ['sign']);\n}\n";
    assert.deepStrictEqual(await integrity(src), []);
  });
  it('an ECDSA SHA-256 object followed by an unrelated object with SHA-1 does not bleed', async () => {
    const src = "async function f(k, d) {\n  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, d);\n  const legacy = {\n    label: 'old',\n    hash: 'SHA-1',\n  };\n  return [sig, legacy];\n}\n";
    assert.deepStrictEqual(await integrity(src), []);
  });
});

describe('gap 2: one shared credential skip, each line reported once by one rule', () => {
  it('an aliased sha1 password hash is reported once, by the integrity rule at warning', async () => {
    const src = "const crypto = require('crypto');\nconst ALG = 'sha1';\nfunction hashPassword(pw) { return crypto.createHash(ALG).update(pw).digest('hex'); }\n";
    const all = await findings(src);
    assert.equal(all.length, 1);
    assert.ok(all[0].name.startsWith('security:weak-integrity-hash'));
    assert.equal(all[0].severity, 'warning');
  });
  it('a literal createHash(sha1) of a password stays with the credential rule at error', async () => {
    const all = await findings("const crypto = require('crypto');\nfunction hashPassword(password) { return crypto.createHash('sha1').update(password).digest('hex'); }\n");
    assert.equal(all.length, 1);
    assert.ok(all[0].name.startsWith('security:weak-password-hash'));
    assert.equal(all[0].severity, 'error');
  });
  it('subtle.digest(SHA-1) of a password is reported once; for an integrity check once, by the integrity rule', async () => {
    const pw = await findings("async function hashPassword(pw) { return crypto.subtle.digest('SHA-1', pw); }\n");
    assert.equal(pw.length, 1);
    assert.ok(pw[0].name.startsWith('security:weak-integrity-hash'));
    assert.equal(pw[0].severity, 'warning');
    const integ = await findings("async function integrityOf(buf) { return crypto.subtle.digest('SHA-1', buf); }\n");
    assert.equal(integ.length, 1);
    assert.ok(integ[0].name.startsWith('security:weak-integrity-hash'));
  });
  it('createHash(ALGO) over a secret in verifySignature is reported by exactly one rule', async () => {
    const src = "const crypto = require('crypto');\nconst ALGO = 'sha1';\nfunction verifySignature(secret, msg, sig) {\n  return crypto.createHash(ALGO).update(secret + msg).digest('hex') === sig;\n}\n";
    const all = await findings(src);
    assert.equal(all.length, 1);
    assert.ok(all[0].name.startsWith('security:weak-integrity-hash'));
    assert.equal(all[0].severity, 'warning');
  });
  it('subtle.digest(SHA-1, secretKey + msg) is reported by exactly one rule', async () => {
    const src = "async function sign(secretKey, msg) { return crypto.subtle.digest('SHA-1', secretKey + msg); }\n";
    const all = await findings(src);
    assert.equal(all.length, 1);
    assert.ok(all[0].name.startsWith('security:weak-integrity-hash'));
    assert.equal(all[0].severity, 'warning');
  });
  it('an aliased sha256 password hash stays quiet', async () => {
    const src = "const crypto = require('crypto');\nconst ALG = 'sha256';\nfunction hashPassword(pw) { return crypto.createHash(ALG).update(pw).digest('hex'); }\n";
    assert.deepStrictEqual(await findings(src), []);
  });
});

describe('gap 3 (corrected): change detection is not security use', () => {
  it('a hasChanged compare of two md5 digests stays quiet; the same md5 against a received signature fires', async () => {
    const quiet = "const crypto = require('crypto');\nfunction hasChanged(a, b) {\n  return crypto.createHash('md5').update(a).digest('hex') !== crypto.createHash('md5').update(b).digest('hex');\n}\n";
    const quiet2 = "const crypto = require('crypto');\nfunction contentUnchanged(a, prev) {\n  const d = crypto.createHash('md5').update(a).digest('hex');\n  return d === prev;\n}\n";
    const pos = "const crypto = require('crypto');\nfunction check(body, signature) {\n  const d = crypto.createHash('md5').update(body).digest('hex');\n  return d === signature;\n}\n";
    assert.deepStrictEqual(await integrity(quiet), []);
    assert.deepStrictEqual(await integrity(quiet2), []);
    assert.equal((await integrity(pos)).length, 1);
  });
});

describe('review B2: a compare against a signature outranks change-detection words', () => {
  const md5Helper = "const crypto = require('crypto');\nconst md5 = (x) => crypto.createHash('md5').update(x).digest('hex');\n";
  it('isModifiedSignature, a stray dirty flag and an isModified parameter still fire', async () => {
    const a = md5Helper + 'function isModifiedSignature(body, signature) { const d = md5(body); return d === signature; }\n';
    const b = "const crypto = require('crypto');\nfunction verifySignature(body, sig) {\n  const dirty = false;\n  const d = crypto.createHash('md5').update(body).digest('hex');\n  return d === sig;\n}\n";
    const c = "const crypto = require('crypto');\nfunction check(body, signature, isModified) {\n  const d = crypto.createHash('md5').update(body).digest('hex');\n  return d === signature;\n}\n";
    for (const src of [a, b, c]) {
      const r = await integrity(src);
      assert.equal(r.length, 1, src);
      assert.equal(r[0].severity, 'warning');
    }
  });
  it('hasChanged over two md5 digests stays quiet, both digest shapes', async () => {
    const x = "const crypto = require('crypto');\nfunction hasChanged(a, b) { return crypto.createHash('md5').update(a).digest('hex') !== crypto.createHash('md5').update(b).digest('hex'); }\n";
    const y = "const crypto = require('crypto');\nfunction hasChanged(a, b) {\n  const md5 = (v) => crypto.createHash('md5').update(v).digest('hex');\n  return md5(a) !== md5(b);\n}\n";
    assert.deepStrictEqual(await findings(x), []);
    assert.deepStrictEqual(await findings(y), []);
  });
});

describe('review B1: the WebCrypto name check reads only the hash object', () => {
  it('a neighbouring ECDSA object on the same line does not make an AES-GCM SHA-1 object fire; the same object with RSA-PSS does', async () => {
    const quiet = "async function f(k, d) {\n  const o = [{ name: 'ECDSA', namedCurve: 'P-256' }, { name: 'AES-GCM', hash: 'SHA-1' }];\n  return crypto.subtle.sign(o[0], k, d);\n}\n";
    const loud = quiet.replace('AES-GCM', 'RSA-PSS');
    assert.deepStrictEqual(await integrity(quiet), []);
    assert.equal((await integrity(loud)).length, 1);
  });
});

describe('review: token and salt near a non-credential digest stay quiet', () => {
  it('a cache key built from a pagination token (sha1) is not a credential hash', async () => {
    const src = "const crypto = require('crypto');\nfunction pageKey(url, token) {\n  const key = crypto.createHash('sha1').update(url).digest('hex');\n  return { key, token };\n}\n";
    assert.deepStrictEqual(await findings(src), []);
  });
  it('a salted md5 file checksum for a download is not a credential hash', async () => {
    const src = "const crypto = require('crypto');\nfunction fileTag(buf, salt) {\n  return crypto.createHash('md5').update(buf).digest('hex') + salt;\n}\n";
    assert.deepStrictEqual(await findings(src), []);
  });
});

describe('ruling: token or salt as the hashed operand is a warning; the password word keeps the error', () => {
  it('createHash(sha1).update(token) is one weak-integrity-hash warning', async () => {
    const all = await findings("const crypto = require('crypto');\nfunction h(token) {\n  return crypto.createHash('sha1').update(token).digest('hex');\n}\n");
    assert.equal(all.length, 1);
    assert.ok(all[0].name.startsWith('security:weak-integrity-hash'));
    assert.equal(all[0].severity, 'warning');
  });
  it('a sha1(token) helper call is one weak-integrity-hash warning', async () => {
    const all = await findings("const crypto = require('crypto');\nconst sha1 = (x) => crypto.createHash('sha1').update(x).digest('hex');\nfunction h(token) { return sha1(token); }\n");
    assert.equal(all.length, 1);
    assert.ok(all[0].name.startsWith('security:weak-integrity-hash'));
    assert.equal(all[0].severity, 'warning');
  });
  it('md5(salt + password) stays an error from the credential rule', async () => {
    const all = await findings("const crypto = require('crypto');\nconst md5 = (x) => crypto.createHash('md5').update(x).digest('hex');\nfunction hashPw(password, salt) { return md5(salt + password); }\n");
    assert.equal(all.length, 1);
    assert.ok(all[0].name.startsWith('security:weak-password-hash'));
    assert.equal(all[0].severity, 'error');
  });
});

describe('ruling: expected* operands, etag-like stay quiet and signature-like still fire', () => {
  const body = (operand) => "const crypto = require('crypto');\nfunction hasChanged(body, " + operand + ") {\n  const d = crypto.createHash('md5').update(body).digest('hex');\n  return d === " + operand + ";\n}\n";
  it('hasChanged(body, expectedEtag | expectedCacheKey | expectedFingerprint) is quiet', async () => {
    for (const o of ['expectedEtag', 'expectedCacheKey', 'expectedFingerprint']) assert.deepStrictEqual(await findings(body(o)), [], o);
  });
  it('hasChanged(body, expectedSig | expectedMac | expectedHash) still fires once at warning', async () => {
    for (const o of ['expectedSig', 'expectedMac', 'expectedHash']) {
      const r = await integrity(body(o));
      assert.equal(r.length, 1, o);
      assert.equal(r[0].severity, 'warning');
    }
  });
});

describe('ruling: token or salt as ANY operand inside the hashed argument warns', () => {
  const pre = "const crypto = require('crypto');\n";
  const cases = {
    'update(url + token)': pre + 'function k(url, token) {\n  return crypto.createHash(\'sha1\').update(url + token).digest(\'hex\');\n}\n',
    'update(salt + x)': pre + 'function k(salt, x) {\n  return crypto.createHash(\'md5\').update(salt + x).digest(\'hex\');\n}\n',
    'md5(salt + data)': pre + "const md5 = (v) => crypto.createHash('md5').update(v).digest('hex');\nfunction k(salt, data) { return md5(salt + data); }\n",
    "subtle.digest('SHA-1', token + msg)": "async function k(token, msg) { return crypto.subtle.digest('SHA-1', token + msg); }\n",
  };
  for (const [name, src] of Object.entries(cases)) {
    it(name + ' is one weak-integrity-hash warning', async () => {
      const all = await findings(src);
      assert.equal(all.length, 1);
      assert.ok(all[0].name.startsWith('security:weak-integrity-hash'));
      assert.equal(all[0].severity, 'warning');
    });
  }
});
