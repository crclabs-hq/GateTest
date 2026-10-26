/**
 * The NodeGoat recall gaps (reliability-corpus/nodegoat-planted.json, the
 * `not-blocking` entries of 2026-10-25), closed one evidence-based rule at a
 * time. Every suite has a POSITIVE control shaped like NodeGoat's planted
 * line at c5cb68a7 and NEGATIVE controls shaped like the SAFE code the other
 * nineteen corpus repos contain (expressjs/express examples/auth's
 * `regenerate` + pbkdf2 hash, fastify's structured `request.log`, a gate
 * that is applied, a TLS proxy declared with `trust proxy`). A rule that
 * cannot tell the two apart would turn a precision ceiling red.
 *
 * The corpus judges the same lines end to end (scripts/real-world-precision.js
 * plantedPresence); these are the unit-level reasons each one fires.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecurityModule = require('../src/modules/security');
const LogPiiModule = require('../src/modules/log-pii');
const AuthBypassModule = require('../src/modules/auth-bypass');
const CookieSecurityModule = require('../src/modules/cookie-security');
const { findPasswordDefects, minLengthOf } = require('../src/core/password-rules');
const { findLogInjection } = require('../src/core/log-injection');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}
function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
function failed(result, re) {
  return result.checks.filter((c) => !c.passed && re.test(c.name.replace(/\\/g, '/')));
}
async function run(Mod, root) {
  const result = makeResult();
  await new Mod().run(result, { projectRoot: root, getModuleConfig: () => ({}) });
  return result;
}
function tmpRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gt-recall-gap-${t}-`));
  return dir;
}

// ── A2: password stored and compared as typed (security) ───────────────────

const NODEGOAT_USER_DAO = [
  'const bcrypt = require("bcrypt-nodejs");',            // 1 — imported, never called
  'function UserDAO(db) {',                              // 2
  '    const usersCol = db.collection("users");',        // 3
  '    this.addUser = (userName, firstName, password, email, callback) => {', // 4
  '        const user = {',                              // 5
  '            userName,',                               // 6
  '            firstName,',                              // 7
  '            password //received from request param',  // 8
  '            /*',                                      // 9
  '            password: bcrypt.hashSync(password, bcrypt.genSaltSync())', // 10
  '            */',                                      // 11
  '        };',                                          // 12
  '        this.getNextSequence("userId", (err, id) => {', // 13
  '            user._id = id;',                          // 14
  '            usersCol.insert(user, (err, result) => callback(err, result));', // 15
  '        });',                                         // 16
  '    };',                                              // 17
  '    this.validateLogin = (userName, password, callback) => {', // 18
  '        const comparePassword = (fromDB, fromUser) => {', // 19
  '            return fromDB === fromUser;',             // 20
  '        };',                                          // 21
  '        usersCol.findOne({ userName }, (err, user) => {', // 22
  '            if (comparePassword(password, user.password)) callback(null, user);', // 23
  '        });',                                         // 24
  '    };',                                              // 25
  '}',                                                   // 26
  '',
].join('\n');

