'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CookieSecurityModule = require('../src/modules/cookie-security');

function runMod(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ast-cookie-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const mod = new CookieSecurityModule();
    const checks = [];
    return mod.run({ addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) }, { projectRoot: root })
      .then(() => checks.filter((c) => c.passed === false && c.name.startsWith('cookie-sec:')))
      .finally(() => fs.rmSync(root, { recursive: true, force: true }));
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

describe('AST cookie & session prover — control pairs', () => {
  it('FIRES on shorthand/const indirection, string-concat weak secret, sameSite:none without secure, and indirect session(cfg)', async () => {
    const hits = await runMod({
      'src/auth.js': [
        "const session = require('express-session');",
        'const httpOnly = false;',
        'const secureFlag = !true;',
        'const secret = "keyboard " + "cat";',
        'const sessCfg = { secret, cookie: { httpOnly } };',
        'app.use(session(sessCfg));',
        'res.cookie("sid", tok, { secure: secureFlag });',
        'res.cookie("cross", tok, { sameSite: "none" });',
      ].join('\n'),
    });
    const ids = hits.map((h) => h.name.split(':')[1]).sort();
    assert.deepStrictEqual(ids, [
      'js-httponly-false',
      'js-samesite-none-insecure',
      'js-secure-false',
      'js-session-secure-absent',
      'js-weak-secret',
    ]);
  });

  it('QUIET on TypeScript interfaces/types, safe const values, sameSite:none WITH secure:true, and CSRF cookie with const name', async () => {
    const hits = await runMod({
      'src/safe.ts': [
        'export interface LegacyCookieOpts {',
        '  httpOnly: false;',
        '  secure: false;',
        '  secret: "changeme";',
        '}',
        'const httpOnly = true;',
        'const CSRF_COOKIE = "csrf_token";',
        'res.cookie(CSRF_COOKIE, tok, { httpOnly: false, secure: true });',
        'res.cookie("sid", tok, { httpOnly, secure: true, sameSite: "none" });',
      ].join('\n'),
    });
    assert.strictEqual(hits.length, 0, `unexpected findings: ${JSON.stringify(hits)}`);
  });
});
