// KI 183: MD5 / SHA-1 used for a signature or integrity decision, not only for
// a credential. Every positive has its safe idiom beside it (Doctrine 3).
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

const root = makeTempDir('gt-weak-integrity-');
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

async function ruleIds(source) {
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
const fires = async (src) => (await ruleIds(src)).filter((c) => c.name.startsWith('security:weak-integrity-hash'));

describe('weak-integrity-hash: signature / integrity decisions fire', () => {
  it('sha1 compared to a provided signature fires; the same sha1 as an ETag stays quiet', async () => {
    const pos = "const crypto = require('crypto');\nfunction check(body, sig) {\n  const d = crypto.createHash('sha1').update(body).digest('hex');\n  return d === sig;\n}\n";
    const neg = "const crypto = require('crypto');\nfunction etagFor(body) {\n  const etag = crypto.createHash('sha1').update(body).digest('hex');\n  return etag;\n}\n";
    const f = await fires(pos);
    assert.equal(f.length, 1);
    assert.equal(f[0].severity, 'warning');
    assert.deepStrictEqual(await fires(neg), []);
  });
  it('md5(secret + msg) hand-rolled MAC fires; md5 gravatar stays quiet', async () => {
    const pos = "const crypto = require('crypto');\nfunction tag(msg) {\n  return crypto.createHash('md5').update(signingKey + msg).digest('hex');\n}\n";
    const neg = "const crypto = require('crypto');\nfunction gravatar(email) {\n  return 'https://g/' + crypto.createHash('md5').update(email.trim()).digest('hex');\n}\n";
    assert.equal((await fires(pos)).length, 1);
    assert.deepStrictEqual(await fires(neg), []);
  });
  it('const ALG = sha1 used for verify fires; the same const for a cache key stays quiet', async () => {
    const pos = "const crypto = require('crypto');\nconst ALG = 'sha1';\nfunction verifyBody(b) { return crypto.createHash(ALG).update(b).digest('hex'); }\n";
    const neg = "const crypto = require('crypto');\nconst ALG = 'sha1';\nfunction cacheKey(b) { return crypto.createHash(ALG).update(b).digest('hex'); }\n";
    assert.equal((await fires(pos)).length, 1);
    assert.deepStrictEqual(await fires(neg), []);
  });
  it('a let that is reassigned is not resolved (control)', async () => {
    const src = "const crypto = require('crypto');\nlet ALG = 'sha1';\nALG = 'sha256';\nfunction verifyBody(b) { return crypto.createHash(ALG).update(b).digest('hex'); }\n";
    assert.deepStrictEqual(await fires(src), []);
  });
  it('WebCrypto subtle.digest SHA-1 for an integrity check fires; SHA-256 stays quiet', async () => {
    const pos = "async function integrityOf(buf) { return crypto.subtle.digest('SHA-1', buf); }\n";
    const neg = "async function integrityOf(buf) { return crypto.subtle.digest('SHA-256', buf); }\n";
    assert.equal((await fires(pos)).length, 1);
    assert.deepStrictEqual(await fires(neg), []);
  });
  it('WebCrypto SHA-1 in a verify call fires; SHA-256 and HMAC-SHA-1 stay quiet', async () => {
    const pos = "async function f(k, s, d) {\n  return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-1' } }, k, s, d);\n}\n";
    const neg256 = pos.replace('SHA-1', 'SHA-256');
    const hmac = "async function f(raw) {\n  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);\n}\n";
    assert.equal((await fires(pos)).length, 1);
    assert.deepStrictEqual(await fires(neg256), []);
    assert.deepStrictEqual(await fires(hmac), []);
  });
});

describe('weak-integrity-hash: idioms that must stay quiet', () => {
  it('createHmac with sha1 or md5 (real HMAC, TOTP) is not reported', async () => {
    const src = "const crypto = require('crypto');\nfunction verifySignature(k, m) { return crypto.createHmac('sha1', k).update(m).digest('hex'); }\nfunction totp(k, c) { return crypto.createHmac('sha1', k).update(c).digest(); }\n";
    assert.deepStrictEqual(await fires(src), []);
  });
  it('a match inside a comment or a string is not reported', async () => {
    const src = "// verify: crypto.createHash('sha1').update(body).digest('hex') === sig\nconst DOC = \"verifyBody uses createHash('md5').update(b).digest('hex') === sig\";\nmodule.exports = { DOC };\n";
    assert.deepStrictEqual(await fires(src), []);
  });
  it('sha256 compared to a signature stays quiet', async () => {
    const src = "const crypto = require('crypto');\nfunction check(body, sig) {\n  const d = crypto.createHash('sha256').update(body).digest('hex');\n  return d === sig;\n}\n";
    assert.deepStrictEqual(await fires(src), []);
  });
  it('a hashed password is the credential rule\'s, not reported twice', async () => {
    const src = "const crypto = require('crypto');\nfunction hashPassword(pw) { return crypto.createHash('md5').update(pw).digest('hex'); }\n";
    const all = await ruleIds(src);
    assert.equal(all.filter((c) => c.name.startsWith('security:weak-password-hash')).length, 1);
    assert.equal(all.filter((c) => c.name.startsWith('security:weak-integrity-hash')).length, 0);
  });
});