// control-pair: security:plaintext-password-stored
// control-pair: security:plaintext-password-compare
describe('recall gap — plaintext password storage and comparison (A2)', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('pw'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE: the raw parameter persisted, and an === comparator (NodeGoat user-dao.js:25, :61)', async () => {
    write(tmp, 'app/data/user-dao.js', NODEGOAT_USER_DAO);
    const r = await run(SecurityModule, tmp);
    const stored = failed(r, /^security:plaintext-password-stored:app\/data\/user-dao\.js:8$/);
    const compared = failed(r, /^security:plaintext-password-compare:app\/data\/user-dao\.js:20$/);
    assert.strictEqual(stored.length, 1, 'line 8 stores the raw password');
    assert.strictEqual(compared.length, 1, 'line 20 compares it with ===');
    assert.strictEqual(stored[0].severity, 'error');
    assert.strictEqual(compared[0].severity, 'error');
  });

  it('POSITIVE: inline object straight into insertOne, and record.password === password', () => {
    const src = [
      'async function register(email, password) {',
      '  await users.insertOne({ email, password });',
      '}',
      'async function login(email, password) {',
      '  const user = await users.findOne({ email });',
      '  return user && user.password === password;',
      '}',
      '',
    ].join('\n');
    const rules = findPasswordDefects(src).map((d) => `${d.rule}:${d.line}`);
    assert.deepStrictEqual(rules.sort(), ['plaintext-password-compare:6', 'plaintext-password-stored:2']);
  });

  it('NEGATIVE: the password is hashed before it is stored (express examples/auth, pbkdf2/bcrypt)', () => {
    const src = [
      'const bcrypt = require("bcrypt");',
      'async function register(email, password) {',
      '  const hash = await bcrypt.hash(password, 12);',
      '  await users.insertOne({ email, password: hash });',
      '}',
      'async function login(email, password) {',
      '  const user = await users.findOne({ email });',
      '  return bcrypt.compare(password, user.password);',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('NEGATIVE: the parameter re-bound to its hash before the write', () => {
    const src = [
      'async function register(email, password) {',
      '  password = await hasher.make(password);',
      '  await User.create({ email, password });',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('NEGATIVE: a password object that is never persisted (a form model, a render)', () => {
    const src = [
      'function view(res, password) {',
      '  const model = { password };',
      '  res.render("signup", model);',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('NEGATIVE: signup confirmation `password !== verify` is not a stored comparison', () => {
    const src = [
      'function validateSignup(password, verify, errors) {',
      '  if (password !== verify) errors.verifyError = "Password must match";',
      '}',
      'const checkPasswordsMatch = (form) => form.password === form.confirm;',
      '',
    ].join('\n');
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('NEGATIVE: the same shapes in tests/ and examples/ are not application code', async () => {
    write(tmp, 'test/user-dao.test.js', NODEGOAT_USER_DAO);
    write(tmp, 'examples/auth/user-dao.js', NODEGOAT_USER_DAO);
    const r = await run(SecurityModule, tmp);
    assert.strictEqual(failed(r, /plaintext-password/).length, 0);
  });
});

// ── A2: password policy accepts 1 character (security) ─────────────────────

// control-pair: security:weak-password-policy
describe('recall gap — weak password policy (A2)', () => {
  const policy = (re, use = 'PASS_RE.test(password)') => [
    'const validateSignup = (userName, password, errors) => {',
    '  const USER_RE = /^.{1,20}$/;',
    `  const PASS_RE = ${re};`,
    `  if (!${use}) errors.passwordError = "bad";`,
    '};',
    '',
  ].join('\n');

  it('POSITIVE: PASS_RE = /^.{1,20}$/ used on the password (NodeGoat session.js:144)', () => {
    const d = findPasswordDefects(policy('/^.{1,20}$/'));
    assert.deepStrictEqual(d.map((x) => `${x.rule}:${x.line}`), ['weak-password-policy:3']);
  });

  it('minLengthOf reads the shortest accepted length of a pure length/charset rule', () => {
    assert.strictEqual(minLengthOf('^.{1,20}$'), 1);
    assert.strictEqual(minLengthOf('^\\S+$'), 1);
    assert.strictEqual(minLengthOf('^[A-Za-z0-9]{6,}$'), 6);
    assert.strictEqual(minLengthOf('^.{8,64}$'), 8);
    assert.strictEqual(minLengthOf('^(?=.*\\d)(?=.*[a-z]).{8,}$'), null, 'a composition rule is not a length rule');
  });

  it('NEGATIVE: an 8+ rule, a lookahead rule, and a short regex never used on a password', () => {
    assert.deepStrictEqual(findPasswordDefects(policy('/^.{8,64}$/')), []);
    assert.deepStrictEqual(findPasswordDefects(policy('/^(?=.*\\d)(?=.*[a-z])(?=.*[A-Z]).{8,}$/')), []);
    assert.deepStrictEqual(findPasswordDefects(policy('/^.{1,20}$/', 'PASS_RE.test(userName)')), []);
  });
});

// ── A1: log injection (logPii) ─────────────────────────────────────────────

const NODEGOAT_LOGIN = [
  'function SessionHandler(db) {',                                  // 1
  '    this.handleLoginRequest = (req, res, next) => {',            // 2
  '        const {',                                                // 3
  '            userName,',                                          // 4
  '            password',                                           // 5
  '        } = req.body;',                                          // 6
  '        userDAO.validateLogin(userName, password, (err, user) => {', // 7
  '            if (err && err.noSuchUser) {',                       // 8
  '                console.log("Error: attempt to login with invalid user: ", userName);', // 9
  '                return res.render("login", {});',                // 10
  '            }',                                                  // 11
  '            req.session.userId = user._id;',                     // 12
  '            return res.redirect(user.isAdmin ? "/benefits" : "/dashboard");', // 13
  '        });',                                                    // 14
  '    };',                                                         // 15
  '}',                                                              // 16
  '',
].join('\n');

// control-pair: log-pii:log-injection
describe('recall gap — log injection (A1)', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('log'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE: a req.body field logged raw from a callback in the handler (NodeGoat session.js:64)', async () => {
    write(tmp, 'app/routes/session.js', NODEGOAT_LOGIN);
    const r = await run(LogPiiModule, tmp);
    const hits = failed(r, /^log-pii:log-injection:/);
    assert.deepStrictEqual(hits.map((c) => c.name), ['log-pii:log-injection:app/routes/session.js:9']);
    assert.strictEqual(hits[0].severity, 'error');
  });

  it('POSITIVE: concatenation, a template hole, and the request expression itself', () => {
    const src = [
      'app.get("/s", (req, res) => {',
      '  const q = req.query.q;',
      '  console.warn("search " + q);',
      '  console.info(`search ${q}`);',
      '  console.error("raw", req.params.id);',
      '});',
      '',
    ].join('\n');
    assert.deepStrictEqual(findLogInjection(src).map((f) => f.line), [3, 4, 5]);
  });

  it('NEGATIVE: encoded, structured, validated, re-bound, or not from the request (fastify, express)', () => {
    const src = [
      'app.post("/a", (req, res) => {',
      '  const { name, id } = req.body;',
      '  console.log("user", JSON.stringify(name));',       // JSON-encoded: CR/LF escaped
      '  console.log("user", name.replace(/[\\r\\n]/g, " "));', // sanitised
      '  request.log.info({ id }, "updated");',             // structured logger field
      '  console.log("count", items.length);',               // not request data
      '});',
      'app.post("/b", (req, res) => {',
      '  const { slug } = req.body;',
      '  if (!/^[a-z0-9-]+$/.test(slug)) return res.sendStatus(400);',
      '  console.log("slug", slug);',                        // validated first
      '});',
      'app.post("/c", (req, res) => {',
      '  let { tag } = req.body;',
      '  tag = clean(tag);',
      '  console.log("tag", tag);',                          // re-bound
      '});',
      '',
    ].join('\n');
    assert.deepStrictEqual(findLogInjection(src), []);
  });

  it('NEGATIVE: example and test directories are not production logs', async () => {
    write(tmp, 'examples/search/index.js', NODEGOAT_LOGIN);
    write(tmp, 'test/session.test.js', NODEGOAT_LOGIN);
    const r = await run(LogPiiModule, tmp);
    assert.strictEqual(failed(r, /log-injection/).length, 0);
  });

  it('NEGATIVE: `// log-safe` on the line suppresses a reviewed call', async () => {
    write(tmp, 'app/routes/session.js', NODEGOAT_LOGIN.replace('userName);\n', 'userName); // log-safe\n'));
    const r = await run(LogPiiModule, tmp);
    assert.strictEqual(failed(r, /log-injection/).length, 0);
  });
});

// ── A2 session fixation + A7 admin gate not applied (authBypass) ───────────

const NODEGOAT_SERVER_SESSION = 'const session = require("express-session");\napp.use(session({ secret: s, cookie: { secure: true } }));\n';

// control-pair: auth-bypass:session-fixation
describe('recall gap — session fixation (A2)', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('fix'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE: login writes req.session.userId without regenerate (NodeGoat session.js:116)', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER_SESSION);
    write(tmp, 'app/routes/session.js', NODEGOAT_LOGIN);
    const r = await run(AuthBypassModule, tmp);
    const hits = failed(r, /^auth-bypass:session-fixation:/);
    assert.deepStrictEqual(hits.map((c) => c.name), ['auth-bypass:session-fixation:app/routes/session.js:12']);
    assert.strictEqual(hits[0].severity, 'error');
  });

  it('POSITIVE: judged per handler — a signup that regenerates does not excuse the login', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER_SESSION);
    write(tmp, 'app/routes/session.js', NODEGOAT_LOGIN.replace(/\n\}\n$/, [
      '',
      '    this.handleSignup = (req, res) => {',
      '        const { password } = req.body;',
      '        req.session.regenerate(() => { req.session.userId = 1; res.redirect("/"); });',
      '    };',
      '}',
      '',
    ].join('\n')));
    const r = await run(AuthBypassModule, tmp);
    assert.deepStrictEqual(failed(r, /session-fixation/).map((c) => c.name), ['auth-bypass:session-fixation:app/routes/session.js:12']);
  });

  it('NEGATIVE: regenerate before the write (expressjs/express examples/auth shape, in app code)', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER_SESSION);
    write(tmp, 'app/routes/login.js', [
      'app.post("/login", function (req, res, next) {',
      '  authenticate(req.body.username, req.body.password, function (err, user) {',
      '    req.session.regenerate(function () {',
      '      req.session.user = user;',
      '      res.redirect("back");',
      '    });',
      '  });',
      '});',
      '',
    ].join('\n'));
    const r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 0);
  });

  it('NEGATIVE: passport req.login, a helper that regenerates, a logout reset, a non-login write', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER_SESSION);
    write(tmp, 'app/auth.js', [
      'function startSession(req, user, done) {',
      '  req.session.regenerate((err) => { req.session.userId = user.id; done(err); });',
      '}',
      'app.post("/login", (req, res) => {',
      '  check(req.body.password, (user) => startSession(req, user, () => res.redirect("/")));',
      '});',
      'app.post("/sso", (req, res) => {',
      '  verify(req.body.password, (user) => req.login(user, () => { req.session.user = user; }));',
      '});',
      'app.post("/logout", (req, res) => {',
      '  const password = null;',
      '  req.session.user = null;',
      '});',
      'app.get("/count", (req, res) => { req.session.views = (req.session.views || 0) + 1; });',
      '',
    ].join('\n'));
    const r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 0);
  });

  it('NEGATIVE: cookie-session has no server-side id to fix', async () => {
    write(tmp, 'server.js', 'const session = require("cookie-session");\napp.use(session({ keys }));\n');
    write(tmp, 'app/routes/session.js', NODEGOAT_LOGIN);
    const r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 0);
  });
});

