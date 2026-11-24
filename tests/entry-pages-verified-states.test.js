'use strict';
// Three customer entry pages used to state things they had not verified
// (D05 checkout success, D10 GitHub installed) and the entry pages around
// them had gaps (D25 setup sample, D29 auth, D33 billing, D27 footer, D31 chat).
// Each block has a control: the real thing that must fire and the thing beside
// it that must stay quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'website', 'app');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const { verifyCheckoutSession } = require('../website/app/checkout/success/verify-core.js');
const { installedState, HEADLINES, stepsFor } = require('../website/app/github/installed/installed-state.js');

const SID = 'cs_test_a1B2c3D4e5F6g7H8';
const session = (over) => ({ object: 'checkout.session', status: 'complete', payment_status: 'paid', mode: 'payment', metadata: { tier: 'quick' }, customer_email: 'x@y.z', ...over });
const verify = (fetchStripeSession, extra = {}) => verifyCheckoutSession({ sessionId: SID, stripeSecretKey: 'sk_test_x', fetchStripeSession, ...extra });

describe('D05 checkout success verifies the session server-side', () => {
  it('paid one-time and paid subscription are told apart, and carry only state, mode, tier', async () => {
    assert.deepEqual(await verify(async () => session({})), { state: 'paid', mode: 'payment', tier: 'quick' });
    assert.deepEqual(await verify(async () => session({ mode: 'subscription', metadata: { tier: 'mcp' } })), { state: 'paid', mode: 'subscription', tier: 'mcp' });
    const out = JSON.stringify(await verify(async () => session({})));
    assert.doesNotMatch(out, /x@y\.z|customer_email/, 'session contents are never echoed');
  });
  it('control: unpaid, expired, not found and lookup failure are never "paid"', async () => {
    assert.equal((await verify(async () => session({ status: 'open', payment_status: 'unpaid' }))).state, 'unpaid');
    assert.equal((await verify(async () => session({ status: 'expired', payment_status: 'unpaid' }))).state, 'expired');
    assert.equal((await verify(async () => ({ error: { code: 'resource_missing' } }))).state, 'not_found');
    assert.equal((await verify(async () => ({ error: { code: 'rate_limit' } }))).state, 'not_checked');
    assert.equal((await verify(async () => { throw new Error('ECONNRESET'); })).state, 'not_checked');
    assert.equal((await verify(() => new Promise(() => {}), { timeoutMs: 20 })).state, 'not_checked', 'a hung lookup ends as not checked');
    assert.equal((await verifyCheckoutSession({ sessionId: SID, stripeSecretKey: '', fetchStripeSession: async () => session({}) })).state, 'not_checked');
  });
  it('a malformed or missing id never reaches Stripe; a tier the page does not know is dropped', async () => {
    let called = 0;
    const spy = async () => { called += 1; return session({}); };
    for (const bad of [undefined, '', 'abc', 'cs_test_', '../x', `${SID}/../../x`]) {
      assert.equal((await verifyCheckoutSession({ sessionId: bad, stripeSecretKey: 'sk', fetchStripeSession: spy })).state, 'not_found');
    }
    assert.equal(called, 0);
    assert.equal((await verify(async () => session({ metadata: { tier: '<script>' } }))).tier, undefined);
  });
  it('the page claims nothing from the URL: no ?tier / ?kind reads, no unconditional "Payment received"', () => {
    const src = read('checkout/success/page.tsx');
    assert.doesNotMatch(src, /params\.get\("tier"\)|params\.get\("kind"\)/);
    assert.doesNotMatch(src, /Payment received|charged only once/);
    assert.match(src, /\/checkout\/success\/verify\?session_id=/);
    for (const s of ['not_found', 'unpaid', 'expired', 'not_checked']) assert.match(src, new RegExp(s));
    assert.match(src, /Check again/);
    assert.match(read('checkout/success/verify-core.js'), /no-store/);
  });
});

describe('D10 /github/installed does not announce a live install it has not seen', () => {
  it('setup_action=request is pending approval; update and the rest are neutral', () => {
    assert.equal(installedState('request'), 'pending');
    assert.equal(installedState('update'), 'updated');
    assert.equal(installedState('install'), 'received');
    assert.equal(installedState(undefined), 'received');
    assert.equal(installedState('<img src=x>'), 'received');
    assert.match(HEADLINES.pending.lede, /approve/);
    assert.equal(stepsFor('pending').length, stepsFor('received').length + 1);
  });
  it('control: no state says "is live", and the page echoes and enumerates nothing', () => {
    for (const h of Object.values(HEADLINES)) assert.doesNotMatch(`${h.title} ${h.lede}`, /is live/i);
    const src = read('github/installed/page.tsx');
    assert.doesNotMatch(src, /GateTest is live/);
    assert.doesNotMatch(src, /installation_id|installation\/repositories/);
    assert.match(src, /href="\/dashboard"/);
  });
});

