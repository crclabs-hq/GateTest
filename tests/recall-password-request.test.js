'use strict';
// =============================================================================
// GT-F.16 — password recall: the request's own password field
// =============================================================================
// Three shapes were not detected (docs/plans/build-plan.json GT-F.16):
//
//   User.create({ email: req.body.email, password: req.body.password })
//       the plaintext password goes into the persistence call as typed;
//   if (user.password === req.body.password)
//       the stored field is the plaintext, compared with ===;
//   logger.info(`login ${req.body.email} pw ${req.body.password}`)
//       a template hole that is a member chain was read as "not a bare
//       identifier", so the call passed as if it were structured.
//
// Each has the real line that fires it and the idiom beside it that must stay
// quiet: a hash before the store, bcrypt.compare, passport / session
// regenerate, and structured logging with redaction. The rules are the
// existing ones (security:plaintext-password-stored, -compare;
// log-pii:sensitive-interp), all errors; no new rule identity.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecurityModule = require('../src/modules/security');
const LogPiiModule = require('../src/modules/log-pii');
const AuthBypassModule = require('../src/modules/auth-bypass');
const { findPasswordDefects } = require('../src/core/password-rules');
const { boundFromRequest, valueIsRequestPassword } = require('../src/core/password-request');

const rules = (src, opts) => findPasswordDefects(src, opts).map((d) => `${d.rule}:${d.line}`);
const handler = (...body) => ['router.post("/x", async (req, res) => {', ...body.map((l) => `  ${l}`), '});', ''].join('\n');

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
async function run(Mod, root) {
  const checks = [];
  await new Mod().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root, getModuleConfig: () => ({}) });
  return checks.filter((c) => !c.passed).map((c) => ({ ...c, name: c.name.replace(/\\/g, '/') }));
}

