// =============================================================================
// security: holdout false positives (2026-11-24), each with its control pair
// =============================================================================
// 20 public repos the engine had never seen. These rules fired on code that is
// safe; the FIRES control beside each fix is the nearest real defect the
// exemption could hide.
// =============================================================================
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-sec-holdout-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function write(rel, body) {
  const f = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
}
async function run(files, { git = false } = {}) {
  for (const e of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, e), { recursive: true, force: true });
  write('package.json', '{"name":"t","version":"1.0.0"}\n');
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  if (git) {
    const g = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'ignore' });
    g('init', '-q');
    g('add', '-A', '-f');
  }
  const checks = [];
  const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); }, addInfo() {} };
  await new SecurityModule().run(result, { projectRoot: tmp });
  return checks.filter((c) => !c.passed);
}
const named = (cs, prefix) => cs.filter((c) => c.name.startsWith(prefix));

describe('security:open redirect risk — a target that is same-origin by construction', () => {
  const APP = `const isSafeRedirect = (url) => /^\\/[a-zA-Z0-9/_-]*$/.test(url);
app.use((req, res, next) => {
  const returnTo = req.originalUrl;
  if (isSafeRedirect(returnTo)) {
    req.session.returnTo = returnTo;
  } else {
    req.session.returnTo = '/';
  }
  next();
});
`;
  it('quiet: req.session.returnTo written only under a same-file guard, read in another file', async () => {
    const cs = await run({ 'app.js': APP, 'controllers/user.js': "exports.login = (req, res) => { res.redirect(req.session.returnTo || '/'); };\n" });
    assert.strictEqual(named(cs, 'security:open redirect risk').length, 0);
  });
  it('quiet: req.originalUrl, and a read-only destructure of the session', async () => {
    const cs = await run({ 'a.js': "app.get('/x', (req, res) => { res.redirect(req.originalUrl); });\n" });
    assert.strictEqual(named(cs, 'security:open redirect risk').length, 0);
  });
  it('FIRES: the Referer header is attacker-influenced, not same-origin', async () => {
    const cs = await run({ 'a.js': "app.get('/y', (req, res) => { res.redirect(req.get('Referer') || '/'); });\napp.get('/z', (req, res) => { res.redirect(req.headers.referer); });\n" });
    assert.strictEqual(named(cs, 'security:open redirect risk').length, 2);
  });
  it('FIRES: a session write the scanner cannot read (Object.assign, alias, spread, dynamic key)', async () => {
    const reads = "exports.login = (req, res) => { res.redirect(req.session.rt || '/'); };\n";
    const writers = {
      assign: "app.get('/a', (req, res) => { Object.assign(req.session, { rt: req.query.next }); res.send('x'); });\n",
      destructure: "app.get('/a', (req, res) => { const { session } = req; session.rt = req.query.next; res.send('x'); });\n",
      alias: "app.get('/a', (req, res) => { const s = req.session; s.rt = req.query.next; res.send('x'); });\n",
      spread: "app.get('/a', (req, res) => { req.session = { ...req.session, rt: req.query.next }; res.send('x'); });\n",
      dynamic: "app.get('/a', (req, res) => { req.session[req.query.k] = req.query.next; res.send('x'); });\n",
    };
    for (const [k, w] of Object.entries(writers)) {
      const cs = await run({ 'app.js': APP.replace(/returnTo/g, 'rt'), 'w.js': w, 'r.js': reads });
      assert.ok(named(cs, 'security:open redirect risk').length >= 1, k);
    }
  });
  it('FIRES: res.redirect(req.query.next) is still an open redirect', async () => {
    const cs = await run({ 'a.js': "app.get('/x', (req, res) => { res.redirect(req.query.next); });\n" });
    assert.strictEqual(named(cs, 'security:open redirect risk').length, 1);
  });
  it('FIRES: a session property that ONE place fills from the query string', async () => {
    const cs = await run({
      'app.js': APP,
      'routes.js': "app.get('/l', (req, res) => { req.session.returnTo = req.query.next; res.send('x'); });\nexports.login = (req, res) => { res.redirect(req.session.returnTo || '/'); };\n",
    });
    assert.ok(named(cs, 'security:open redirect risk').length >= 1);
  });
  it('FIRES: a guard that is not defined in the file, and a value on the else branch', async () => {
    const cs = await run({
      'app.js': "const returnTo = req.query.next;\nif (isSafeRedirect(returnTo)) {\n  req.session.returnTo = returnTo;\n} else {\n  req.session.returnTo = returnTo;\n}\nres.redirect(req.session.returnTo || '/');\n",
    });
    assert.ok(named(cs, 'security:open redirect risk').length >= 1);
  });
  it('FIRES: req.originalUrl joined with query input', async () => {
    const cs = await run({ 'a.js': "app.get('/x', (req, res) => { res.redirect(req.originalUrl + req.query.next); });\n" });
    assert.strictEqual(named(cs, 'security:open redirect risk').length, 1);
  });
});

