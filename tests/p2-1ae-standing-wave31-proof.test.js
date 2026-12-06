'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { findPasswordDefects, hashesPasswordOnModel } = require(path.join(ROOT, 'src', 'core', 'password-rules.js'));
const CookieSecurityModule = require(path.join(ROOT, 'src', 'modules', 'cookie-security.js'));
const SecurityModule = require(path.join(ROOT, 'src', 'modules', 'security.js'));

const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1ae-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1ae-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');

const PROMOTED = [
  'cookie-sec:js-session-cleartext',
  'security:plaintext-password-stored',
];

const normSlug = (s) => {
  const m = String(s || '').match(/github\.com\/([^/\s]+\/[^/\s#?]+)|^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/);
  return (m ? (m[1] || m[2]) : '').replace(/\.git$/i, '').toLowerCase();
};

async function runMod(Mod, files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w31-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    const checks = [];
    await new Mod().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp, hosted: true, getModuleConfig: () => ({}) });
    return checks.filter((c) => !c.passed);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

describe('P2.1ae (Wave 31 / GT-F.322) JS/TS Web AppSec standing expansion & FP fixes', () => {
  it('promotes both rules to proven with n >= 73, WLB >= 0.95, controlPair === true, fp === 0', () => {
    const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp === 0, `${ruleId}: ${JSON.stringify(e)}`);
    }
  });

  it('has zero holdout overlap, pinned 40-hex SHAs, >= 10 negative controls, and <= 2 TP per (rule, repo)', () => {
    const vDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const hSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual([...vDoc.apply].sort(), PROMOTED);
    const counts = new Map();
    for (const v of vDoc.verdicts) {
      assert.ok(!hSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const k = `${v.rule}\u0000${v.repo}`;
      const n = (counts.get(k) || 0) + 1;
      assert.ok(n <= 2, `ADR-034 cap exceeded: ${k}`);
      counts.set(k, n);
    }
    assert.ok(pDoc.negativeControls.cleanRepos >= 10 && pDoc.negativeControls.falseBlocks === 0);
    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 150);
    for (const r of [...pDoc.repositories, ...(pDoc.negativeControlRepos || [])]) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !hSet.has(normSlug(r.url || r.slug)), `bad repo entry: ${r.slug}`);
    }
  });

  // control-pair: security:plaintext-password-compare
  it('security:plaintext-password-compare control pair + env/config secret FP regression', () => {
    for (const bad of [
      'app.post("/login", (req, res) => { if (user.password === req.body.password) res.ok(); });',
      'function auth(u, password) { return u.password === password; }',
    ]) assert.equal(findPasswordDefects(bad).filter((f) => f.rule === 'plaintext-password-compare').length, 1);
    for (const safe of [
      'function auth(username, password) { return process.env.USERNAME == username && process.env.PASSWORD == password; }',
      'function auth(password) { return config.password === password; }',
      'async function auth(user, req) { return bcrypt.compare(req.body.password, user.password); }',
    ]) assert.equal(findPasswordDefects(safe).filter((f) => f.rule === 'plaintext-password-compare').length, 0);
  });

  // control-pair: security:plaintext-password-stored
  it('security:plaintext-password-stored control pair + DTO, bound-mutation & hook hashing regressions', async () => {
    for (const bad of [
      'app.post("/reg", (req) => User.create({ email: req.body.email, password: req.body.password }));',
      'app.post("/reg", (req) => { const u = { email: req.body.email, password: req.body.password }; User.insertOne(u); });',
      'function mk(username, password) { const user = { username, password }; user.password = password.trim(); models.User.create(user); }',
      'function mk(username, password) { const user = { username, password }; const hash = password.trim(); user.password = hash; models.User.create(user); }',
      'function mk(username, password) { const user = { username, password }; user.password = hash; models.User.create(user); }',
      'function mk(u, password) { const user = { u, password }; async.waterfall([(cb) => cb(null, password.trim()), (hash, cb) => { user.password = hash; models.User.create(user, cb); }]); }',
    ]) assert.equal(findPasswordDefects(bad).filter((f) => f.rule === 'plaintext-password-stored').length, 1, bad);
    for (const safe of [
      'app.post("/reg", (req) => { const { email, password } = req.body; return RegisterUserDto.create({ email, password }); });',
      'function mk(username, password) { const user = { username, password }; user.password = generateHash(password); models.User.create(user); }',
      'function mk(username, password) { const user = { username, password }; const hashed = encryptPassword(password); user.password = hashed; models.User.create(user); }',
      'function mk(u, password) { const user = { u, password }; async.waterfall([(cb) => models.User.encryptPassword(user.password, cb), (hash, cb) => { user.password = hash; models.User.create(user, cb); }]); }',
    ]) assert.equal(findPasswordDefects(safe).filter((f) => f.rule === 'plaintext-password-stored').length, 0, safe);
    for (const model of [
      'const bcrypt = require("bcrypt-nodejs");\nUser.hook("beforeCreate", (u) => { u.password = u.generateHash(u.password); });\nfunction g(p){ return bcrypt.hashSync(p); }',
      'const bcrypt = require("bcrypt-nodejs");\nconst pHash = Promise.promisify(bcrypt.hash);\nUser.beforeCreate((u) => pHash(u.password).then((h) => { u.password = h; }));',
      'const bcrypt = require("bcrypt");\nUser.prototype = { create: function(body, cb) { body.password = bcrypt.hashSync(body.password, 10); pool.query(sql, cb); } };',
      'const bcrypt = require("bcrypt");\nvar User = { create: function(body) { body.password = bcrypt.hashSync(body.password, 10); } };\nmodule.exports = User;',
    ]) assert.equal(hashesPasswordOnModel(model), true, model);
    for (const nonModel of [
      'const bcrypt = require("bcrypt");\nasync function register(req, res) { user.password = await bcrypt.hash(req.body.password, 10); await db.save(user); }',
      'const bcrypt = require("bcrypt");\nconst C = { create: async (req, res) => { const u = { ...req.body }; u.password = await bcrypt.hash(req.body.password, 10); await User.create(u); } };\nmodule.exports = C;',
      'const bcrypt = require("bcrypt");\nUser.prototype = { create: function(body) { body.password = body.password.trim(); }, login: (u, p) => bcrypt.compareSync(p, u.password) };',
    ]) assert.equal(hashesPasswordOnModel(nonModel), false, nonModel);
    const quiet = await runMod(SecurityModule, {
      'routes/reg.js': 'app.post("/reg", (req) => User.create({ email: req.body.email, password: req.body.password }));',
      'models/user.js': 'const bcrypt = require("bcrypt");\nUser.hook("beforeCreate", (u) => { u.password = u.generateHash(u.password); });\nfunction g(p){ return bcrypt.hashSync(p); }',
    });
    assert.equal(quiet.filter((c) => c.name.startsWith('security:plaintext-password-stored')).length, 0);
    const adminBypass = await runMod(SecurityModule, {
      'routes/auth.js': 'const bcrypt = require("bcrypt");\nasync function register(req, res) { const user = { email: req.body.email, password: req.body.password }; user.password = await bcrypt.hash(req.body.password, 12); await db.save(user); }',
      'routes/admin.js': 'app.post("/admin", (req, res) => User.create({ email: req.body.email, password: req.body.password }));',
    });
    assert.deepEqual(adminBypass.filter((c) => c.name.startsWith('security:plaintext-password-stored')).map((c) => c.name), ['security:plaintext-password-stored:routes/admin.js:1']);
  });

  // control-pair: cookie-sec:js-session-cleartext
  it('cookie-sec:js-session-cleartext control pair + proxy:true & monorepo package-scope FP regressions', async () => {
    const bad = await runMod(CookieSecurityModule, {
      'app.js': 'const http = require("http"), session = require("express-session");\napp.use(session({ secret: process.env.S }));\nhttp.createServer(app).listen(3000);\n',
    });
    assert.equal(bad.filter((c) => c.name.startsWith('cookie-sec:js-session-cleartext:')).length, 1);
    const proxyOk = await runMod(CookieSecurityModule, {
      'app.js': 'const http = require("http"), session = require("express-session");\napp.use(session({ secret: process.env.S, proxy: true }));\nhttp.createServer(app).listen(3000);\n',
    });
    assert.equal(proxyOk.filter((c) => c.name.startsWith('cookie-sec:js-session-cleartext')).length, 0);
    const monorepoOk = await runMod(CookieSecurityModule, {
      'svc-a/package.json': '{"name":"a"}',
      'svc-a/app.js': 'const session = require("express-session");\napp.use(session({ secret: process.env.S }));\n',
      'svc-b/package.json': '{"name":"b"}',
      'svc-b/server.js': 'const http = require("http");\nhttp.createServer((req, res) => res.end()).listen(3000);\n',
    });
    assert.equal(monorepoOk.filter((c) => c.name.startsWith('cookie-sec:js-session-cleartext')).length, 0);
  });
});
