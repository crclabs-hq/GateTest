'use strict';

// CWE-321: a hard-coded cryptographic key. One FIRE and one QUIET per sink,
// in JS/TS and Python, plus the shadowing and path controls.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const { analyzeJsCryptoKeys } = require('../src/core/ast-crypto-keys');
const { analyzePythonCryptoKeys } = require('../src/core/ast-crypto-keys-python');
const SecurityModule = require('../src/modules/security');

const js = (code, file = 'src/app.js') => analyzeJsCryptoKeys(code, file);
const py = (code) => analyzePythonCryptoKeys(code);
const sinks = (r) => r.findings.map((f) => f.sink);

describe('hardcoded-crypto-key JS: createCipheriv / createDecipheriv', () => {
  // control-pair: security:hardcoded-crypto-key
  it('FIRES on a hex Buffer literal and on a const bound to a string', () => {
    assert.deepStrictEqual(sinks(js("const c = require('crypto');\nconst k = Buffer.from('00112233445566778899aabbccddeeff', 'hex');\nc.createCipheriv('aes-128-cbc', k, iv);")), ['createCipheriv']);
    assert.deepStrictEqual(sinks(js("import { createDecipheriv } from 'crypto';\nconst KEY = 'abcdefghijklmnopqrstuvwxyz012345';\ncreateDecipheriv('aes-256-cbc', KEY, iv);")), ['createDecipheriv']);
  });
  it('QUIET on randomBytes, process.env, a parameter and a file read', () => {
    const quiet = [
      "crypto.createCipheriv('aes-256-gcm', crypto.randomBytes(32), iv);",
      "crypto.createCipheriv('aes-256-gcm', Buffer.from(process.env.ENC_KEY, 'hex'), iv);",
      "function enc(key, iv) { return crypto.createCipheriv('aes-256-gcm', key, iv); }",
      "crypto.createCipheriv('aes-256-gcm', fs.readFileSync('/run/secrets/k'), iv);",
    ];
    for (const q of quiet) assert.deepStrictEqual(js(q).findings, [], q);
  });
});

describe('hardcoded-crypto-key JS: createHmac', () => {
  it('FIRES on a literal secret and on a const', () => {
    assert.deepStrictEqual(sinks(js("crypto.createHmac('sha256', 'topsecret').update(x).digest('hex');")), ['createHmac']);
    assert.deepStrictEqual(sinks(js("const S = `s3cr3t-signing-key`;\ncrypto.createHmac('sha1', S);")), ['createHmac']);
  });
  it('QUIET on an env secret, a vault call and a shadowing parameter', () => {
    assert.deepStrictEqual(js("crypto.createHmac('sha256', process.env.HMAC_SECRET);").findings, []);
    assert.deepStrictEqual(js("const k = await vault.read('hmac');\ncrypto.createHmac('sha256', k.data);").findings, []);
    // the outer const is shadowed by the parameter: not the literal
    assert.deepStrictEqual(js("const key = 'literal-key';\nfunction sign(key, m) { return crypto.createHmac('sha256', key).update(m); }").findings, []);
  });
  it('FIRES for the nearest real shape the shadow exemption could hide (inner use of the outer const)', () => {
    assert.deepStrictEqual(sinks(js("const key = 'literal-key';\nfunction sign(m) { return crypto.createHmac('sha256', key).update(m); }")), ['createHmac']);
  });
});

describe('hardcoded-crypto-key JS: jwt.sign / jwt.verify', () => {
  it('FIRES on a literal secret for sign and verify', () => {
    assert.deepStrictEqual(sinks(js("const jwt = require('jsonwebtoken');\njwt.sign({ id: 1 }, 'shhhhh');")), ['jwt.sign']);
    assert.deepStrictEqual(sinks(js("import jsonwebtoken from 'jsonwebtoken';\nconst SECRET = 'abc123';\njsonwebtoken.verify(tok, SECRET);")), ['jwt.verify']);
  });
  it('QUIET on an env secret and on a PEM public verification key', () => {
    assert.deepStrictEqual(js("const jwt = require('jsonwebtoken');\njwt.sign({ id: 1 }, process.env.JWT_SECRET);").findings, []);
    assert.deepStrictEqual(js("const jwt = require('jsonwebtoken');\njwt.verify(t, '-----BEGIN PUBLIC KEY-----\\nMIIB\\n-----END PUBLIC KEY-----');").findings, []);
  });
  it('QUIET on an unrelated .sign (a signer object, not the jwt module)', () => {
    assert.deepStrictEqual(js("const signer = makeSigner();\nsigner.sign(payload, 'literal');").findings, []);
  });
});