describe('security:secret — error codes, seed values, comments, vectors, doc examples', () => {
  it('quiet: an error code or enum of the slot\'s own name', async () => {
    const src = "throw this.invalid({\n  status: 422,\n  errors: {\n    password: 'incorrectPassword',\n    oldPassword: 'missingOldPassword',\n  },\n});\nconst m = cond ? {\n  email: 'incorrectEmailOrPassword',\n  password: 'incorrectEmailOrPassword',\n} : {};\nconst tokenTypes = {\n  RESET_PASSWORD: 'resetPassword',\n};\n";
    assert.strictEqual(named(await run({ 'src/auth.service.ts': src }), 'security:secret:').length, 0);
  });
  it('FIRES: weak literal passwords that merely look like words or digits', async () => {
    for (const src of ["const c = { password: '12345678' };\n", "const c = { password: 'adminPassword' };\n", "const c = { token: 'bearerToken' };\n", "const c = { secret: '1234567890' };\n", "const c = {\n  password: 'adminPassword',\n  email: 'x@y.z',\n};\n"]) {
      assert.strictEqual(named(await run({ 'src/x.ts': src }), 'security:secret:').length, 1, src);
    }
  });
  it('FIRES: digits, symbols and vendor shapes are not error codes', async () => {
    for (const src of ["const c = { password: 'secretpass1' };\n", "const apiKey = 'sk_live_" + 'a1B2c3D4e5F6g7H8i9J0k1L2' + "';\n", "const cfg = { token: 'hunterTwo99' };\n"]) {
      assert.strictEqual(named(await run({ 'src/x.ts': src }), 'security:secret:').length, 1, src);
    }
  });
  it('quiet: a counting-run placeholder; FIRES a random 10-digit value', async () => {
    assert.strictEqual(named(await run({ 'script/cli.ts': 'const c = {\n  discordClientId: "1234567890",\n  discordClientSecret: "1234567890",\n};\n' }), 'security:secret:').length, 0);
    assert.strictEqual(named(await run({ 'script/cli.ts': 'const c = { clientSecret: "4821970356" };\n' }), 'security:secret:').length, 1);
  });
  it('quiet: a seed file\'s dev login; FIRES the same in src and a credential-shaped value in a seed', async () => {
    assert.strictEqual(named(await run({ 'lib/db/seed.ts': "const password = 'admin123';\n" }), 'security:secret:').length, 0);
    assert.strictEqual(named(await run({ 'lib/db/users.ts': "const password = 'admin123';\n" }), 'security:secret:').length, 1);
    assert.strictEqual(named(await run({ 'lib/db/seed.ts': "const password = 'k3J9xQ2mZ8vL5nR7tB4wY1pC6';\n" }), 'security:secret:').length, 1);
  });
  it('quiet: prose in a block comment with no star leader; FIRES the same text as code', async () => {
    assert.strictEqual(named(await run({ 'src/o.ts': "/**\n\t@example\n\t```\n\t\ttoken: 'secret123'\n\t```\n*/\nexport {};\n" }), 'security:secret:').length, 0);
    assert.strictEqual(named(await run({ 'src/o.ts': "const o = {\n\ttoken: 'secret123'\n};\n" }), 'security:secret:').length, 1);
  });
  it('quiet: a URL-parser vector in a root tests/ table; FIRES the same URL as a plain JSON value', async () => {
    const vec = '[\n  {\n    "input": "redis://foo:bar@somehost:6379/0",\n    "href": "redis://foo:bar@somehost:6379/0",\n    "protocol": "redis:",\n    "pathname": "/0"\n  }\n]\n';
    assert.strictEqual(named(await run({ 'tests/models/whatwg.json': vec }), 'security:secret:').length, 0);
    assert.strictEqual(named(await run({ 'config/app.json': '{\n  "href": "redis://foo:Zx81qLm@db.prod.example.com:6379/0"\n}\n' }), 'security:secret:').length, 1);
  });
  it('quiet: an example JWT under an OpenAPI example block; FIRES the same JWT as a live value', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI1ZWJhYzUzNDk1NGI1NDEzOTgwNmMxMTIiLCJpYXQiOjE1ODkyOTg0ODQ.cAOIAifu3fykvhkHpbuhbvtH807-Z2rI1FS3vX1XMjE';
    assert.strictEqual(named(await run({ 'src/docs/components.yml': `Tokens:\n  example:\n    token: ${jwt}\n` }), 'security:secret:').length, 0);
    assert.strictEqual(named(await run({ 'src/config.yml': `auth:\n  token: ${jwt}\n` }), 'security:secret:').length, 1);
  });
});

