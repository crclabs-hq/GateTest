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
const { findPasswordDefects, hashesPasswordOnModel } = require('../src/core/password-rules');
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
    // DELIBERATE REVERSAL (GT-F.82): PR 7295 asserted `${process.env.API_TOKEN}` quiet; it is now a true positive (PAIRS below).
    assert.deepStrictEqual(await logHits('logger.info(`kind ${token.type}`);'), []);
  });

  it('NEGATIVE (review of PR 7295): a chain through a label, a validation structure or an error is text, not a credential', async () => {
    for (const hole of [
      'errors.password', 'errors.secret', 'error.password', 'messages.password', 'labels.secret', 'user.errors.password',
      'form.fields.password', 'schema.password', 'rules.password', 'i18n.password', 't.password', 'user.mask.password',
      'req.body.errors.password', 'user.placeholder.password', 'fieldErrors.password', 'userSchema.password', 'err.secret',
      'result.pass', 'validation.rules.apiKey',
    ]) {
      assert.deepStrictEqual(await logHits(`logger.warn(\`invalid: \${${hole}}\`);`), [], hole);
    }
  });

  it('CONTROL PAIR: the same credential names off a root that holds a runtime value still fire', async () => {
    for (const hole of [
      'req.body.password', 'request.body.password', 'user.password', 'account.secret', 'session.accessToken', 'credentials.apiKey',
      'params.password', 'input.password', 'data.refresh_token', 'userData.password', 'req.user.password', 'this.password', 'body.secret',
    ]) {
      assert.deepStrictEqual(await logHits(`logger.warn(\`invalid: \${${hole}}\`);`), ['error:log-pii:sensitive-interp'], hole);
    }
  });

  it('DECISION: a configured credential read by name is a true positive (the live secret reaches the log), and a label chain beside it does not hide it', async () => {
    assert.deepStrictEqual(await logHits('logger.info(`using ${config.secret}`);'), ['error:log-pii:sensitive-interp']);
    assert.deepStrictEqual(await logHits('logger.info(`using ${settings.apiKey}`);'), ['error:log-pii:sensitive-interp']);
    // every hole on the line is judged: the exempt one first, the credential second
    assert.deepStrictEqual(await logHits('logger.info(`bad ${errors.password} then ${req.body.password}`);'), ['error:log-pii:sensitive-interp']);
    assert.deepStrictEqual(await logHits('logger.info(`bad ${errors.password} then ${messages.secret}`);'), []);
  });

  it('NEGATIVE: `// log-safe` on the line suppresses a reviewed call', async () => {
    assert.deepStrictEqual(await logHits('logger.info(`pw ${req.body.password}`); // log-safe — redacted upstream'), []);
  });

  // GT-F.82 — 7295 required a "runtime root" and lost every receiver it did not
  // name. Each positive below fired on main before 7295; each has a quiet twin
  // that differs by one thing (a label segment, a non-credential tail, or a
  // non-credential env name), so the pair proves the rule and not "fires on everything".
  const HIT = ['error:log-pii:sensitive-interp'];
  const PAIRS = [
    // [fires, quiet twin]
    ['form.password', 'form.errors.password'],
    ['dto.password', 'dto.passwordHash'],
    ['payload.password', 'payload.messages.password'],
    ['creds.password', 'creds.field.password'],
    ['result.password', 'result.schema.password'],
    ['process.env.SECRET', 'process.env.SECRET_PATH'],
    ['process.env.API_KEY', 'process.env.PUBLIC_API_KEY'],
    ['process.env.STRIPE_SECRET', 'process.env.STRIPE_SECRET_TTL'],
    ['process.env.API_TOKEN', 'process.env.TOKEN_TTL'],
    ['process.env.DB_PASSWORD', 'process.env.DB_PASSWORD_MIN_LENGTH'],
    ['process.env.JWT_PRIVATE_KEY', 'process.env.JWT_PRIVATE_KEY_PATH'],
    // review of PR 7325: label-like roots are text, `form`/`dto`/`payload`/`creds`/`result`/`state` are not
    ['state.password', 'validation.password'],
    ['form.password', 'validator.password'],
    ['form.password', 'validations.secret'],
    ['form.password', 'strings.password'],
    ['form.password', 'translations.password'],
    ['form.password', 'translation.password'],
    ['form.password', 'locale.password'],
    ['form.password', 'locales.password'],
    ['form.password', 'copy.password'],
    ['form.password', 'text.password'],
    ['form.password', 'texts.password'],
    ['form.password', 'route.password'],
    ['form.password', 'routes.password'],
    ['form.password', 'hint.password'],
    ['form.password', 'hints.password'],
    ['form.password', 'help.password'],
    ['form.password', 'title.password'],
    ['form.password', 'name.password'],
    ['form.password', 'type.password'],
    ['form.password', 'errs.password'],
    // a trailing KEY fires only beside another credential token
    ['process.env.API_KEY', 'process.env.CACHE_KEY'],
    ['process.env.API_KEY', 'process.env.SORT_KEY'],
    ['process.env.API_KEY', 'process.env.S3_KEY'],
    ['process.env.STRIPE_KEY', 'process.env.KEY'],
    ['process.env.JWT_SECRET_KEY', 'process.env.PUBLISHABLE_KEY'],
    ['process.env.RECAPTCHA_SECRET_KEY', 'process.env.RECAPTCHA_SITE_KEY'],
    ['process.env.SUPABASE_SERVICE_ROLE_KEY', 'process.env.SUPABASE_ANON_KEY'],
    ['process.env.FIREBASE_PRIVATE_KEY', 'process.env.FIREBASE_API_KEY'],
    ['process.env.AWS_ACCESS_KEY', 'process.env.GOOGLE_MAPS_API_KEY'],
    ['process.env.OAUTH_CLIENT_SECRET', 'process.env.OAUTH_CLIENT_ID'],
    // companions added in the re-review of PR 7325: a KEY beside these is a secret
    ['process.env.SSH_KEY', 'process.env.SSH_HOST'],
    ['process.env.HMAC_KEY', 'process.env.HMAC_ALGORITHM'],
    ['process.env.DEPLOY_KEY', 'process.env.DEPLOY_ENV'],
    ['process.env.APP_KEY', 'process.env.APP_NAME'],
    ['process.env.APP_KEY', 'process.env.APP_URL'],
    ['process.env.LICENSE_KEY', 'process.env.LICENSE_URL'],
    // a client token silences only a trailing KEY, never a TOKEN or SECRET (MAPS_TOKEN, SITE_TOKEN: same rule, they fire)
    ['process.env.FIREBASE_TOKEN', 'process.env.FIREBASE_API_KEY'],
    ['process.env.FIREBASE_CI_TOKEN', 'process.env.FIREBASE_PROJECT_ID'],
    ['process.env.MAPS_TOKEN', 'process.env.MAPS_API_KEY'],
    ['process.env.SITE_TOKEN', 'process.env.RECAPTCHA_SITE_KEY'],
    ['process.env.SITE_TOKEN', 'process.env.PUBLIC_SITE_TOKEN'],
    ['process.env.FIREBASE_TOKEN', 'process.env.FIREBASE_PUBLISHABLE_TOKEN'],
    // `route` is a label, but request data after it re-arms the chain
    ['route.params.password', 'route.password'],
    ['route.query.password', 'routes.password'],
    ['routes.body.password', 'route.path.password'],
    ['route.params.password', 'errors.params.password'],
    ['route.params.password', 'route.errors.params.password'],
    ['req.route.params.password', 'messages.body.password'],
    // PASS is a credential word only as a whole token
    ['process.env.DB_PASS', 'process.env.PASSPORT_STRATEGY'],
    ['process.env.SMTP_PASS', 'process.env.BYPASS_AUTH'],
    ['process.env.SMTP_PASS', 'process.env.BYPASS'],
  ];
  for (const [fires, quiet] of PAIRS) {
    it(`GT-F.82 control pair: \${${fires}} fires, \${${quiet}} stays quiet`, async () => {
      assert.deepStrictEqual(await logHits(`logger.info(\`value \${${fires}}\`);`), HIT, fires);
      assert.deepStrictEqual(await logHits(`logger.info(\`value \${${quiet}}\`);`), [], quiet);
    });
  }

  it('GT-F.82: the quiet controls from PR 7295 stay quiet, whatever the root is called', async () => {
    for (const hole of [
      'errors.password', 'field.password', 'messages.password', 'mask.password', 'err.secret',
      'user.passwordHash', 'config.passwordPolicy.minLength', 'token.type', 'req.body.passwordResetRequested', 'user.password.length',
      'form.password.length', 'dto.passwordPolicy', 'process.env.NODE_ENV', 'process.env.PORT', 'err.token', 'process.env.PUBLIC_KEY', 'process.env.KEY_ID',
    ]) {
      assert.deepStrictEqual(await logHits(`logger.warn(\`invalid: \${${hole}}\`);`), [], hole);
    }
    assert.deepStrictEqual(await logHits('logger.warn(`pw ${redact(form.password)} ${mask(dto.password)}`);'), []);
  });

  // KNOWN GAP (GT-F.82, reviewer's note): `${req.body.passwordResetToken}` stays quiet. `passwordResetToken`
  // is a reset token, not the password, and no tail rule separates it from `passwordResetRequested` by name alone.
  it('GT-F.82: a request field that merely starts with `password` stays quiet (known gap: passwordResetToken)', async () => {
    for (const hole of ['req.body.passwordResetToken', 'req.body.passwordResetRequested']) {
      assert.deepStrictEqual(await logHits(`logger.warn(\`x \${${hole}}\`);`), [], hole);
    }
  });

  it('GT-F.82: public-by-design env names are quiet, `PUBLIC`/`PUBLISHABLE` win over everything, a secret-only token beats a vendor name', async () => {
    for (const quiet of ['process.env.NEXT_PUBLIC_API_KEY', 'process.env.NEXT_PUBLIC_STRIPE_SECRET', 'process.env.STRIPE_PUBLISHABLE_KEY']) {
      assert.deepStrictEqual(await logHits(`logger.info(\`v \${${quiet}}\`);`), [], quiet);
    }
    assert.deepStrictEqual(await logHits('logger.info(`v ${process.env.FIREBASE_PRIVATE_KEY}`);'), HIT);
  });

  it('GT-F.82: a label token is a token, not a substring (`terms`, `format`, `tenant` are not labels)', async () => {
    for (const hole of ['terms.password', 'format.password', 'tenant.password', 'merror.password']) {
      assert.deepStrictEqual(await logHits(`logger.warn(\`x \${${hole}}\`);`), HIT, hole);
    }
  });
});