describe('GT-F.16 — password stored as the request sent it', () => {
  it('POSITIVE: User.create({ …, password: req.body.password }) fires', () => {
    assert.deepStrictEqual(rules(handler('const user = await User.create({ email: req.body.email, password: req.body.password });', 'res.json(user);')), ['plaintext-password-stored:2']);
  });

  it('POSITIVE: the same through a destructured or assigned local, and other persistence calls', () => {
    assert.deepStrictEqual(rules(handler('const { email, password } = req.body;', 'await User.create({ email, password });')), ['plaintext-password-stored:3']);
    assert.deepStrictEqual(rules(handler('const password = req.body.password;', 'await db.collection("users").insertOne({ email: req.body.email, password });')), ['plaintext-password-stored:3']);
    assert.deepStrictEqual(rules(handler('await users.insertOne({ email: req.body.email, password: req.query.password });')), ['plaintext-password-stored:2']);
    assert.deepStrictEqual(rules('const row = { password: req.body.password };\nawait Account.save(row);\n'), ['plaintext-password-stored:1']);
  });

  it('NEGATIVE: hashed before the store — bcrypt, argon2, scrypt, a named helper', () => {
    for (const hash of ['await bcrypt.hash(req.body.password, 12)', 'await argon2.hash(req.body.password)', 'scryptSync(req.body.password, salt, 64)', 'hashPassword(req.body.password)']) {
      assert.deepStrictEqual(rules(handler(`await User.create({ email: req.body.email, password: ${hash} });`)), [], hash);
    }
    assert.deepStrictEqual(rules(handler('const hash = await bcrypt.hash(req.body.password, 12);', 'await User.create({ email: req.body.email, password: hash });')), []);
  });

  it('NEGATIVE: a hash hook anywhere in the repo, an identity provider, and an unrelated key', () => {
    const src = handler('await User.create({ email: req.body.email, password: req.body.password });');
    assert.deepStrictEqual(rules(src, { repoHashes: true }), []);
    assert.deepStrictEqual(rules(handler('await management.users.create({ email: req.body.email, password: req.body.password, connection: "db" });')), []);
    assert.deepStrictEqual(rules(handler('await User.create({ email: req.body.email, name: req.body.name });')), []);
    assert.deepStrictEqual(rules(handler('await User.create({ email: req.body.email, passwordHint: req.body.passwordHint });')), []);
  });

  it('NEGATIVE: not a store — a lookup, a login call, a local that is re-bound to its hash first', () => {
    assert.deepStrictEqual(rules(handler('const user = await User.findOne({ email: req.body.email, password: req.body.password });')), []);
    assert.deepStrictEqual(rules(handler('await auth.signIn({ email: req.body.email, password: req.body.password });')), []);
    assert.deepStrictEqual(rules(handler('let password = req.body.password;', 'password = await hasher.make(password);', 'await User.create({ email: req.body.email, password });')), []);
    assert.deepStrictEqual(rules(handler('const { email, password } = req.body;', 'await login(email, password);')), []);
  });

  it('the request-binding helpers read the shape, and only the shape', () => {
    assert.strictEqual(valueIsRequestPassword(': req.body.password }', 'password|pwd'), true);
    assert.strictEqual(valueIsRequestPassword(': req.body.passwordHint }', 'password|pwd'), false);
    assert.strictEqual(valueIsRequestPassword(': req.body.password.trim() }', 'password|pwd'), false);
    assert.strictEqual(boundFromRequest('const { email, password } = req.body;', 'password'), true);
    assert.strictEqual(boundFromRequest('const { email, password: p } = req.body;', 'password'), false);
    assert.strictEqual(boundFromRequest('const { password } = config;', 'password'), false);
  });

  it('module level: an error in app code, nothing reported from tests/ and examples/', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f16-'));
    try {
      write(tmp, 'src/routes/signup.js', handler('await User.create({ email: req.body.email, password: req.body.password });'));
      write(tmp, 'tests/signup.js', handler('await User.create({ email: req.body.email, password: req.body.password });'));
      write(tmp, 'examples/signup.js', handler('await User.create({ email: req.body.email, password: req.body.password });'));
      const hits = (await run(SecurityModule, tmp)).filter((c) => /^security:plaintext-password-stored:/.test(c.name));
      assert.deepStrictEqual(hits.map((c) => c.name), ['security:plaintext-password-stored:src/routes/signup.js:2']);
      assert.strictEqual(hits[0].severity, 'error');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('GT-F.16 — the stored password compared with the typed one', () => {
  it('POSITIVE: user.password === req.body.password fires, in either order and with !==', () => {
    assert.deepStrictEqual(rules(handler('const user = await User.findOne({ email: req.body.email });', 'if (user.password === req.body.password) res.send("ok");')), ['plaintext-password-compare:3']);
    assert.deepStrictEqual(rules(handler('if (req.body.password === user.password) res.send("ok");')), ['plaintext-password-compare:2']);
    assert.deepStrictEqual(rules(handler('if (user.password !== req.body.password) return res.status(401).end();')), ['plaintext-password-compare:2']);
    assert.deepStrictEqual(rules(handler('if (account.pwd == ctx.request.body.pwd) return next();')), ['plaintext-password-compare:2']);
  });

  it('NEGATIVE: bcrypt.compare / argon2.verify (the safe idiom beside it) is not a plaintext comparison', () => {
    assert.deepStrictEqual(rules('const bcrypt = require("bcrypt");\n' + handler('if (await bcrypt.compare(req.body.password, user.password)) res.send("ok");')), []);
    assert.deepStrictEqual(rules('const argon2 = require("argon2");\n' + handler('if (await argon2.verify(user.password, req.body.password)) res.send("ok");')), []);
  });

  it('NEGATIVE: two inputs of one form, a request against itself, and a configured shared secret', () => {
    assert.deepStrictEqual(rules(handler('if (req.body.password !== req.body.passwordConfirm) return res.status(400).end();')), []);
    assert.deepStrictEqual(rules(handler('if (req.body.password === req.body.password2) return next();')), []);
    assert.deepStrictEqual(rules(handler('if (config.password === req.body.password) return next();')), []);
    assert.deepStrictEqual(rules(handler('if (settings.password === req.body.password) return next();')), []);
    assert.deepStrictEqual(rules(handler('if (user.passwordLength === req.body.password.length) return next();')), []);
  });

  it('NEGATIVE: a login that compares with bcrypt and rotates the session id — no password finding, no session-fixation finding', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f16-login-'));
    try {
      write(tmp, 'server.js', 'const session = require("express-session");\napp.use(session({ secret: s, cookie: { secure: true } }));\n');
      write(tmp, 'src/routes/login.js', [
        'const bcrypt = require("bcrypt");',
        'app.post("/login", async (req, res) => {',
        '  const user = await User.findOne({ email: req.body.email });',
        '  if (!user || !(await bcrypt.compare(req.body.password, user.password))) return res.status(401).end();',
        '  req.session.regenerate(() => { req.session.userId = user.id; res.redirect("/"); });',
        '});',
        '',
      ].join('\n'));
      const sec = (await run(SecurityModule, tmp)).filter((c) => /plaintext-password/.test(c.name));
      const fix = (await run(AuthBypassModule, tmp)).filter((c) => /session-fixation/.test(c.name));
      assert.deepStrictEqual(sec.map((c) => c.name), []);
      assert.deepStrictEqual(fix.map((c) => c.name), []);
      // control: the same handler with the plaintext comparison and no regenerate fires both
      write(tmp, 'src/routes/login.js', [
        'app.post("/login", async (req, res) => {',
        '  const user = await User.findOne({ email: req.body.email });',
        '  if (!user || user.password !== req.body.password) return res.status(401).end();',
        '  req.session.userId = user.id;',
        '  res.redirect("/");',
        '});',
        '',
      ].join('\n'));
      assert.deepStrictEqual((await run(SecurityModule, tmp)).filter((c) => /plaintext-password-compare/.test(c.name)).map((c) => c.name), ['security:plaintext-password-compare:src/routes/login.js:3']);
      assert.deepStrictEqual((await run(AuthBypassModule, tmp)).filter((c) => /session-fixation/.test(c.name)).map((c) => c.name), ['auth-bypass:session-fixation:src/routes/login.js:4']);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('GT-F.16 — a logger call with a template literal is not structured logging', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f16-log-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const logHits = async (line) => {
    write(tmp, 'src/a.js', `${line}\n`);
    return (await run(LogPiiModule, tmp)).filter((c) => /^log-pii:/.test(c.name) && !/summary/.test(c.name)).map((c) => `${c.severity}:${c.name.split(':').slice(0, 2).join(':')}`);
  };

  it('POSITIVE: a member chain that is a credential, in the hole of a template', async () => {
    assert.deepStrictEqual(await logHits('logger.info(`login attempt ${req.body.email} password ${req.body.password}`);'), ['error:log-pii:sensitive-interp']);
    assert.deepStrictEqual(await logHits('logger.info(`login for ${user.email} pw=${user.password}`);'), ['error:log-pii:sensitive-interp']);
    assert.deepStrictEqual(await logHits('logger.debug(`token ${req.headers.token}`);'), ['error:log-pii:sensitive-interp']);
    assert.deepStrictEqual(await logHits('log.warn(`bad key ${config?.apiKey}`);'), ['error:log-pii:sensitive-interp']);
  });

  it('POSITIVE (control): the bare identifier form still fires as before', async () => {
    assert.deepStrictEqual(await logHits('logger.info(`pw=${password}`);'), ['error:log-pii:sensitive-interp']);
  });

  it('NEGATIVE: structured logging with redaction, a redacting call in the hole, and a non-credential field', async () => {
    assert.deepStrictEqual(await logHits("logger.info({ email: req.body.email, password: '[REDACTED]' }, 'login attempt');"), []);
    assert.deepStrictEqual(await logHits("logger.info('login attempt', { email: req.body.email, password: redact(req.body.password) });"), []);
    assert.deepStrictEqual(await logHits('logger.info(`login attempt ${redact(req.body.password)}`);'), []);
    assert.deepStrictEqual(await logHits('logger.info(`login attempt ${mask(user.password)}`);'), []);
    assert.deepStrictEqual(await logHits('logger.info(`login attempt ${req.body.email}`);'), []);
    assert.deepStrictEqual(await logHits('logger.info(`policy ${rules.passwordPolicy}, ${user.passwordLength} chars`);'), []);
  });

  it('NEGATIVE: `token` and `auth` off a non-request root are labels, not credentials (lexer, auth type)', async () => {
    assert.deepStrictEqual(await logHits('logger.error(`Unexpected token ${this.token}`);'), []);
    assert.deepStrictEqual(await logHits('logger.info(`auth ${auth.type}`);'), []);
    assert.deepStrictEqual(await logHits('logger.info(`using ${process.env.API_TOKEN}`);'), []);
  });

  it('NEGATIVE: `// log-safe` on the line suppresses a reviewed call', async () => {
    assert.deepStrictEqual(await logHits('logger.info(`pw ${req.body.password}`); // log-safe — redacted upstream'), []);
  });
});