describe('hardcoded-crypto-key JS: crypto.subtle.importKey raw', () => {
  it('FIRES on a raw literal key', () => {
    assert.deepStrictEqual(sinks(js("await crypto.subtle.importKey('raw', new TextEncoder().encode('0123456789abcdef'), 'AES-GCM', false, ['encrypt']);")), ['subtle.importKey']);
  });
  it('QUIET on a generated key and on a non-raw format', () => {
    assert.deepStrictEqual(js("await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'AES-GCM', false, ['encrypt']);").findings, []);
    assert.deepStrictEqual(js("await crypto.subtle.importKey('jwk', 'abc', 'AES-GCM', false, ['encrypt']);").findings, []);
  });
});

describe('hardcoded-crypto-key JS: CryptoJS', () => {
  it('FIRES on AES.encrypt and HmacSHA256 with a literal key', () => {
    assert.deepStrictEqual(sinks(js("const CryptoJS = require('crypto-js');\nCryptoJS.AES.encrypt(msg, 'my-secret-key');")), ['CryptoJS.AES.encrypt']);
    assert.deepStrictEqual(sinks(js("import CryptoJS from 'crypto-js';\nCryptoJS.HmacSHA256(msg, 'k3y');")), ['CryptoJS.HmacSHA256']);
  });
  it('QUIET on an env key and a key derived at runtime', () => {
    assert.deepStrictEqual(js("CryptoJS.AES.encrypt(msg, process.env.AES_KEY);").findings, []);
    assert.deepStrictEqual(js("CryptoJS.AES.decrypt(blob, CryptoJS.PBKDF2(pw, salt, { keySize: 8 }));").findings, []);
  });
});

describe('hardcoded-crypto-key JS: TypeScript and parse failure', () => {
  it('FIRES in a .ts file with types around the literal', () => {
    const r = js("const KEY: string = 'abcdefghijklmnopqrstuvwxyz012345';\nexport function f(iv: Buffer): void { crypto.createCipheriv('aes-256-cbc', KEY, iv); }", 'src/enc.ts');
    assert.deepStrictEqual(sinks(r), ['createCipheriv']);
    assert.strictEqual(r.findings[0].line, 2);
  });
  it('says NOT CHECKED (ok false) for a file that cannot be parsed, never a clean pass', () => {
    assert.strictEqual(js("crypto.createHmac('sha256', 'k' ;;; {{", 'src/broken.js').ok, false);
  });
});