const NODEGOAT_ADMIN_GATE = [
  'function SessionHandler(db) {',
  '    this.isAdminUserMiddleware = (req, res, next) => {',
  '        userDAO.getUserById(req.session.userId, (err, user) => user && user.isAdmin ? next() : res.redirect("/login"));',
  '    };',
  '    this.login = (req, res) => res.redirect(user.isAdmin ? "/benefits" : "/dashboard");',
  '}',
  '',
].join('\n');
const routes = (benefits) => [
  'const SessionHandler = require("./session");',             // 1
  'module.exports = (app, db) => {',                           // 2
  '    const sessionHandler = new SessionHandler(db);',        // 3
  '    const isLoggedIn = sessionHandler.isLoggedInMiddleware;', // 4
  '    const isAdmin = sessionHandler.isAdminUserMiddleware;',  // 5
  '    app.get("/dashboard", isLoggedIn, dash);',              // 6
  `    app.get("/benefits", ${benefits});`,                    // 7
  `    app.post("/benefits", ${benefits});`,                   // 8
  '};',
  '',
].join('\n');

// control-pair: auth-bypass:admin-gate-unapplied
describe('recall gap — admin gate defined but not applied (A7)', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('admin'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE: the admin landing page registered without the admin gate (NodeGoat index.js:55, :56)', async () => {
    write(tmp, 'app/routes/session.js', NODEGOAT_ADMIN_GATE);
    write(tmp, 'app/routes/index.js', routes('isLoggedIn, benefitsHandler.displayBenefits'));
    const r = await run(AuthBypassModule, tmp);
    const hits = failed(r, /^auth-bypass:admin-gate-unapplied:/);
    assert.deepStrictEqual(hits.map((c) => c.name), [
      'auth-bypass:admin-gate-unapplied:app/routes/index.js:7',
      'auth-bypass:admin-gate-unapplied:app/routes/index.js:8',
    ]);
    assert.ok(hits.every((c) => c.severity === 'error'));
  });

  it('NEGATIVE: the gate applied (NodeGoat\'s own fix), by alias or by name', async () => {
    write(tmp, 'app/routes/session.js', NODEGOAT_ADMIN_GATE);
    write(tmp, 'app/routes/index.js', routes('isLoggedIn, isAdmin, benefitsHandler.displayBenefits'));
    let r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /admin-gate-unapplied/).length, 0);
    write(tmp, 'app/routes/index.js', routes('sessionHandler.isAdminUserMiddleware, h'));
    r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /admin-gate-unapplied/).length, 0);
  });

  it('NEGATIVE: no admin gate exists, or no redirect is chosen by the admin flag', async () => {
    write(tmp, 'app/routes/session.js', NODEGOAT_ADMIN_GATE.replace(/    this\.isAdminUserMiddleware[\s\S]*?\n    \};\n/, ''));
    write(tmp, 'app/routes/index.js', routes('isLoggedIn, h'));
    let r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /admin-gate-unapplied/).length, 0, 'no gate');
    write(tmp, 'app/routes/session.js', NODEGOAT_ADMIN_GATE.replace('user.isAdmin ? "/benefits" : "/dashboard"', '"/dashboard"'));
    r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /admin-gate-unapplied/).length, 0, 'no admin destination');
  });

  it('NEGATIVE: the redirect only in a comment is not a destination', async () => {
    write(tmp, 'app/routes/session.js', NODEGOAT_ADMIN_GATE.replace('this.login = (req, res) => res.redirect(user.isAdmin ? "/benefits" : "/dashboard");', '// res.redirect(user.isAdmin ? "/benefits" : "/dashboard");'));
    write(tmp, 'app/routes/index.js', routes('isLoggedIn, h'));
    const r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /admin-gate-unapplied/).length, 0);
  });
});

