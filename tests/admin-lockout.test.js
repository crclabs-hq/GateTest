// =============================================================================
// ADMIN LOCKOUT — UNIT TESTS
// =============================================================================
// Tests the lockout key (the client IP, from lib/client-ip.js) and pins the
// lockout policy. DB-integration paths require a live Postgres and are
// tested via the existing db.test.js suite + at deploy time.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { clientIp } = require('../lib/client-ip');

// ---------------------------------------------------------------------------
// The lockout key
// ---------------------------------------------------------------------------
//
// Until 2026-10-25 this file tested an inline COPY of admin-lockout.ts's own
// reader, which took the first X-Forwarded-For entry — the one the client
// writes. With it, an attacker dodged the lockout with a fresh header per
// guess, or locked the admin's own address out by naming it. The lockout now
// keys on the one definition, tested here through the real module.

describe('admin-lockout — the key cannot be chosen by the client', () => {
  const env = {}; // the production default: one trusted hop (coolify Traefik)
  const viaProxy = (sent, peer) => ({ headers: new Headers({ 'x-forwarded-for': sent ? `${sent}, ${peer}` : peer }) });

  it('CONTROL PAIR — guesses with rotating spoofed headers all charge the attacker; the admin keeps their own key', () => {
    const attacker = '203.0.113.66';
    const admin = '198.51.100.20';
    const keys = new Set(['1.1.1.1', '2.2.2.2', admin].map((s) => clientIp(viaProxy(s, attacker), { env })));
    assert.deepStrictEqual([...keys], [attacker], 'every guess lands on the attacker\'s key, including one naming the admin');
    assert.strictEqual(clientIp(viaProxy(undefined, admin), { env }), admin, 'control: the admin\'s own request is the admin\'s key');
  });

  it('X-Real-IP and CF-Connecting-IP are not believed (Cloudflare is DNS-only)', () => {
    const h = new Headers({ 'x-real-ip': '10.0.0.99', 'cf-connecting-ip': '198.51.100.20' });
    assert.strictEqual(clientIp({ headers: h }, { env }), 'unknown');
  });

  it('the lockout module no longer has a reader of its own; the route takes the one definition', () => {
    const fs = require('fs');
    const path = require('path');
    const lockout = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'admin-lockout.ts'), 'utf8');
    const route = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'api', 'admin', 'auth', 'route.ts'), 'utf8');
    assert.doesNotMatch(lockout, /function\s+clientIp\b|x-forwarded-for/i);
    assert.match(route, /import\s*\{\s*clientIp,\s*clientKey\s*\}\s*from\s*["']@lib\/client-ip["']/);
    assert.match(route, /const key = clientKey\(req\);/);
    assert.match(route, /const ip = clientIp\(req\);/);
  });

  it('CONTROL PAIR — an IPv6 attacker rotating inside its /64 stays on one lockout key; another /64 is another key (review N2)', () => {
    const { clientKey } = require('../lib/client-ip');
    const keys = new Set(['::1:1', '::2:2', '::ffff:3'].map((tail) => clientKey(viaProxy(undefined, `2001:db8:7:7${tail}`), { env })));
    assert.deepStrictEqual([...keys], ['2001:db8:7:7::/64']);
    assert.strictEqual(clientKey(viaProxy(undefined, '2001:db8:7:8::1'), { env }), '2001:db8:7:8::/64');
  });
});

// ---------------------------------------------------------------------------
// Tunable defaults — pin the lockout policy so it can't silently regress
// ---------------------------------------------------------------------------

describe('admin-lockout — policy defaults', () => {
  // These are read from the TS source to guard against tuning drift.
  // We read the file and assert the values; if you intentionally change
  // them, update the test too — surfaces the policy change in code review.
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '..', 'website', 'app', 'lib', 'admin-lockout.ts'),
    'utf8',
  );

  it('MAX_FAILURES_BEFORE_LOCKOUT is 5', () => {
    assert.match(SRC, /MAX_FAILURES_BEFORE_LOCKOUT = 5\b/);
  });

  it('WINDOW_MS is 15 minutes', () => {
    assert.match(SRC, /WINDOW_MS = 15 \* 60 \* 1000\b/);
  });

  it('LOCKOUT_MS is 30 minutes', () => {
    assert.match(SRC, /LOCKOUT_MS = 30 \* 60 \* 1000\b/);
  });
});

// ---------------------------------------------------------------------------
// Route integration — the route imports the helpers correctly
// ---------------------------------------------------------------------------

describe('admin-lockout — route integration shape', () => {
  const fs = require('fs');
  const path = require('path');
  const ROUTE = fs.readFileSync(
    path.join(__dirname, '..', 'website', 'app', 'api', 'admin', 'auth', 'route.ts'),
    'utf8',
  );

  it('imports the lockout helpers', () => {
    assert.match(ROUTE, /from\s+["']@\/app\/lib\/admin-lockout["']/);
    assert.match(ROUTE, /checkLockout/);
    assert.match(ROUTE, /recordFailure/);
    assert.match(ROUTE, /recordSuccess/);
  });

  it('returns 429 on locked IP', () => {
    assert.match(ROUTE, /status:\s*429/);
    assert.match(ROUTE, /Retry-After/);
  });

  it('still does the jitter delay on failure (defense-in-depth)', () => {
    assert.match(ROUTE, /1500\s*\+\s*Math\.floor\(Math\.random\(\)\s*\*\s*1000\)/);
  });

  it('records audit rows on success / failure / locked — counting the key, auditing the full address', () => {
    assert.match(ROUTE, /recordSuccess\(key, userAgent, ip\)/);
    assert.match(ROUTE, /recordFailure\(key, userAgent, ip\)/);
    assert.match(ROUTE, /recordLockedRejection\(ip,/);
    const LOCKOUT = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'admin-lockout.ts'), 'utf8');
    assert.match(LOCKOUT, /recordFailure\(ip: string, userAgent: string \| null, auditIp: string = ip\)/);
    assert.match(LOCKOUT, /VALUES \(\$\{auditIp\}, 'fail'/);
    assert.match(LOCKOUT, /VALUES \(\$\{auditIp\}, 'success'/);
  });
});