// ── the hash lives in another file (review of PR 7295, finding 1) ───────────
//
// `User.create({ email, password: req.body.password })` is not a plaintext
// store when the repository hashes the password somewhere else: a middleware
// that rewrites the request, a Mongoose setter, a TypeORM transformer, a
// Sequelize hook registered by name, a Payload hook. `hashesPasswordOnModel`
// is the one repo-wide answer; each proof reads a hash call through
// HASH_CALL_RE. The same gap existed for the PARAMETER form on main
// (`create({ email, password })` with `password` a parameter): the test below
// runs both forms through the same proofs.
describe('GT-F.16 — a password hashed in another file answers the store (control pair per proof)', () => {
  const H = ['bc', 'rypt'].join('');
  const STORE = handler('await User.create({ email: req.body.email, password: req.body.password });');
  const PARAM_STORE = 'async function register(email, password) {\n  return User.create({ email, password });\n}\n';
  // [name, the file that hashes, the SAME shape that does not hash]
  const PROOFS = [
    ['middleware that rewrites req.body.password',
      `app.use(async (req, res, next) => { req.body.password = await ${H}.hash(req.body.password, 12); next(); });\n`,
      'app.use((req, res, next) => { req.body.password = req.body.password.trim(); next(); });\n'],
    ['middleware that rebuilds req.body with a hashed password',
      'app.use(async (req, res, next) => { req.body = { ...req.body, password: await argon2.hash(req.body.password) }; next(); });\n',
      'app.use((req, res, next) => { req.body = { ...req.body, password: req.body.password.trim() }; next(); });\n'],
    ['Object.assign onto req.body',
      'Object.assign(req.body, { password: await hashPassword(req.body.password) });\n',
      'Object.assign(req.body, { password: req.body.password.trim() });\n'],
    ['Mongoose schema setter on the password field',
      `const schema = new Schema({ email: String, password: { type: String, set: (v) => ${H}.hashSync(v, 10) } });\n`,
      'const schema = new Schema({ email: String, password: { type: String, set: (v) => v.trim() } });\n'],
    ['TypeORM column transformer on the password column',
      `class User {\n  @Column({ transformer: { to: (v) => ${H}.hashSync(v, 10), from: (v) => v } })\n  password: string;\n}\n`,
      'class User {\n  @Column({ transformer: { to: (v) => v, from: (v) => v } })\n  password: string;\n}\n'],
    ['TypeORM EntitySchema column transformer',
      `const User = new EntitySchema({ columns: { password: { type: String, transformer: { to: (v) => ${H}.hashSync(v) } } } });\n`,
      'const User = new EntitySchema({ columns: { password: { type: String, transformer: { to: (v) => v } } } });\n'],
    ['Sequelize addHook by name',
      `User.addHook('beforeCreate', async (user) => { user.password = await ${H}.hash(user.password, 10); });\n`,
      "User.addHook('beforeCreate', (user) => { user.email = user.email.toLowerCase(); }); // password\n"],
    ['Sequelize addHook with a named hashing callback',
      `function hashIt(u) { u.password = ${H}.hashSync(u.password); }\nUser.addHook('beforeUpdate', hashIt);\n`,
      "function tidy(u) { u.email = u.email.trim(); } // password\nUser.addHook('beforeUpdate', tidy);\n"],
    ['Payload hooks.beforeChange',
      `const Users = { hooks: { beforeChange: [async ({ data }) => { data.password = await ${H}.hash(data.password, 10); return data; }] } };\n`,
      'const Users = { hooks: { beforeChange: [({ data }) => data] } }; // password\n'],
  ];

  for (const [name, hashes, plain] of PROOFS) {
    it(`${name}: the hashing file answers it; the same shape without a hash does not`, () => {
      assert.strictEqual(hashesPasswordOnModel(hashes), true, 'hashing file');
      assert.strictEqual(hashesPasswordOnModel(plain), false, 'twin without a hash');
      for (const store of [STORE, PARAM_STORE]) {
        assert.deepStrictEqual(rules(store, { repoHashes: hashesPasswordOnModel(hashes) }), [], 'quiet beside the hashing file');
        assert.strictEqual(rules(store, { repoHashes: hashesPasswordOnModel(plain) }).length, 1, 'fires beside the twin');
      }
    });
  }

  it('a proof must be on the PASSWORD: a setter / transformer / request field that hashes something else proves nothing', () => {
    assert.strictEqual(hashesPasswordOnModel(`const s = new Schema({ name: { type: String, set: (v) => ${H}.hashSync(v) }, password: { type: String } });\n`), false);
    assert.strictEqual(hashesPasswordOnModel(`class U {\n  @Column({ transformer: { to: (v) => ${H}.hashSync(v) } })\n  nickname: string;\n  password: string;\n}\n`), false);
    assert.strictEqual(hashesPasswordOnModel(`app.use((req, res, next) => { req.body.nickname = ${H}.hashSync(req.body.nickname); const password = 1; next(); });\n`), false);
    assert.strictEqual(hashesPasswordOnModel(`// req.body.password = await ${H}.hash(req.body.password)\nconst password = 1;\n`), false);
  });

  it('a proof that cannot be read keeps the finding: unparseable input never reads as hashed', () => {
    assert.strictEqual(hashesPasswordOnModel('password: { set: ('), false);
    assert.strictEqual(hashesPasswordOnModel("User.addHook('beforeCreate', (u) => {\npassword"), false);
  });

  it('module level: the middleware in one file answers the store in another; without it the store is an error', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f16-hash-'));
    try {
      write(tmp, 'src/routes/signup.js', STORE);
      write(tmp, 'src/middleware/hash.js', 'app.use((req, res, next) => { req.body.password = req.body.password.trim(); next(); });\n');
      const open = (await run(SecurityModule, tmp)).filter((c) => /^security:plaintext-password-stored:/.test(c.name));
      assert.deepStrictEqual(open.map((c) => c.name), ['security:plaintext-password-stored:src/routes/signup.js:2']);
      write(tmp, 'src/middleware/hash.js', `app.use(async (req, res, next) => { req.body.password = await ${H}.hash(req.body.password, 12); next(); });\n`);
      const closed = (await run(SecurityModule, tmp)).filter((c) => /^security:plaintext-password-stored:/.test(c.name));
      assert.deepStrictEqual(closed.map((c) => c.name), []);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