describe('security:url-credential-param — a server-side outbound API call', () => {
  const SERVER = "import { Injectable } from '@nestjs/common';\n@Injectable()\nexport class S {\n  async me(accessToken: string) {\n    const url = new URL('https://graph.example.com/me');\n    url.searchParams.set('access_token', accessToken);\n    const r = await fetch(url.toString());\n    return r.json();\n  }\n}\n";
  it('quiet: searchParams.set then fetch in server code; inline template fetch', async () => {
    assert.strictEqual(named(await run({ 'src/s.service.ts': SERVER }), 'security:url-credential-param').length, 0);
    const inline = "const crypto = require('crypto');\nexports.f = async (req, res) => {\n  const r = await fetch(`https://graph.example.com/me?access_token=${token.accessToken}`);\n  res.json(await r.json());\n};\n";
    assert.strictEqual(named(await run({ 'controllers/api.js': inline }), 'security:url-credential-param').length, 0);
  });
  it('FIRES: the same URL redirected, linked, or built in a client component', async () => {
    const redirect = SERVER.replace('const r = await fetch(url.toString());\n    return r.json();', 'return res.redirect(url.toString());');
    assert.strictEqual(named(await run({ 'src/s.service.ts': redirect }), 'security:url-credential-param').length, 1);
    const client = "'use client';\nexport function A({ session }) {\n  const url = new URL('/api/x', window.location.origin);\n  url.searchParams.set('token', session.token);\n  return fetch(url.toString());\n}\n";
    assert.strictEqual(named(await run({ 'app/a.tsx': client }), 'security:url-credential-param').length, 1);
    const link = "export const href = (session) => `/export?token=${session.token}`;\n";
    assert.strictEqual(named(await run({ 'lib/link.ts': link }), 'security:url-credential-param').length, 1);
  });
});

describe('security:innerHTML assignment — a library-generated QR SVG', () => {
  it('quiet: qr.createSvgTag(5) from qrcode(); FIRES a user-controlled argument and user markup', async () => {
    const ok = "var qr = qrcode( 0, 'L' );\nqr.make();\nel.innerHTML =\n\tqr.createSvgTag( 5 );\n";
    assert.strictEqual(named(await run({ 'a.js': ok }), 'security:innerHTML').length, 0);
    assert.strictEqual(named(await run({ 'a.js': "var qr = qrcode( 0, 'L' );\nel.innerHTML = qr.createSvgTag(size);\n" }), 'security:innerHTML').length, 1);
    assert.strictEqual(named(await run({ 'a.js': 'el.innerHTML = qr.createSvgTag(5);\n' }), 'security:innerHTML').length, 1);
    assert.strictEqual(named(await run({ 'a.js': 'el.innerHTML = req.body.html;\n' }), 'security:innerHTML').length, 1);
  });
});

describe('security:env-tracked and security:permissions — a tracked template', () => {
  const TEMPLATE = 'SECRET_KEY=changethis\nPOSTGRES_PASSWORD=changethis\nDATABASE_URL=postgresql://postgres:${POSTGRES_PASSWORD}@localhost:5432/app\nSMTP_PORT=1025\n';
  it('quiet: a committed .env of placeholders — no tracked finding, no file-mode finding', async () => {
    const cs = await run({ '.env': TEMPLATE }, { git: true });
    fs.chmodSync(path.join(tmp, '.env'), 0o644);
    const again = await run({ '.env': TEMPLATE }, { git: true });
    for (const list of [cs, again]) {
      assert.strictEqual(named(list, 'security:env-tracked').length, 0);
      assert.strictEqual(named(list, 'security:permissions').length, 0);
      assert.strictEqual(named(list, 'security:env-secret').length, 0);
    }
  });
  it('FIRES: a committed .env with a real-looking value', async () => {
    const cs = await run({ '.env': 'SECRET_KEY=k3J9xQ2mZ8vL5nR7tB4wY1pC6dF0\n' }, { git: true });
    assert.strictEqual(named(cs, 'security:env-tracked').length, 1);
    const url = await run({ '.env': 'DATABASE_URL=postgresql://app:Zx81qLmPw93@db.internal:5432/app\n' }, { git: true });
    assert.strictEqual(named(url, 'security:env-tracked').length, 1);
  });
  it('FIRES: an UNTRACKED .env with a permissive mode still has a mode of its own', async () => {
    write('package.json', '{"name":"t","version":"1.0.0"}\n');
    write('.env', 'A=1\n');
    fs.chmodSync(path.join(tmp, '.env'), 0o644);
    const checks = [];
    new SecurityModule()._checkFilePermissions(tmp, { addCheck(n, p, d) { checks.push({ name: n, passed: p, ...d }); } });
    assert.strictEqual(named(checks, 'security:permissions').length, process.platform === 'win32' ? 0 : 1);
  });
});
