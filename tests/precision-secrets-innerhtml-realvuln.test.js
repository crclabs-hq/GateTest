// RealVuln 40-repo holdout (2026-11-29, PR 10849): unmatched findings of `secrets`,
// `security:secret` and `security:innerHTML assignment`, judged by reading the checkouts.
// Each QUIET row is the real line that was reported; each FIRES row is the nearest real defect
// beside it and must keep reporting (control pair, Doctrine 3). Every exemption is tied to the
// finding's own evidence (the value's shape, its provenance, the declared author), never to a path.
'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecretsModule = require('../src/modules/secrets');
const { VENDOR_SHAPED_TYPES } = SecretsModule;
const SecurityModule = require('../src/modules/security');
const { vendoredBundle } = require('../src/core/vendored');

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-rv-fp-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function put(files) {
  for (const e of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, e), { recursive: true, force: true });
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
    fs.writeFileSync(path.join(tmp, f), body);
  }
}
async function findings(Mod, files, prefix, tweak) {
  put(files);
  const checks = [];
  const mod = new Mod();
  if (tweak) tweak(mod);
  await mod.run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); }, addInfo() {} }, { projectRoot: tmp });
  return checks.filter((c) => !c.passed && c.name.startsWith(prefix) && !/gitignore/.test(c.name));
}
const secrets = (files) => findings(SecretsModule, files, 'secrets:');
const secuSecret = (files) => findings(SecurityModule, files, 'security:secret');
const innerHtml = (files) => findings(SecurityModule, files, 'security:innerHTML');
const KEY = 'Zq8vN3xRt7Lp2KdW';
// A live-format key, assembled at run time so no fixture line carries a scannable literal.
const LIVE_BODY = ['Zq8vN3xRt7Lp', '2KdWm5Yb9HcF'].join('');
const LIVE_KEY = ['sk', 'live', LIVE_BODY].join('_');
const LOOKAROUND_SRC = `const token = "${['sk', 'live'].join('_')}_(?=${LIVE_BODY})(.*)";\n`;

describe('secrets: values that are not credentials (RealVuln holdout)', () => {
  it('QUIET: a validator message in a password slot', async () => {
    assert.deepStrictEqual(await secrets({ 'app/login.tsx': 'errors.password = "Password is required.";\nerrors.password = "Password must be at least 8 characters.";\n' }), []);
  });
  it('FIRES: a password literal and a passphrase in the same slot', async () => {
    assert.ok((await secrets({ 'app/seed.ts': 'const PASSWORD = "Password123!";\n' })).length > 0);
    assert.ok((await secrets({ 'app/p.ts': 'errors.password = "correct horse battery staple";\n' })).length > 0);
  });
  it('QUIET: a regex fragment captured as a token value', async () => {
    assert.deepStrictEqual(await secrets({ 'core/models.py': 'clean = re.sub(r\'(?<=token:")(.*)(?=")\', "*****", q)\n' }), []);
  });
  it('FIRES: a token literal beside it', async () => {
    assert.ok((await secrets({ 'core/models.py': `token = "${KEY}"\n` })).length > 0);
  });
  it('QUIET: a connection URL whose host and port are all expansions', async () => {
    assert.deepStrictEqual(await secrets({
      'application.yml': 'url: r2dbc:postgresql://${DB_HOST:localhost}:${DB_PORT:5432}/${DB_NAME:app}\n',
      'entrypoint.sh': 'JDBC_URL="jdbc:postgresql://${DB_HOST}:${DB_PORT}/${DB_NAME}"\n',
    }), []);
  });
  it('FIRES: the same URL with a literal password', async () => {
    assert.ok((await secrets({ 'application.yml': `url: postgresql://\${DB_HOST}:5432/app?password=${KEY}\n` })).length > 0);
    assert.ok((await secrets({ 'application.yml': `url: postgresql://app:${KEY}@db.internal:5432/app\n` })).length > 0);
  });
  it('FIRES: a loopback image-default URL as an env fallback stays reported (the benchmark labels it CWE-798)', async () => {
    assert.ok((await secrets({ 'db.ts': 'export const u = process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5432/app";\n' })).length > 0);
  });
  it('FIRES: an env fallback URL carrying a real password on a named host', async () => {
    assert.ok((await secrets({ 'db.ts': `export const u = process.env.DATABASE_URL || "postgres://app:${KEY}@db.internal:5432/app";\n` })).length > 0);
  });
  it('FIRES: a live key inside lookaround syntax is not a regex fragment', async () => {
    assert.ok((await secrets({ 'k.ts': LOOKAROUND_SRC })).length > 0);
  });
  it('MUTATION: with the live-credential guard disabled the lookaround line is quieted (the control is real)', async () => {
    // The guard reads the module's vendor-shaped patterns; with only the identifier-keyed ones left it sees no live key.
    const identifierKeyedOnly = (mod) => { mod.patterns = mod.patterns.filter((p) => !VENDOR_SHAPED_TYPES.has(p.type)); };
    assert.deepStrictEqual(await findings(SecretsModule, { 'k.ts': LOOKAROUND_SRC }, 'secrets:', identifierKeyedOnly), []);
  });
  it('FIRES: a live key inside a validator-shaped sentence under errors.<slot>', async () => {
    assert.ok((await secrets({ 'k.ts': `errors.password = "Password ${LIVE_KEY} is required.";\n` })).length > 0);
  });
  it('FIRES: a live-format provider key is never quieted', async () => {
    assert.ok((await secrets({ 'k.ts': `const message = "Token is required."; const t = "ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}";\n` })).length > 0);
  });
});

