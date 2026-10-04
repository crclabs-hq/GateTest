'use strict';

// /api/auth/me?optional=1 — public pages ask "is anyone signed in?" without
// a 401 (and its red console error) for every anonymous visitor (2026-10-04
// browser walk of /scan/status). Gated pages keep the 401 they redirect on.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'website', 'app');
const route = fs.readFileSync(path.join(ROOT, 'api/auth/me/route.ts'), 'utf8');

describe('/api/auth/me optional probe', () => {
  it('answers 200 { authenticated: false } for an anonymous optional probe, and when sign-in is not configured', () => {
    const optionalReturns = route.match(/if \(optional\) return NextResponse\.json\(\{ authenticated: false \}\);/g) || [];
    assert.equal(optionalReturns.length, 2);
  });
  it('keeps the 401 for gated callers', () => {
    assert.match(route, /\{ error: "Not authenticated" \}, \{ status: 401 \}/);
  });
  it('/scan/status (public) uses the optional probe; the gated dashboards do not', () => {
    assert.match(fs.readFileSync(path.join(ROOT, 'scan/status/page.tsx'), 'utf8'), /fetch\("\/api\/auth\/me\?optional=1"/);
    for (const gated of ['dashboard/page.tsx', 'dashboard/usage/page.tsx']) {
      assert.doesNotMatch(fs.readFileSync(path.join(ROOT, gated), 'utf8'), /auth\/me\?optional=1/, gated);
    }
  });
});