// ── A3/A5 cookie flags + A6 plain HTTP (cookieSecurity) ────────────────────

const NODEGOAT_SERVER = [
  'const express = require("express");',             // 1
  'const http = require("http");',                   // 2
  'const session = require("express-session");',     // 3
  'const app = express();',                          // 4
  'app.use(session({',                               // 5
  '    secret: cookieSecret,',                       // 6
  '    saveUninitialized: true,',                    // 7
  '    resave: true',                                // 8
  '    /*',                                          // 9
  '    cookie: { httpOnly: true, secure: true }',    // 10
  '    */',                                          // 11
  '}));',                                            // 12
  '// Insecure HTTP connection',                     // 13
  'http.createServer(app).listen(port);',            // 14
  '/*',                                              // 15
  'const https = require("https");',                 // 16
  'https.createServer(httpsOptions, app).listen(port);', // 17
  '*/',                                              // 18
  '',
].join('\n');

// control-pair: cookie-sec:js-session-cleartext
// control-pair: cookie-sec:js-session-cleartext-listener
describe('recall gap — session cookie and server over plain HTTP (A3, A6)', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('tls'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE: no secure flag, only http.createServer, TLS only in a comment (NodeGoat server.js:78, :145) — a WARNING, not a failed build', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER);
    const r = await run(CookieSecurityModule, tmp);
    assert.deepStrictEqual(failed(r, /^cookie-sec:js-session-cleartext:/).map((c) => [c.name, c.severity]), [['cookie-sec:js-session-cleartext:server.js:5', 'warning']]);
    assert.deepStrictEqual(failed(r, /^cookie-sec:js-session-cleartext-listener:/).map((c) => [c.name, c.severity]), [['cookie-sec:js-session-cleartext-listener:server.js:14', 'warning']]);
    assert.strictEqual(failed(r, /js-session-secure-absent/).length, 0, 'never the warning and the error for one line');
  });

  it('NEGATIVE: TLS in live code anywhere — https server, https module, or a declared proxy', async () => {
    for (const tls of [
      'https.createServer(opts, app).listen(443);\n',
      'const https = require("https");\n',
      'app.set("trust proxy", 1);\n',
    ]) {
      write(tmp, 'server.js', NODEGOAT_SERVER);
      write(tmp, 'lib/tls.js', tls);
      const r = await run(CookieSecurityModule, tmp);
      assert.strictEqual(failed(r, /cleartext/).length, 0, tls);
      assert.strictEqual(failed(r, /js-session-secure-absent/).length, 1, `${tls} — still the warning`);
    }
  });

  it('NEGATIVE: secure: true set, or no server the app starts itself (app.listen behind a platform)', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER.replace('    resave: true', '    resave: true, cookie: { secure: true }'));
    let r = await run(CookieSecurityModule, tmp);
    assert.strictEqual(failed(r, /cleartext|secure-absent/).length, 0);
    write(tmp, 'server.js', NODEGOAT_SERVER.replace('http.createServer(app).listen(port);', 'app.listen(port);'));
    r = await run(CookieSecurityModule, tmp);
    assert.strictEqual(failed(r, /cleartext/).length, 0);
    assert.strictEqual(failed(r, /js-session-secure-absent/)[0].severity, 'warning');
  });

  it('NEGATIVE: an example app (expressjs/express examples/session) stays info', async () => {
    write(tmp, 'examples/session/index.js', NODEGOAT_SERVER);
    const r = await run(CookieSecurityModule, tmp);
    assert.strictEqual(failed(r, /cleartext/).length, 0);
    assert.strictEqual(failed(r, /js-session-secure-absent/)[0].severity, 'info');
  });
});