describe('security:secret: a concatenation is not a literal', () => {
  it('QUIET: password: "+temporary+" (operand between two literals)', async () => {
    assert.deepStrictEqual(await secuSecret({ 'A.java': 'String m = "Temporary local password: "+temporary+". Use reset"; String s = "x password: "+temporary+". y";\n' }), []);
  });
  it('FIRES: a literal password in the same shape', async () => {
    assert.ok((await secuSecret({ 'A.java': `private static final String password = "${KEY}";\n` })).length > 0);
    assert.ok((await secuSecret({ 'a.js': `const cfg = { password: "${KEY}" };\n` })).length > 0);
  });
});

describe('innerHTML: a local built only from static text, counts and escapers', () => {
  const quiet = 'function p(rows, el) {\n  var html = "";\n  if (!rows.length) {\n    html = "<p>none</p>";\n  } else {\n    html = "<p>" + (rows.length - 1) + " lines</p>";\n  }\n  el.innerHTML = html;\n}\n';
  it('QUIET: static and numeric assignments only', async () => {
    assert.deepStrictEqual(await innerHtml({ 'a.js': quiet }), []);
  });
  it('FIRES: one assignment carries request data', async () => {
    const bad = quiet.replace('"<p>none</p>"', '"<p>" + req.query.name + "</p>"');
    assert.ok((await innerHtml({ 'a.js': bad })).length > 0);
  });
  it('FIRES: the name is a parameter, so its value comes from a caller', async () => {
    assert.ok((await innerHtml({ 'a.js': 'function p(html, el) {\n  html = "<b>x</b>";\n  el.innerHTML = html;\n}\n' })).length > 0);
  });
  it('FIRES: an assignment that runs on to the next line is only part of the value', async () => {
    assert.ok((await innerHtml({ 'a.js': 'function p(x, el) {\n  var html = "<b>" +\n    x;\n  el.innerHTML = html;\n}\n' })).length > 0);
  });
});

describe('vendored: the library banners jQuery ships', () => {
  const own = { LICENSE: 'Copyright (c) 2017 Acme Corp\n', 'package.json': '{"name":"acme-app","version":"2.0.0"}\n' };
  const min = '/*! jQuery v3.2.1 | (c) JS Foundation and other contributors | jquery.org/license */\n!function(){}();\n';
  const full = '/*!\n * jQuery JavaScript Library v3.5.1\n * Copyright JS Foundation and other contributors\n */\n(function(){})();\n';
  const root = () => { put(own); return tmp; };
  it('a minified jQuery copy, a slim build and the full source are another project\'s code', () => {
    assert.ok(vendoredBundle(root(), 'static/js/jquery-3.2.1.min.js', min));
    assert.ok(vendoredBundle(root(), 'static/jquery/jquery.slim.min.js', min.replace('3.2.1', '3.5.1')));
    assert.ok(vendoredBundle(root(), 'static/jquery/jquery.js', full));
  });
  it('CONTROL: an app file that merely opens with the banner stays the project\'s own', () => {
    assert.strictEqual(vendoredBundle(root(), 'static/js/app.js', min), null);
    assert.strictEqual(vendoredBundle(root(), 'static/js/jquery-setup.js', min), null);
  });
  it('CONTROL: a repo whose own licence names the same holder is not a vendor copy', () => {
    put({ LICENSE: 'Copyright (c) JS Foundation and contributors\n', 'package.json': '{"name":"web-kit","version":"2.0.0"}\n' });
    assert.strictEqual(vendoredBundle(tmp, 'static/js/jquery-3.2.1.min.js', min), null);
  });
});