describe('hardcoded-crypto-key Python', () => {
  // control-pair: security:hardcoded-crypto-key
  it('FIRES on AES.new with a bytes literal and a module constant', () => {
    assert.deepStrictEqual(sinks(py("from Crypto.Cipher import AES\ncipher = AES.new(b'0123456789abcdef', AES.MODE_CBC, iv)")), ['AES.new']);
    assert.deepStrictEqual(sinks(py("KEY = b'0123456789abcdef'\ndef enc(d):\n    return AES.new(KEY, AES.MODE_GCM)")), ['AES.new']);
  });
  it('QUIET on AES.new with os.environ, secrets.token_bytes and a parameter', () => {
    assert.deepStrictEqual(py("cipher = AES.new(os.environ['AES_KEY'].encode(), AES.MODE_CBC, iv)").findings, []);
    assert.deepStrictEqual(py("cipher = AES.new(secrets.token_bytes(32), AES.MODE_GCM)").findings, []);
    assert.deepStrictEqual(py("KEY = b'0123456789abcdef'\ndef enc(KEY, d):\n    return AES.new(KEY, AES.MODE_GCM)").findings, []);
  });
  it('FIRES on hmac.new, QUIET when the key is getenv', () => {
    assert.deepStrictEqual(sinks(py("import hmac\nh = hmac.new(b'supersecret', msg, hashlib.sha256)")), ['hmac.new']);
    assert.deepStrictEqual(py("h = hmac.new(os.getenv('HMAC_KEY').encode(), msg, hashlib.sha256)").findings, []);
  });
  it('FIRES on jwt.encode / jwt.decode with a literal, QUIET with an env key', () => {
    assert.deepStrictEqual(sinks(py("import jwt\ntok = jwt.encode({'a': 1}, 'secret', algorithm='HS256')")), ['jwt.encode']);
    assert.deepStrictEqual(sinks(py("data = jwt.decode(tok, key='secret', algorithms=['HS256'])")), ['jwt.decode']);
    assert.deepStrictEqual(py("tok = jwt.encode({'a': 1}, os.environ['JWT_KEY'], algorithm='HS256')").findings, []);
  });
  it('FIRES on Fernet with a literal, QUIET on Fernet(generate_key()) and a getenv key', () => {
    assert.deepStrictEqual(sinks(py("from cryptography.fernet import Fernet\nf = Fernet(b'ZmRzZmRzZmRzZmRzZmRzZmRzZmRzZmRzZmRzZmRzZmQ=')")), ['Fernet']);
    assert.deepStrictEqual(py("f = Fernet(Fernet.generate_key())").findings, []);
    assert.deepStrictEqual(py("f = Fernet(os.getenv('FERNET_KEY'))").findings, []);
  });
  it('QUIET on an env-or-default fallback and a reassigned name', () => {
    assert.deepStrictEqual(py("K = os.getenv('K') or b'dev'\nh = hmac.new(K, m, 'sha256')").findings, []);
    assert.deepStrictEqual(py("k = b'lit'\nk = load_key()\nh = hmac.new(k, m, 'sha256')").findings, []);
  });
});

describe('hardcoded-crypto-key through the security module', () => {
  async function run(files) {
    const root = makeTempDir('gt-crypto-key-');
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    const result = { checks, addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) };
    await new SecurityModule().run(result, { projectRoot: root });
    return checks.filter((c) => c.name.startsWith('security:hardcoded-crypto-key') && c.passed === false);
  }
  it('FIRES in application code and is QUIET in a test path and with the inline marker', async () => {
    const code = "const crypto = require('crypto');\nfunction h(m) { return crypto.createHmac('sha256', 'topsecret').update(m).digest('hex'); }\n";
    const hits = await run({ 'src/sign.js': code, 'test/sign.test.js': code, 'src/marked.js': code.replace("'topsecret')", "'topsecret') // gatetest-pattern-ok") });
    assert.deepStrictEqual(hits.map((h) => h.file), ['src/sign.js']);
    assert.strictEqual(hits[0].line, 2);
    assert.strictEqual(hits[0].severity, 'error');
  });
  it('does not double-report a jwt secret the existing jwt rule already reported', async () => {
    const hits = await run({ 'src/auth.js': "const jwt = require('jsonwebtoken');\nfunction t(u) { return jwt.sign({ id: u }, 'shhhhh'); }\n" });
    assert.deepStrictEqual(hits, []);
  });
});