// ── review of PR 7022: the safe idioms the first cut blocked on ─────────────
//
// Each block pairs the idiom a reviewer wrote with the line that must keep
// firing (control pair, Doctrine #3). The firing controls above are the
// positive side; every case below is the quiet side, with its own positive
// beside it so "quiet" cannot mean "the rule stopped working".

const errors = (r, re) => failed(r, re).filter((c) => c.severity === 'error');

// control-pair: security:plaintext-password-stored
describe('review 7022 — a stored password is answered by a hash hook in ANOTHER file, or an identity provider', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('hook'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const SERVICE = 'class UsersService {\n  async register(email, password) {\n    return this.repo.save({ email, password });\n  }\n}\nmodule.exports = { UsersService };\n';

  it('POSITIVE (control): repo.save({ email, password }) with no hash anywhere in the repo still fires', async () => {
    write(tmp, 'users.service.js', SERVICE);
    write(tmp, 'user.entity.js', 'class User { name() { return this.email; } }\nmodule.exports = { User };\n');
    const r = await run(SecurityModule, tmp);
    assert.strictEqual(errors(r, /^security:plaintext-password-stored:users\.service\.js:3$/).length, 1);
  });

  it('NEGATIVE: the entity in another file hashes its own password (this.password = await bcrypt.hash)', async () => {
    write(tmp, 'users.service.js', SERVICE);
    write(tmp, 'user.entity.js', 'const bcrypt = require("bcrypt");\nclass User { async hashPassword() { this.password = await bcrypt.hash(this.password, 12); } }\nmodule.exports = { User };\n');
    const r = await run(SecurityModule, tmp);
    assert.strictEqual(failed(r, /plaintext-password-stored/).length, 0);
  });

  it('NEGATIVE: @BeforeInsert / pre("save") / beforeCreate hooks that hash', async () => {
    const hooks = {
      'user.entity.ts': 'import * as bcrypt from "bcrypt";\n@Entity() export class User {\n  @BeforeInsert() async hash() { this.password = await bcrypt.hash(this.password, 10); }\n}\n',
      'user.model.js': 'const bcrypt = require("bcrypt");\nuserSchema.pre("save", async function () { this.password = await bcrypt.hash(this.password, 12); });\n',
      'user.js': 'const argon2 = require("argon2");\nUser.init({}, { hooks: { beforeCreate: async (u) => { u.password = await argon2.hash(u.password); } } });\n',
    };
    for (const [name, body] of Object.entries(hooks)) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      write(tmp, 'users.service.js', SERVICE);
      write(tmp, name, body);
      const r = await run(SecurityModule, tmp);
      assert.strictEqual(failed(r, /plaintext-password-stored/).length, 0, name);
    }
  });

  it('NEGATIVE: a hook NAME in a comment, with no hashing, answers nothing', async () => {
    write(tmp, 'users.service.js', SERVICE);
    write(tmp, 'user.entity.js', '// the @BeforeInsert hook hashes this (it does not)\nclass User {}\nmodule.exports = { User };\n');
    const r = await run(SecurityModule, tmp);
    assert.strictEqual(errors(r, /plaintext-password-stored/).length, 1);
  });

  it('NEGATIVE: an identity provider hashes it (management.users.create with a connection)', () => {
    const idp = [
      'async function provision(management, email, password) {',
      '  return management.users.create({ email, password, connection: "Username-Password-Authentication" });',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(findPasswordDefects(idp), []);
    const cognito = 'async function add(cognito, email, password) {\n  return cognito.users.create({ email, password });\n}\n';
    assert.deepStrictEqual(findPasswordDefects(cognito), [], 'receiver names the provider');
    const ours = 'async function add(db, email, password) {\n  return db.users.create({ email, password });\n}\n';
    assert.deepStrictEqual(findPasswordDefects(ours).map((d) => d.rule), ['plaintext-password-stored'], 'control: our own table still fires');
  });
});

