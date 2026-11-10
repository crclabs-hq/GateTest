'use strict';
/**
 * Source-walk guard: no code under website/app reads a customer session and
 * keys anything by its e-mail without going through the verified helper
 * (website/app/lib/verified-account(-core.js)).
 *
 *  G1 a file that calls verifyCustomerSession( must also call accountFromToken(
 *     / accountOfSession( / sessionAccount(, unless it is on ALLOWED_RAW_READERS;
 *  G2 a file that reads the customer cookie AND names a tenant key
 *     (customer_email, customerEmail, LOWER(email)) must go through the helper;
 *  G3 `currentSessionEmail` (the unverified reader) no longer exists;
 *  G4 the minters of a customer session are exactly the listed files;
 *  G5 ALLOWED_RAW_READERS only shrinks: an entry that no longer needs its
 *     exemption fails the test, so it has to be deleted.
 *
 * Every rule has a control pair: a planted source that must fail and the real
 * idiom beside it that must pass.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
function code(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
}

const RAW_READ = /\bverifyCustomerSession\(/;
const HELPER = /\b(?:accountFromToken|accountOfSession|sessionAccount)\(/;
const READS_CUSTOMER_COOKIE = /\bCUSTOMER_COOKIE_NAME\b|["'`]gatetest_customer["'`]/;
const TENANT_KEY = /\bcustomer_email\b|\bcustomerEmail\b|LOWER\(\s*(?:customer_)?email\s*\)/;

/** Violations in one file's source. `allowed` is the set of exempt paths. */
function violations(file, src, allowed) {
  const c = code(src);
  const out = [];
  if (allowed.has(file)) return out;
  if (RAW_READ.test(c) && !HELPER.test(c)) out.push('G1: reads a customer session without the verified helper');
  if (READS_CUSTOMER_COOKIE.test(c) && TENANT_KEY.test(c) && !HELPER.test(c)) out.push('G2: reads the customer cookie and names a tenant key without the verified helper');
  return out;
}

/**
 * Files ruled legitimate raw readers (shrink-only). Each reads the session for
 * something that is not "whose e-mail account is this".
 */
const ALLOWED_RAW_READERS = new Map([
  ['website/app/lib/customer-session.ts', 'the definition of the session itself'],
  ['website/app/lib/verified-account.ts', 'the helper: wraps verifyCustomerSession'],
  ['website/app/lib/admin-session.ts', 'the admin allowlist applies its own ev rule (isAdminEmail(e, ev)); never a tenant query'],
  ['website/app/lib/free-scan-viewer.ts', 'uses only the sign-in login and the repository token to probe push access; no e-mail key'],
  ['website/app/api/auth/me/route.ts', 'echoes the holder\'s own session fields back to the holder; no query'],
  ['website/app/login/page.tsx', 'existence check only: a signed-in visitor is sent on'],
  ['website/app/login/password/page.tsx', 'existence check only: a signed-in visitor is sent on'],
  ['website/app/account/password/page.tsx', 'existence check and the holder\'s own address as a heading; the form posts to the verified route'],
]);

const files = [...walk(APP), path.join(ROOT, 'website', 'proxy.ts')].filter((f) => fs.existsSync(f));
const sources = new Map(files.map((f) => [rel(f), fs.readFileSync(f, 'utf8')]));
const allowedSet = new Set(ALLOWED_RAW_READERS.keys());