describe('hardcoded-crypto-key: public verification material is never a secret (resolved through a const)', () => {
  const PEM = "const PUB = '-----BEGIN PUBLIC KEY-----\\nMIIBIjANBgkq\\n-----END PUBLIC KEY-----';\n";
  const HEAD = "const jwt = require('jsonwebtoken');\n";
  it('QUIET on jwt.verify with a const PEM public key, a certificate, and ssh-rsa / ssh-ed25519 keys', () => {
    assert.deepStrictEqual(js(`${HEAD}${PEM}jwt.verify(t, PUB);`).findings, []);
    assert.deepStrictEqual(js(`${HEAD}const C = '-----BEGIN CERTIFICATE-----\\nMIIC\\n-----END CERTIFICATE-----';\njwt.verify(t, C);`).findings, []);
    assert.deepStrictEqual(js(`${HEAD}const K = 'ssh-rsa AAAAB3NzaC1yc2E user@host';\njwt.verify(t, K);`).findings, []);
    assert.deepStrictEqual(js(`${HEAD}const K = \`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 user@host\`;\njwt.verify(t, K);`).findings, []);
    assert.deepStrictEqual(js(`${HEAD}const K = Buffer.from('-----BEGIN PUBLIC KEY-----\\nMIIB\\n-----END PUBLIC KEY-----');\njwt.verify(t, K);`).findings, []);
  });
  it('QUIET on crypto.verify, createVerify().verify and subtle.importKey spki with public material', () => {
    assert.deepStrictEqual(js(`${PEM}crypto.verify(null, data, PUB, sig);`).findings, []);
    assert.deepStrictEqual(js(`${PEM}crypto.createVerify('SHA256').update(d).verify(PUB, sig);`).findings, []);
    assert.deepStrictEqual(js("await crypto.subtle.importKey('spki', new TextEncoder().encode('MIIBIjANBgkq'), { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify']);").findings, []);
  });
  it('FIRES on the nearest real shapes: a literal HS secret to verify, a private PEM to verify, public material on the sign side', () => {
    assert.deepStrictEqual(sinks(js(`${HEAD}const S = 'shhhh';\njwt.verify(t, S);`)), ['jwt.verify']);
    assert.deepStrictEqual(sinks(js(`${HEAD}const P = '-----BEGIN RSA PRIVATE KEY-----\\nMIIC\\n-----END RSA PRIVATE KEY-----';\njwt.verify(t, P);`)), ['jwt.verify']);
    assert.deepStrictEqual(sinks(js(`${HEAD}${PEM}jwt.sign({ a: 1 }, PUB);`)), ['jwt.sign']);
  });
  it('Python: QUIET on jwt.decode with a const public key, FIRES on a literal HS secret', () => {
    assert.deepStrictEqual(py("PUB = '''-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----'''\ndata = jwt.decode(tok, PUB, algorithms=['RS256'])").findings, []);
    assert.deepStrictEqual(py("K = 'ssh-rsa AAAAB3NzaC1yc2E user@host'\ndata = jwt.decode(tok, K, algorithms=['RS256'])").findings, []);
    assert.deepStrictEqual(sinks(py("S = 'shhhh'\ndata = jwt.decode(tok, S, algorithms=['HS256'])")), ['jwt.decode']);
  });
});

describe('hardcoded-crypto-key: example files carry placeholders, application code does not', () => {
  async function runFiles(files) {
    const root = makeTempDir('gt-crypto-key-ex-');
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    const result = { checks, addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) };
    await new SecurityModule().run(result, { projectRoot: root });
    return checks.filter((c) => c.name.startsWith('security:hardcoded-crypto-key:') && c.passed === false).map((c) => c.file).sort();
  }
  it('QUIET on the changeme placeholder in example files and example directories, FIRES in application code', async () => {
    const code = "const crypto = require('crypto');\nexports.h = (m) => crypto.createHmac('sha256', 'changeme').update(m).digest('hex');\n";
    const hits = await runFiles({
      'config.example.js': code, 'settings.sample.js': code, 'examples/server.js': code, 'src/app.js': code,
    });
    assert.deepStrictEqual(hits, ['src/app.js']);
  });
  it('QUIET on key material from a vault call, randomBytes and a file read (module level)', async () => {
    const hits = await runFiles({
      'src/ok.js': [
        "const crypto = require('crypto');",
        "const fs = require('fs');",
        "const a = crypto.createHmac('sha256', await kms.getSecret('hmac'));",
        "const b = crypto.createCipheriv('aes-256-gcm', crypto.randomBytes(32), iv);",
        "const c = crypto.createHmac('sha256', fs.readFileSync('/run/secrets/hmac'));",
        '',
      ].join('\n'),
    });
    assert.deepStrictEqual(hits, []);
  });
});