// control-pair: security:plaintext-password-compare
describe('review 7022 — two bare parameters are a stored comparison only with a stored-side fact', () => {
  it('NEGATIVE: a signup form checks two inputs (password, confirmPassword)', () => {
    const src = 'function passwordsMatch(password, confirmPassword) {\n  return password === confirmPassword;\n}\nconst verifyPassword = (password, verify) => password === verify;\n';
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('NEGATIVE: a confirm-named operand never makes a stored comparison, even beside a stored-side name', () => {
    // Pins the confirm-operand exemption on its own: without it, the stored-side
    // name `fromDB` would make this fire (review 7022 round 2, surviving mutant).
    const src = 'function comparePassword(fromDB, confirmPassword) {\n  return fromDB === confirmPassword;\n}\n';
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('NEGATIVE: two anonymous parameters with nothing saying which is stored', () => {
    const src = 'function comparePasswords(a, b) {\n  return a === b;\n}\n';
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('POSITIVE (control): a stored-side name, or a call passing user.password, still fires', () => {
    const named = 'function comparePassword(fromDB, fromUser) {\n  return fromDB === fromUser;\n}\n';
    assert.deepStrictEqual(findPasswordDefects(named).map((d) => d.rule), ['plaintext-password-compare']);
    const called = 'function comparePasswords(a, b) {\n  return a === b;\n}\nfunction login(user, password) {\n  return comparePasswords(password, user.password);\n}\n';
    assert.deepStrictEqual(findPasswordDefects(called).map((d) => d.rule), ['plaintext-password-compare']);
  });
});

// control-pair: security:weak-password-policy
describe('review 7022 — a charset check beside a real length check is not a weak policy', () => {
  const policy = (rule, extra = '') => [
    `const PASSWORD_RE = ${rule};`,
    'function validatePassword(password) {',
    extra,
    '  if (!PASSWORD_RE.test(password)) return "bad";',
    '  return null;',
    '}',
    '',
  ].join('\n');

  it('NEGATIVE: charset-only /^[\\w!@#$%^&*()\\-+=]+$/ after `password.length < 12` states no length of its own', () => {
    const src = policy('/^[\\w!@#$%^&*()\\-+=]+$/', '  if (password.length < 12) return "short";');
    assert.deepStrictEqual(findPasswordDefects(src), []);
  });

  it('NEGATIVE: a charset `+` / `*` pattern is never an explicit short bound', () => {
    assert.deepStrictEqual(findPasswordDefects(policy('/^\\S+$/')), []);
    assert.deepStrictEqual(findPasswordDefects(policy('/^.*$/')), []);
  });

  it('NEGATIVE: an explicit {1,20} bound while the same file enforces password.length >= 8', () => {
    const src = policy('/^.{1,20}$/', '  if (password.length >= 8 === false) return "short";');
    assert.deepStrictEqual(findPasswordDefects(src), []);
    assert.deepStrictEqual(findPasswordDefects(policy('/^.{1,20}$/', '  if (12 > password.length) return "short";')), []);
  });

  it('POSITIVE (control): the explicit {1,20} bound with no length check anywhere, or only a bound under 8', () => {
    assert.deepStrictEqual(findPasswordDefects(policy('/^.{1,20}$/')).map((d) => d.rule), ['weak-password-policy']);
    assert.deepStrictEqual(findPasswordDefects(policy('/^.{1,20}$/', '  if (password.length < 4) return "short";')).map((d) => d.rule), ['weak-password-policy']);
  });
});

// control-pair: log-pii:log-injection
describe('review 7022 — log injection: validated by a call, and only a body payload blocks', () => {
  it('NEGATIVE: the id was checked by a validator call before it was logged', () => {
    for (const check of [
      'if (!mongoose.isValidObjectId(id)) return res.sendStatus(400);',
      'if (!validator.isUUID(id)) return res.sendStatus(400);',
      'if (!ObjectId.isValid(id)) return res.sendStatus(400);',
      'if (Number.isNaN(Number(id))) return res.sendStatus(400);',
      'const n = parseInt(id, 10); if (isNaN(n)) return res.sendStatus(400);',
    ]) {
      const src = ['app.get("/users/:id", (req, res) => {', '  const id = req.params.id;', `  ${check}`, '  console.log("fetching user", id);', '});', ''].join('\n');
      assert.deepStrictEqual(findLogInjection(src), [], check);
    }
  });

  it('POSITIVE (control): the same handler with no validation still reports, with the part it came from', () => {
    const src = 'app.get("/users/:id", (req, res) => {\n  const id = req.params.id;\n  console.log("fetching user", id);\n});\n';
    assert.deepStrictEqual(findLogInjection(src).map((f) => [f.line, f.part]), [[3, 'params']]);
  });

  it('severity: req.body is an error (NodeGoat), query / params are warnings', async () => {
    const tmp = tmpRoot('sev');
    try {
      write(tmp, 'app/body.js', 'app.post("/a", (req, res) => {\n  const { userName } = req.body;\n  console.log("bad login", userName);\n});\n');
      write(tmp, 'app/query.js', 'app.get("/b", (req, res) => {\n  const { page, limit } = req.query;\n  console.log(`page=${page} limit=${limit}`);\n});\n');
      write(tmp, 'app/params.js', 'app.get("/c/:id", (req, res) => {\n  console.error("failed for " + req.params.id);\n});\n');
      const r = await run(LogPiiModule, tmp);
      const sev = Object.fromEntries(failed(r, /^log-pii:log-injection:/).map((c) => [c.file, c.severity]));
      assert.deepStrictEqual(sev, { 'app/body.js': 'error', 'app/query.js': 'warning', 'app/params.js': 'warning' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// control-pair: auth-bypass:session-fixation
describe('review 7022 — session fixation needs a login, not any handler that checks a password', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('fixshape'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const CHANGE_PASSWORD = [
    'const requireAuth = (req, res, next) => (req.session.userId ? next() : res.sendStatus(401));',
    'router.post("/account/password", requireAuth, async (req, res) => {',
    '  const { currentPassword, newPassword } = req.body;',
    '  const user = await db.users.findById(req.session.userId);',
    '  if (!(await bcrypt.compare(currentPassword, user.passwordHash))) return res.sendStatus(403);',
    '  req.session.email = user.email;',
    '  res.sendStatus(204);',
    '});',
    '',
  ].join('\n');

  it('NEGATIVE: a change-password handler that reads req.session.userId first (and the name says so)', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER_SESSION);
    write(tmp, 'routes/account.js', CHANGE_PASSWORD);
    let r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 0, 'named');
    // Unnamed route: the identity read before the write is the evidence.
    write(tmp, 'routes/account.js', CHANGE_PASSWORD.replace('"/account/password"', '"/p"'));
    r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 0, 'unnamed, session read first');
  });

  it('POSITIVE (control): the same body on a /login route fires, and so does an unnamed handler that reads no session', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER_SESSION);
    write(tmp, 'routes/account.js', CHANGE_PASSWORD.replace('"/account/password"', '"/login"'));
    let r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 1, 'named login');
    write(tmp, 'routes/account.js', [
      'router.post("/p", async (req, res) => {',
      '  const { email, password } = req.body;',
      '  const user = await db.users.findByEmail(email);',
      '  if (!(await bcrypt.compare(password, user.passwordHash))) return res.sendStatus(401);',
      '  req.session.userId = user.id;',
      '  res.redirect("/");',
      '});',
      '',
    ].join('\n'));
    r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 1, 'credential check, no prior identity read');
  });

  it('NEGATIVE: a login that rotates the id through a shared lib (sessionLib.rotate(req))', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER_SESSION);
    write(tmp, 'routes/login.js', [
      'router.post("/login", async (req, res) => {',
      '  const { email, password } = req.body;',
      '  const user = await db.users.findByEmail(email);',
      '  if (!user || !(await bcrypt.compare(password, user.passwordHash))) return res.sendStatus(401);',
      '  await sessionLib.rotate(req);',
      '  req.session.userId = user.id;',
      '  res.redirect("/");',
      '});',
      '',
    ].join('\n'));
    const r = await run(AuthBypassModule, tmp);
    assert.strictEqual(failed(r, /session-fixation/).length, 0);
  });
});

// control-pair: cookie-sec:js-session-cleartext
// control-pair: cookie-sec:js-session-cleartext-listener
describe('review 7022 — no TLS in the code is not proof of cleartext (a load balancer terminates it)', () => {
  let tmp;
  beforeEach(() => { tmp = tmpRoot('lb'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('NEGATIVE: express-session without `secure` and http.createServer(app) for socket.io never errors', async () => {
    write(tmp, 'server.js', [
      'const http = require("http");',
      'const session = require("express-session");',
      'const { Server } = require("socket.io");',
      'const sessionMiddleware = session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false, cookie: { maxAge: 3600000, httpOnly: true } });',
      'app.use(sessionMiddleware);',
      'const server = http.createServer(app);   // TLS is terminated at the load balancer',
      'const io = new Server(server);',
      'server.listen(8080);',
      '',
    ].join('\n'));
    const r = await run(CookieSecurityModule, tmp);
    assert.strictEqual(errors(r, /cookie-sec:/).length, 0, 'no error-severity cookie finding');
    assert.ok(failed(r, /cleartext/).every((c) => c.severity === 'warning'));
    assert.ok(failed(r, /cleartext/).length >= 1, 'control: the finding is still reported, as a warning');
  });
});