describe('D25 /github/setup shows no invented output and imports its permissions', () => {
  const src = read('github/setup/page.tsx');
  it('no sample terminal transcript; permissions come from the one definition', () => {
    assert.doesNotMatch(src, /\[FAIL\]|feature\/billing-overhaul|invoice\.ts/);
    assert.match(src, /from "@\/app\/lib\/github-app-permissions"/);
    assert.match(src, /APP_PERMISSIONS/);
    assert.doesNotMatch(src, /whitespace-pre/);
  });
});

describe('D29 auth pages', () => {
  const parts = read('components/SignInParts.tsx');
  it('errors and notices are different elements, roles and shapes', () => {
    assert.match(parts, /role=\{isError \? "alert" : "status"\}/);
    assert.match(parts, /border-2 border-foreground/);
    assert.match(parts, /border-dashed/);
    assert.match(read('components/PasswordAuthShell.tsx'), /AuthMessage kind="notice"[\s\S]*AuthMessage kind="error"/);
  });
  it('registration links Terms and Privacy; login states the scope and links them', () => {
    assert.match(parts, /href="\/legal\/terms"/);
    assert.match(parts, /href="\/legal\/privacy"/);
    assert.match(read('login/password/register/page.tsx'), /<SignInConsent/);
    assert.match(read('login/page.tsx'), /<SignInScopeLine/);
    assert.match(parts, /login and e-mail address only/);
  });
  it('the scope sentence is true: no sign-in route asks for repository scopes', () => {
    for (const r of ['github', 'google', 'gitlab']) {
      const m = read(`api/auth/${r}/route.ts`).match(/scope:\s*"([^"]*)"/);
      assert.ok(m, r);
      assert.doesNotMatch(m[1], /\brepo\b|write|admin|api\b/, `${r}: ${m[1]}`);
    }
    assert.match(fs.readFileSync(path.join(APP, 'lib/gluecron-oauth.js'), 'utf8'), /GLUECRON_OAUTH_SCOPE = 'read:user'/);
  });
  it('password fields toggle visibility and the submit button has a pending state', () => {
    const c = read('components/PasswordAuthClient.tsx');
    assert.match(c, /aria-pressed=\{shown\}/);
    assert.match(c, /disabled=\{pending\}/);
    assert.match(c, /aria-busy=\{pending\}/);
    assert.match(c, /pageshow/);
    assert.match(read('login/page.tsx'), /<ProviderIcon id=\{e\.id\}/);
  });
});

describe('D33 billing', () => {
  const src = read('billing/page.tsx');
  it('support address imported, never hand-written; signed-in e-mail prefilled without overwriting', () => {
    assert.doesNotMatch(src, /support@gatetest\.io/);
    assert.match(src, /SUPPORT_EMAIL/);
    assert.match(src, /\/api\/auth\/me\?optional=1/);
    assert.match(src, /setEmail\(\(cur\) => cur \|\| found\)/);
  });
});

describe('D27 footer grid: one sitemap column per header group, never a column on its own row', () => {
  const src = read('components/Footer.tsx');
  it('the grid has one column per footer NAV_MENUS group plus Company, filling the xl row exactly', () => {
    assert.match(src, /NAV_MENUS\.map\(\(menu\) => \(menu\.footer === false \? null : <Column key=\{menu\.label\}/);
    assert.match(src, /<Column title="Company"/);
    // 7 footer menu groups (Enterprise is a header panel only, `footer: false`) + Company = 8 cells = the xl grid; the brand block has its own row above it.
    assert.match(src, /<div className="site-footer-grid">/);
    const css = read('components/mega-nav.css');
    assert.match(css, /\.site-footer-grid[^}]*repeat\(2, minmax/);
    assert.match(css, /repeat\(4, minmax[^}]*\}/);
    assert.match(css, /repeat\(8, minmax/);
    // The column count is pinned, as the five-column source count was before: top-level NAV_MENUS groups minus `footer: false`, plus Company.
    const nav = read('components/site-nav.ts');
    const menus = nav.slice(nav.indexOf('export const NAV_MENUS'));
    const body = menus.slice(0, menus.search(/\n\];/));
    const links = (body.match(/^ {4}label: "/gm) || []).length - (body.match(/^ {4}footer: false/gm) || []).length;
    assert.equal(links, 7, 'seven link columns from NAV_MENUS (footer: false excluded); with Company that fills the 8-column xl grid');
  });
});

describe('D31 chat launcher does not cover content on a phone', () => {
  it('the page gets room beneath it while the launcher is drawn', () => {
    const src = read('components/ChatWidget.tsx');
    assert.match(src, /max-width: 639px\) \{ body \{ padding-bottom: 5\.5rem/);
    assert.match(src, /!open && <style>/);
  });
});
