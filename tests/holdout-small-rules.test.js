'use strict';
// Holdout false positives (2026-11-24): nine small rules fired on code from
// repos the engine had never seen. Each block is a control pair: the holdout
// repro goes quiet, the real defect beside it keeps firing.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MODS = {
  tls: require('../src/modules/tls-security'),
  a11y: require('../src/modules/accessibility'),
  seo: require('../src/modules/seo'),
  syntax: require('../src/modules/syntax'),
  money: require('../src/modules/money-float'),
  cookie: require('../src/modules/cookie-security'),
  pii: require('../src/modules/data-integrity'),
  bash: require('../src/modules/bash-safety'),
  env: require('../src/modules/env-vars'),
};

async function scan(mod, files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hold-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), body);
    }
    const checks = [];
    await new MODS[mod]().run(
      { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } },
      { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } },
    );
    return checks.filter((c) => !c.passed && c.severity !== 'info' && c.severity !== 'warning').map((c) => c.name.replace(/\\/g, '/'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
const has = (names, re) => names.some((n) => re.test(n));

describe('tlsSecurity py: an explicit verify opt-out branch', () => {
  const httpx = 'import ssl\ndef make(verify):\n    if verify is False:\n        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)\n        ctx.check_hostname = False\n        ctx.verify_mode = ssl.CERT_NONE\n    return ctx\n';
  it('QUIET: inside `if verify is False`', async () => {
    assert.deepStrictEqual((await scan('tls', { 'lib/config.py': httpx })).filter((n) => /py-(cert-none|check-hostname)/.test(n)), []);
  });
  it('QUIET: else branch of an `if ... verify:`', async () => {
    const src = 'def f(conn, verify):\n    if url.startswith("https") and verify:\n        conn.cert_reqs = "CERT_REQUIRED"\n    else:\n        conn.cert_reqs = "CERT_NONE"\n';
    assert.deepStrictEqual((await scan('tls', { 'lib/a.py': src })).filter((n) => /py-cert-none/.test(n)), []);
  });
  it('FIRES: the same lines unconditionally', async () => {
    const r = await scan('tls', { 'lib/config.py': 'import ssl\nctx = ssl.SSLContext()\nctx.check_hostname = False\nctx.verify_mode = ssl.CERT_NONE\n' });
    assert.ok(has(r, /py-check-hostname-false/) && has(r, /py-cert-none/));
  });
  it('FIRES: under a branch that is not about verification', async () => {
    const r = await scan('tls', { 'lib/config.py': 'import ssl\nif debug:\n    ctx.check_hostname = False\n    ctx.verify_mode = ssl.CERT_NONE\n' });
    assert.ok(has(r, /py-check-hostname-false/) && has(r, /py-cert-none/));
  });
  it('FIRES: the verifying arm of `if verify:` / `if not insecure:`', async () => {
    const a = await scan('tls', { 'a.py': 'import ssl\ndef f(verify):\n    if verify:\n        ctx.check_hostname = False\n' });
    assert.ok(has(a, /py-check-hostname-false/));
    const b = await scan('tls', { 'a.py': 'import ssl\ndef f(insecure):\n    if not insecure:\n        ctx.verify_mode = ssl.CERT_NONE\n' });
    assert.ok(has(b, /py-cert-none/));
  });
  it('QUIET: `if not verify:` and `if insecure:`', async () => {
    const a = await scan('tls', { 'a.py': 'import ssl\ndef f(verify):\n    if not verify:\n        ctx.check_hostname = False\n' });
    const b = await scan('tls', { 'a.py': 'import ssl\ndef f(insecure):\n    if insecure:\n        ctx.check_hostname = False\n' });
    assert.deepStrictEqual(a.concat(b).filter((n) => /py-check-hostname/.test(n)), []);
  });
  it('FIRES: unconditional verify=False and unverified context', async () => {
    const r = await scan('tls', { 'lib/a.py': 'import requests, ssl\nrequests.get(u, verify=False)\nc = ssl._create_unverified_context()\n' });
    assert.ok(has(r, /py-verify-false/) && has(r, /py-unverified-context/));
  });
});

const EMAIL = '<!doctype html><html><head><title>x</title></head><body><!--[if mso | IE]><table><tr><td><![endif]--><table><tr><td>Hi</td></tr></table></body></html>';
const PAGE = '<!doctype html><html lang="en"><head><title>x</title></head><body><div>inbox</div></body></html>';
describe('a11y landmark-main + seo description: e-mail templates', () => {
  it('QUIET: email-templates directory', async () => {
    assert.deepStrictEqual((await scan('a11y', { 'backend/app/email-templates/reset.html': EMAIL })).filter((n) => /landmark-main/.test(n)), []);
    assert.deepStrictEqual((await scan('seo', { 'index.html': EMAIL.replace('Hi', 'Hello'), 'backend/app/email-templates/reset.html': EMAIL })).filter((n) => /seo:description:backend/.test(n)), []);
  });
  it('FIRES: a full page under a mail/ directory with no e-mail markup', async () => {
    assert.ok(has(await scan('a11y', { 'public/mail/index.html': PAGE }), /landmark-main/));
    assert.ok(has(await scan('a11y', { 'mailer/inbox.html': PAGE }), /landmark-main/));
  });
  it('FIRES: the same page under public/', async () => {
    assert.ok(has(await scan('a11y', { 'public/terms.html': EMAIL }), /landmark-main/));
    assert.ok(has(await scan('seo', { 'public/terms.html': EMAIL }), /seo:description:public/));
  });
});

describe('a11y invalid-role / input-label', () => {
  it('QUIET: data-role="assistant" is not a role', async () => {
    assert.deepStrictEqual((await scan('a11y', { 'c/m.tsx': 'export const M = () => <div data-role="assistant">hi</div>;\n' })).filter((n) => /invalid-role/.test(n)), []);
  });
  it('FIRES: role="assistant"', async () => {
    assert.ok(has(await scan('a11y', { 'c/m.tsx': 'export const M = () => <div role="assistant">hi</div>;\n' }), /invalid-role/));
  });
  it('QUIET: <input {...props} /> primitive', async () => {
    const r = await scan('a11y', { 'ui/input.tsx': 'export function Input(props) {\n  return <input {...props} />;\n}\n' });
    assert.deepStrictEqual(r.filter((n) => /input-label/.test(n)), []);
  });
  it('FIRES: an input with no label and no forwarded props', async () => {
    const r = await scan('a11y', { 'ui/input.tsx': 'export function Input() {\n  return <input type="text" className="x" />;\n}\n' });
    assert.ok(has(r, /input-label/));
  });
});

describe('syntax json: JSONC tsconfig under any name', () => {
  const body = '{\n  // shared\n  "compilerOptions": { "strict": true, },\n}\n';
  it('QUIET: tooling/typescript/base.json with comments', async () => {
    assert.deepStrictEqual((await scan('syntax', { 'tooling/typescript/base.json': body })).filter((n) => /json:/.test(n)), []);
  });
  it('FIRES: package.json with a comment, and a non-tsconfig json', async () => {
    assert.ok(has(await scan('syntax', { 'package.json': '{\n  // c\n  "name": "x"\n}\n' }), /json:package\.json/));
    assert.ok(has(await scan('syntax', { 'data/x.json': '{\n  // c\n  "a": 1,\n}\n' }), /json:data\/x\.json/));
  });
});

describe('moneyFloat arithmetic: division that is only displayed', () => {
  const H = 'import { formatPrice } from "./money";\n';
  const arith = async (body) => (await scan('money', { 'src/p.tsx': H + body })).filter((n) => /money-float:arithmetic/.test(n));
  it('QUIET: ${price / 100} as JSX text', async () => {
    assert.deepStrictEqual(await arith('export const A = () => <span>${price / 100}</span>;\n'), []);
  });
  it('QUIET: inside a locale formatter call', async () => {
    assert.deepStrictEqual(await arith('const s = convertToLocale({ amount: price / item.quantity, currency_code: c });\n'), []);
  });
  it('FIRES: stored or returned divisions', async () => {
    assert.ok((await arith('const unit = price / item.quantity;\n')).length > 0);
    assert.ok((await arith('function f(item) { return price * item.qty; }\n')).length > 0);
    assert.ok((await arith('const s = `${price / 100}`;\n')).length > 0);
    assert.ok((await arith('const stored = toAmount(price / 3);\nawait db.save(stored);\n')).length > 0);
    assert.ok((await arith('db.save({ amount: price / item.quantity });\n')).length > 0);
  });
});

describe('cookieSecurity', () => {
  const cookies = async (src, rel = 'src/a.ts') => scan('cookie', { [rel]: src });
  it('QUIET: a locale cookie with httpOnly:false', async () => {
    const r = await cookies('export async function setLocale(l) {\n  (await cookies()).set("_medusa_locale", l, { maxAge: 1, httpOnly: false, sameSite: "strict" });\n}\n');
    assert.deepStrictEqual(r.filter((n) => /js-httponly-false/.test(n)), []);
  });
  it('FIRES: a session cookie with httpOnly:false', async () => {
    const r = await cookies('res.cookie("session_id", v, { httpOnly: false });\n');
    assert.ok(has(r, /js-httponly-false/));
  });
  it('FIRES: single-token session cookie names', async () => {
    for (const n of ['PHPSESSID', 'JSESSIONID', '.ASPXAUTH', 'uid', 'ticket', 'sid', 'connect.sid']) {
      assert.ok(has(await cookies(`res.cookie('${n}', v, { httpOnly: false });\n`), /js-httponly-false/), n);
    }
  });
  it('QUIET: preference cookies', async () => {
    for (const n of ['locale', 'lang', 'theme', 'consent']) {
      assert.deepStrictEqual((await cookies(`res.cookie('${n}', v, { httpOnly: false });\n`)).filter((x) => /httponly/.test(x)), [], n);
    }
  });
  it('FIRES: unresolved cookie name', async () => {
    assert.ok(has(await cookies('res.cookie(name, v, { httpOnly: false });\n'), /js-httponly-false/));
  });
  const gen = '// This file is only used by the CLI to generate the schema.\nexport const auth = betterAuth({ secret: "secret" });\n';
  it('QUIET: generation-only script', async () => {
    assert.deepStrictEqual((await cookies(gen, 'packages/auth/script/auth-cli.ts')).filter((n) => /weak-secret/.test(n)), []);
  });
  it('FIRES: the same secret in app code, and in a script that says nothing', async () => {
    assert.ok(has(await cookies(gen, 'src/auth.ts'), /weak-secret/));
    assert.ok(has(await cookies('export const auth = betterAuth({ secret: "secret" });\n', 'scripts/serve.ts'), /weak-secret/));
  });
});

describe('dataIntegrity PII in logs: constant message', () => {
  it('QUIET: a constant string', async () => {
    const r = await scan('pii', { 'controllers/user.js': "exports.f = () => {\n  console.log('Login by email link: User not found');\n};\n" });
    assert.deepStrictEqual(r.filter((n) => /PII in logs/.test(n)), []);
  });
  it('FIRES: a constant call beside a logged value on one line', async () => {
    assert.ok(has(await scan('pii', { 'a.js': "console.log('hello'); console.log(user.email);\n" }), /PII in logs/));
  });
  it('FIRES: a logged email value and an interpolated template', async () => {
    assert.ok(has(await scan('pii', { 'a.js': "console.log('email:', user.email);\n" }), /PII in logs/));
    assert.ok(has(await scan('pii', { 'a.js': 'console.log(`email ${user.email}`);\n' }), /PII in logs/));
  });
});

describe('bashSafety pipe-true: rm of a named file', () => {
  const wf = (cmd) => `name: t\njobs:\n  b:\n    runs-on: x\n    steps:\n      - name: clean\n        run: |\n          ${cmd}\n`;
  const run = (cmd) => scan('bash', { '.github/workflows/t.yml': wf(cmd) });
  it('QUIET: rm composer.lock || true', async () => {
    assert.deepStrictEqual(await run('rm composer.lock || true # We need to install fresh.'), []);
    assert.deepStrictEqual(await run('rm -f dist/old.map || true'), []);
  });
  it('FIRES: a curl guarded by || true, and a recursive rm of a variable', async () => {
    assert.ok(has(await run('curl -sS https://example.com/deploy.sh | sh || true'), /pipe-true/));
    assert.ok(has(await run('rm -rf "$DIR" || true'), /pipe-true/));
  });
});

describe('envVars: CI-only flag read in an || chain', () => {
  const sev = async (src) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hold-env-'));
    try {
      fs.writeFileSync(path.join(tmp, '.env.example'), 'DATABASE_URL=\n');
      fs.mkdirSync(path.join(tmp, 'lib'));
      fs.writeFileSync(path.join(tmp, 'lib/constants.ts'), src);
      const out = {};
      await new MODS.env().run({ addCheck(n, p, d = {}) { const m = /missing-from-example:(.+)$/.exec(n); if (m) out[m[1]] = d.severity; } }, { projectRoot: tmp });
      return out;
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  };
  it('QUIET: Boolean(a || b || process.env.CI_PLAYWRIGHT)', async () => {
    const o = await sev('export const isTest = Boolean(\n  process.env.PLAYWRIGHT_TEST_BASE_URL || process.env.PLAYWRIGHT || process.env.CI_PLAYWRIGHT,\n);\n');
    assert.notStrictEqual(o.CI_PLAYWRIGHT, 'error');
  });
  it('FIRES: a bare unguarded read', async () => {
    const o = await sev('export const key = process.env.CI_PLAYWRIGHT_KEY.trim();\n');
    assert.strictEqual(o.CI_PLAYWRIGHT_KEY, 'error');
  });
});
