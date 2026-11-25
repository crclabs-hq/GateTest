'use strict';

// "Save this scan" must never depend on the display trim of a share link: for
// every rung of the trim ladder the claim made from the signed, trimmed token
// equals the claim made from the untrimmed result, and the real
// /api/scans/claim route accepts a last-rung token. The shared-view header
// (scan time, report id) survives every rung too.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { loadRoute } = require('./helpers/route-harness');

const SECRET = 'share-claim-rung-secret-0123456789abcdef';
before(() => { process.env.SESSION_SECRET = SECRET; delete process.env.GATETEST_SHARE_SIGNING_KEY; });

const { claimFromResult } = require('../website/app/lib/scan-claim');
const { trimForShare, TRIM_LADDER, SHARE_TOKEN_BUDGET } = require('../website/app/lib/share-view');
const { signShare, verifyShare } = require('../website/app/lib/share-token');

const scannedAt = '2026-11-22T08:00:00.000Z';
const now = Date.parse(scannedAt) + 60_000;
const key = crypto.randomBytes(32);
const rnd = (n) => crypto.randomBytes(Math.ceil(n * 0.75)).toString('base64').replace(/[+/=]/g, 'x').slice(0, n);

/** A result shaped like the stream route's payload, sized by `nModules` / `nFindings` / `len`. */
function result({ nModules, nFindings, len }, at = scannedAt) {
  const names = ['syntax', 'lint', 'secrets', 'codeQuality', 'dependencies', 'docs', 'imports', 'deps'];
  return {
    status: 'complete', repo_url: 'https://github.com/acme/app', tier: 'free', grade: 'B', gradeColor: '#2563eb', healthScore: 84,
    totalModules: 125, totalIssues: 28, blockingCount: 0, warningCount: 25, countLabel: '0 blocking · 3 errors · 25 warnings',
    counts: { blocking: 0, held: 3, warning: 25, info: 40 }, duration: 9000, scanId: 'scn_0123456789abcdef01', scannedAt: at, commitSha: 'a1b2c3d4e5f6', branch: 'main',
    scopeLabel: 'Read 412 of 1,300 files.', resultHeader: 'acme/app @ a1b2c3d4e5f6 · 2026-11-22 08:00 UTC · report id scn_0123456789abcdef01',
    gradeSummary: 'Grade B: no blocking findings. ' + 'x'.repeat(100), upgradeNote: 'The free suite checked 38 of 125 modules.',
    coverage: { filesAnalysed: 412, filesInRepo: 1300, source: rnd(len), wallMs: 12000, engineMs: 9000, fetchMs: 800, scanned: 412, total: 1300, partial: true },
    modules: Array.from({ length: nModules }, (_, i) => ({ name: i < names.length ? names[i] : `module${i}`, status: i % 3 ? 'passed' : 'failed', checks: 10, issues: i % 3 ? 0 : 2, duration: 5, details: [rnd(len)] })),
    topFindings: Array.from({ length: nFindings }, (_, i) => ({ module: 'lint', rule: `r${i}`, band: 'warning', severity: 'warning', file: rnd(60), line: i, message: rnd(len) })),
    viewer: { signedIn: false, canFix: false },
  };
}

// Inputs sized to land on different rungs: small (rung 0) up to enormous (headline-only).
const SIZES = [
  { nModules: 6, nFindings: 2, len: 30 }, { nModules: 40, nFindings: 8, len: 150 }, { nModules: 60, nFindings: 8, len: 220 },
  { nModules: 120, nFindings: 8, len: 400 }, { nModules: 200, nFindings: 8, len: 900 }, { nModules: 300, nFindings: 8, len: 3000 },
];

describe('the claim does not depend on the display trim', () => {
  it('every rung of the ladder, driven directly: trimmed -> signed -> verified -> claim equals the untrimmed claim', () => {
    const r = result(SIZES[1]);
    const want = claimFromResult(r);
    assert.ok(want && want.modulesRun.length > 0);
    TRIM_LADDER.forEach((rung, i) => {
      const tok = signShare(trimForShare(r, rung), key);
      const got = claimFromResult(verifyShare(tok, { key, now }).result);
      if (rung.essentials && rung.essentials < 120) {
        // The two rungs only reached when 120-character headline text does not fit shorten the free text
        // (summary, module names) because the budget forces it; every number and id stays equal.
        const { summary: gs, modulesRun: gm, ...rest } = got;
        const { summary: ws, modulesRun: wm, ...wantRest } = want;
        assert.deepEqual(rest, wantRest, `rung ${i} ${JSON.stringify(rung)}`);
        assert.ok(ws.startsWith(gs.replace(/…$/, '')) && wm.slice(0, gm.length).every((n, j) => n.startsWith(gm[j].replace(/…$/, ''))), `rung ${i} text is a prefix`);
      } else {
        assert.deepEqual(got, want, `rung ${i} ${JSON.stringify(rung)}`);
      }
    });
  });
  it('every size lands on some rung, fits the budget, and keeps the claim and the header fields', () => {
    const rungsUsed = new Set();
    for (const size of SIZES) {
      const r = result(size);
      const tok = signShare(r, key);
      assert.ok(tok.length <= SHARE_TOKEN_BUDGET, `${tok.length} for ${JSON.stringify(size)}`);
      const v = verifyShare(tok, { key, now }).result;
      assert.deepEqual(claimFromResult(v), claimFromResult(r), JSON.stringify(size));
      assert.equal(v.scannedAt, scannedAt);
      assert.equal(v.scanId, r.scanId);
      assert.equal(v.resultHeader.startsWith('acme/app @ a1b2c3d4e5f6'), true);
      rungsUsed.add(v.shareTrim ? (v.shareTrim.essentialsOnly ? 'essentials' : 'trimmed') : 'whole');
    }
    assert.ok(rungsUsed.has('essentials'), 'the sizes reach the last rung');
    assert.ok(rungsUsed.has('whole') && rungsUsed.has('trimmed'), [...rungsUsed].join());
  });
  it('CONTROL: a result with no scan id or scan time still makes no claim (the trim invents nothing)', () => {
    const r = result(SIZES[0]); delete r.scanId;
    assert.equal(claimFromResult(verifyShare(signShare(r, key), { key, now }).result), null);
  });
});

describe('the real /api/scans/claim route accepts a last-rung token', () => {
  it('POST with a headline-only share token answers pending with the scan id and a claim cookie', async () => {
    // The route verifies against the real clock, so this scan must be recent, never the fixed 2026-11-22 time (it expired).
    const r = result(SIZES[5], new Date(Date.now() - 60_000).toISOString());
    const token = signShare(r); // default key from SESSION_SECRET, as the route verifies
    assert.equal(verifyShare(token).result.shareTrim.essentialsOnly, true);
    const { POST } = loadRoute('website/app/api/scans/claim/route.ts', {
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/password-auth-http': { csrfOk: () => true, sessionSecret: () => SECRET },
      '@/app/lib/verified-account': { sessionAccount: async () => ({ state: 'signed_out' }), emailNotVerified: () => { throw new Error('unused'); } },
      '@/app/lib/scan-claim-server': { CLAIM_COOKIE: 'gatetest_claim', claimCookieHeader: (v) => `gatetest_claim=${v}`, claimStore: () => null, pendingClaim: () => null, saveClaim: async () => false },
    });
    const res = await POST({ json: async () => ({ t: token }), headers: new Map() });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.state, 'pending');
    assert.equal(body.scanId, r.scanId);
    assert.match(res.headers.get('set-cookie') || '', /^gatetest_claim=/);
  });
});