describe('verified-email guard', () => {
  it('the walk is real: it sees the routes, the helper and the session reader', () => {
    assert.ok(files.length > 300, `only ${files.length} files walked`);
    assert.ok(sources.get('website/app/api/dashboard/route.ts'), 'dashboard route walked');
    assert.ok(RAW_READ.test(code(sources.get('website/app/lib/verified-account.ts'))), 'the helper calls verifyCustomerSession');
  });

  it('G1/G2: no file reads a customer session or its cookie, and keys by e-mail, without the helper', () => {
    const bad = [];
    for (const [f, src] of sources) for (const v of violations(f, src, allowedSet)) bad.push(`${f}: ${v}`);
    assert.deepEqual(bad, [], `route(s) trusting an unverified session address:\n  ${bad.join('\n  ')}`);
  });

  it('G3: the unverified e-mail reader is gone', () => {
    const bad = [...sources].filter(([, s]) => /\bcurrentSessionEmail\b/.test(code(s))).map(([f]) => f);
    assert.deepEqual(bad, []);
  });

  it('G4: only the listed files mint a customer session', () => {
    const minters = [...sources].filter(([f, s]) => /\bsignCustomerSession\(/.test(code(s)) && f !== 'website/app/lib/customer-session.ts').map(([f]) => f).sort();
    assert.deepEqual(minters, [
      'website/app/api/auth/callback/route.ts',
      'website/app/api/auth/gitlab/callback/route.ts',
      'website/app/api/auth/gluecron/callback/route.ts',
      'website/app/api/auth/google/callback/route.ts',
      'website/app/lib/password-auth-http.ts',
    ], 'a new minter must be added here with the reasoning for the `ev` it passes, and a tests/verified-email-identity.test.js case');
  });

  it('G5: the allow-list only shrinks: every entry still exists and still needs its exemption', () => {
    for (const [f] of ALLOWED_RAW_READERS) {
      const src = sources.get(f);
      assert.ok(src, `${f} no longer exists: delete its allow-list entry`);
      const needs = violations(f, src, new Set()).length > 0 || f.endsWith('customer-session.ts') || f.endsWith('verified-account.ts');
      assert.ok(needs, `${f} no longer needs its exemption (it goes through the helper): delete the entry`);
    }
  });

  describe('controls (a silent detector must not go green)', () => {
    const planted = `
      import { verifyCustomerSession, CUSTOMER_COOKIE_NAME } from "@/app/lib/customer-session";
      export async function POST(req) {
        const session = verifyCustomerSession(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET);
        const rows = await sql\`SELECT * FROM scans WHERE LOWER(customer_email) = \${session.e}\`;
        return Response.json(rows);
      }`;
    const real = `
      import { CUSTOMER_COOKIE_NAME } from "@/app/lib/customer-session";
      import { accountFromToken, emailNotVerified } from "@/app/lib/verified-account";
      export async function POST(req) {
        const account = accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET);
        if (account.state === "unverified") return emailNotVerified();
        const rows = await sql\`SELECT * FROM scans WHERE LOWER(customer_email) = \${account.email}\`;
        return Response.json(rows);
      }`;
    it('a planted route reading session.e into a customer_email query is flagged twice (G1 and G2)', () => {
      const v = violations('website/app/api/planted/route.ts', planted, new Set());
      assert.equal(v.length, 2);
      assert.match(v.join('\n'), /G1/);
      assert.match(v.join('\n'), /G2/);
    });
    it('the real idiom (the helper) is clean', () => {
      assert.deepEqual(violations('website/app/api/real/route.ts', real, new Set()), []);
    });
    it('a cookie read by its literal name with a tenant key is flagged even with no verifyCustomerSession call (G2)', () => {
      const sneaky = 'const c = req.cookies.get("gatetest_customer"); const rows = await sql`SELECT 1 FROM scans WHERE customer_email = ${x}`;';
      assert.equal(violations('website/app/api/sneaky/route.ts', sneaky, new Set()).length, 1);
    });
    it('a comment that mentions the words does not trip the rule; a code path does', () => {
      assert.deepEqual(violations('x.ts', '// verifyCustomerSession( customer_email gatetest_customer\nconst a = 1;', new Set()), []);
    });
    it('an allow-listed path is exempt, an unlisted copy of the same source is not', () => {
      assert.deepEqual(violations('a.ts', planted, new Set(['a.ts'])), []);
      assert.ok(violations('b.ts', planted, new Set(['a.ts'])).length > 0);
    });
  });
});
