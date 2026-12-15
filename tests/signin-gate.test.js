'use strict';
// =============================================================================
// SIGN-IN JOURNEY — issues #810 and #812.
// =============================================================================
// Before: /register, /signup, /sign-up 404'd; anonymous /login bounced to
// /dashboard, which answered 200 with a 48 KB shell and decided sign-in in the
// browser; /docs answered 307 with a 16 KB `__next_error__` body; GET /api was
// a 404. The gate is ONE definition, website/app/lib/session-gate.js, called
// by website/proxy.ts (Next 16's middleware). Route handlers cannot be
// require()d outside the Next build, so this file tests the shared modules
// directly and the wiring (proxy, next.config, pages) at source level; the
// live half is tests/heavy/signin-journey-live.test.js.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '..', 'website');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

const { requireSession, isProtectedPath, safeNext } = require('../website/app/lib/session-gate.js');
const { apiRootBody } = require('../website/app/lib/api-root.js');
const { DEFAULT_SITE_URL } = require('../website/app/lib/site-url.js');

// The app's own signing helper is TypeScript. Node 22.18+ / 24 load it
// directly; on an older Node the cookie tests skip loudly rather than fake it.
let customerSession = null;
try { customerSession = require('../website/app/lib/customer-session.ts'); } catch { /* error-ok — this Node cannot load .ts; the cookie tests skip loudly via `ts` below */ }
const SECRET = 'signin-gate-test-secret-not-a-real-credential-0123456789';
const ts = { skip: customerSession ? false : 'this Node cannot load .ts (needs 22.18+)' };

function gate(over) {
  return requireSession({
    pathname: '/dashboard', search: '', cookie: undefined, secret: SECRET,
    verify: customerSession && customerSession.verifyCustomerSession, ...over,
  });
}

describe('requireSession — anonymous requests are sent to /login, never served', () => {
  it('anonymous /dashboard -> 307 target /login?next=%2Fdashboard', () => {
    assert.deepEqual(gate({}), { ok: false, location: '/login?next=%2Fdashboard' });
  });

  it('keeps the sub-path and query in next', () => {
    assert.equal(gate({ pathname: '/dashboard/usage', search: '?window=30' }).location,
      '/login?next=%2Fdashboard%2Fusage%3Fwindow%3D30');
  });

  it('a cookie that is not a valid session is anonymous', ts, () => {
    assert.equal(gate({ cookie: 'v2.a.b.c.d' }).ok, false);
    assert.equal(gate({ cookie: 'garbage' }).ok, false);
  });

  it('a cookie signed with another secret is anonymous', ts, () => {
    const cookie = customerSession.signCustomerSession('someone', 'a@example.test', 'a-different-secret-entirely-0123456789');
    assert.equal(gate({ cookie }).ok, false);
  });

  it('fails closed with no SESSION_SECRET, even for a well-formed cookie', ts, () => {
    const cookie = customerSession.signCustomerSession('someone', 'a@example.test', SECRET);
    assert.equal(gate({ cookie, secret: '' }).ok, false);
  });

  it('CONTROL — a valid session cookie (app signing helper) is let through', ts, () => {
    const cookie = customerSession.signCustomerSession('someone', 'a@example.test', SECRET);
    const out = gate({ cookie });
    assert.equal(out.ok, true);
    assert.equal(out.session.u, 'someone');
    assert.equal(gate({ cookie, pathname: '/dashboard/usage' }).ok, true);
  });

  it('CONTROL — public pages are never gated', () => {
    for (const p of ['/', '/login', '/developers', '/pricing', '/playground', '/docs/api', '/api/health', '/dashboardx']) {
      assert.equal(gate({ pathname: p }).ok, true, `${p} must stay public`);
    }
  });

  it('CONTROL — the emailed unsubscribe link (?token=) works without sign-in; the settings page does not', () => {
    assert.equal(gate({ pathname: '/account/notifications', search: '?token=abc' }).ok, true);
    assert.equal(gate({ pathname: '/account/notifications' }).ok, false);
    assert.equal(isProtectedPath('/account/notifications', '?token='), true, 'an empty token is no proof');
  });
});

describe('safeNext — next is a same-origin path or nothing', () => {
  it('accepts plain paths with query', () => {
    assert.equal(safeNext('/dashboard'), '/dashboard');
    assert.equal(safeNext('/scan/status?id=1'), '/scan/status?id=1');
  });
  it('rejects every open-redirect shape', () => {
    for (const bad of ['https://evil.test/', '//evil.test', '/\\evil.test', 'dashboard', '', null, undefined,
      '/ok\r\nSet-Cookie: x=1', '/login', '/login?next=/dashboard', '/api/auth/github', 'x'.repeat(600)]) {
      assert.equal(safeNext(bad), null, `must reject ${JSON.stringify(bad)}`);
    }
  });
});

describe('GET /api root body', () => {
  const body = apiRootBody(DEFAULT_SITE_URL);
  it('says where the docs are and that api.<host> is not a host', () => {
    assert.equal(body.ok, true);
    assert.equal(body.docs, `${DEFAULT_SITE_URL}/developers`);
    const host = new URL(DEFAULT_SITE_URL).host;
    assert.equal(body.note, `the API lives under ${host}/api; api.${host} is not a host`);
  });
  it('the route serves it as JSON and imports the one definition', () => {
    const src = read('app/api/route.ts');
    assert.match(src, /NextResponse\.json\(apiRootBody\(siteUrl\(\)\)\)/);
    assert.doesNotMatch(src, /https:\/\/gatetest\./, 'no domain literal in runtime code');
  });
});

describe('wiring', () => {
  it('proxy.ts gates with the one requireSession and answers 307 with no body', () => {
    const src = read('proxy.ts');
    assert.match(src, /require\("\.\/app\/lib\/session-gate\.js"\)/);
    assert.match(src, /new NextResponse\(null,\s*\{\s*status: 307/);
    assert.match(src, /verifyCustomerSession/);
    assert.match(src, /CUSTOMER_COOKIE_NAME/);
  });

  // 30 Sep production 500: a relative Location from the proxy made Next throw
  // `TypeError: Invalid URL` with input "/login?next=%2Fdashboard".
  it('proxy.ts redirects to an absolute URL on the canonical origin, never a relative Location', () => {
    const src = read('proxy.ts');
    assert.match(src, /Location: siteUrl\(gate\.location\)/);
    assert.doesNotMatch(src, /Location: gate\.location/);
    const { siteUrl } = require(path.join(WEB, 'app', 'lib', 'site-url.js'));
    const loc = siteUrl(gate({}).location);
    const u = new URL(loc); // throws on a relative value, as Next did
    assert.equal(u.pathname, '/login');
    assert.equal(u.searchParams.get('next'), '/dashboard');
    assert.throws(() => new URL(gate({}).location), /Invalid URL/, 'control: the relative form is what threw in production');
  });

  it('there is exactly one session-gate definition (no second isProtectedPath / requireSession)', () => {
    const hits = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.next') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js)$/.test(e.name) && /function (requireSession|isProtectedPath)\b/.test(fs.readFileSync(full, 'utf8'))) hits.push(path.relative(WEB, full));
      }
    })(WEB);
    assert.deepEqual(hits, [path.join('app', 'lib', 'session-gate.js')]);
  });

  it('/login is a page (not a config redirect) that sends a signed-in visitor on to next or /dashboard', () => {
    assert.ok(fs.existsSync(path.join(WEB, 'app/login/page.tsx')));
    const page = read('app/login/page.tsx');
    assert.match(page, /redirect\(next \?\? "\/dashboard"\)/);
    // The provider list is the one definition in sign-in-providers.js; the
    // page renders it server-side (no client fetch of /api/auth/providers).
    assert.match(page, /signInProviders\(\{/);
    assert.doesNotMatch(page, /fetch\(/);
    assert.match(providersSrc, /Sign in with GitHub/);
    assert.match(providersSrc, /\/api\/auth\/github/);
    assert.doesNotMatch(read('next.config.ts'), /source: "\/login"/, 'a config redirect would shadow the page');
  });

  // GitHub (#819), Google and GitLab (owner directive 2026-09-29) and
  // Gluecron all carry next through a validated httpOnly cookie and land
  // failures on /login.
  for (const [label, initiate, callback, cookie] of [
    ['GitHub', 'app/api/auth/github/route.ts', 'app/api/auth/callback/route.ts', 'gh_oauth_next'],
    ['Google', 'app/api/auth/google/route.ts', 'app/api/auth/google/callback/route.ts', 'goog_oauth_next'],
    ['GitLab', 'app/api/auth/gitlab/route.ts', 'app/api/auth/gitlab/callback/route.ts', 'gl_oauth_next'],
    ['Gluecron', 'app/api/auth/gluecron/route.ts', 'app/api/auth/gluecron/callback/route.ts', 'glc_oauth_next'],
  ]) {
    it(`the ${label} OAuth round trip carries next and validates it both ways`, () => {
      const init = read(initiate);
      const start = read('app/lib/oauth-start.ts');
      assert.match(init, new RegExp(`prefix: "${cookie.split('_')[0]}"`), 'the route names the cookie prefix the callback reads');
      assert.match(start, /safeNext\(request\.nextUrl\.searchParams\.get\("next"\)\)/);
      assert.match(start, /set\("next", next\)/, 'next travels in the shared httpOnly cookie setter');
      assert.match(start, /httpOnly: true/);
      const cb = read(callback);
      assert.match(cb, new RegExp(`safeNext\\(cookieStore\\.get\\("${cookie}"\\)\\?\\.value\\)( \\?\\? "/dashboard"|;\\s*const landing = next \\?\\? "/dashboard")`));
      assert.match(cb, /NextResponse\.redirect\(`\$\{baseUrl\}\$\{landing\}`\)/, 'success lands on next');
      assert.match(cb, /\/login\?error=|loginErrorPath\(code, next\)/, 'callback failures land where the message is shown');
      assert.doesNotMatch(cb, /\/dashboard\?error=/, 'anonymous /dashboard is gated - an error there is never seen');
    });
  }
});

// Onboarding PR 6: a failed sign-in keeps `next` (so trying again still lands
// on the result being saved), and every offered sign-in saves a pending claim.
describe('sign-in callbacks keep next on failure and save the pending scan', () => {
  const gate = require('../website/app/lib/session-gate.js');

  it('loginErrorPath keeps a safe next and drops an unsafe one', () => {
    assert.equal(gate.loginErrorPath('invalid_state', '/playground?saved=scn_0123456789abcdef01'),
      '/login?error=invalid_state&next=%2Fplayground%3Fsaved%3Dscn_0123456789abcdef01');
    assert.equal(gate.loginErrorPath('invalid_state', null), '/login?error=invalid_state');
    assert.equal(gate.loginErrorPath('invalid_state', 'https://evil.example/'), '/login?error=invalid_state');
    assert.equal(gate.loginErrorPath('invalid_state', '//evil.example/'), '/login?error=invalid_state');
  });

  for (const rel of ['app/api/auth/callback/route.ts', 'app/api/auth/google/callback/route.ts', 'app/api/auth/gluecron/callback/route.ts']) {
    it(`${rel}: every failure goes through fail(), which keeps next; the claim is saved before landing`, () => {
      const cb = read(rel);
      assert.match(cb, /const fail = \(code: string\) => NextResponse\.redirect\(`\$\{baseUrl\}\$\{loginErrorPath\(code, next\)\}`\);/);
      assert.doesNotMatch(cb, /redirect\(`\$\{baseUrl\}\/login\?error=/, 'a bare /login?error= redirect drops next');
      assert.ok((cb.match(/return fail\("\w+"\);/g) || []).length >= 4, 'failures use fail()');
      assert.match(cb, /await saveClaimOnSignIn\(claimCookie, email, (?:emailVerified|true), sessionSecret\);[\s\S]{0,400}?\n\s*const response = NextResponse\.redirect\(`\$\{baseUrl\}\$\{landing\}`\);/, 'the claim is saved before the landing redirect');
      assert.match(cb, /if \(claimCookie && claimResult !== "unverified"\) cookieStore\.delete\(CLAIM_COOKIE\);/, 'an unverified address keeps the claim pending');
    });
  }

  it('the email + password login saves the pending scan too', () => {
    const src = read('app/api/auth/password/login/route.ts');
    assert.match(src, /await saveClaimOnSignIn\(claimCookie, result\.customer\.email, true, sessionSecret\(\)\);/);
    assert.match(src, /if \(claimCookie && claimResult !== "unverified"\) \(await cookies\(\)\)\.delete\(CLAIM_COOKIE\);/);
  });
});

// ── Providers on /login (owner directive 2026-09-29) ─────────────────────────
const providers = require('../website/app/lib/sign-in-providers.js');
const providersSrc = read('app/lib/sign-in-providers.js');

// The real getters, with the environment set per case. Every provider needs
// NEXT_PUBLIC_BASE_URL + SESSION_SECRET plus its own client id and secret.
function withEnv(vars, fn) {
  const keys = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITLAB_CLIENT_ID', 'GITLAB_CLIENT_SECRET',
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GLUECRON_OAUTH_CLIENT_ID', 'GLUECRON_OAUTH_CLIENT_SECRET',
    'GLUECRON_OAUTH_BASE_URL', 'GLUECRON_BASE_URL', 'NEXT_PUBLIC_BASE_URL', 'SESSION_SECRET'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
  try { return fn(); } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

function available() {
  return {
    github: customerSession.getOAuthConfig().ok,
    google: customerSession.getGoogleOAuthConfig().ok,
    gitlab: customerSession.getGitLabOAuthConfig().ok,
    gluecron: customerSession.getGluecronOAuthConfig().ok,
  };
}

const BASE = { NEXT_PUBLIC_BASE_URL: 'https://example.test', SESSION_SECRET: SECRET };
const linksOf = (list) => list.filter((e) => e.href).map((e) => e.id);
const soonOf = (list) => list.filter((e) => !e.href).map((e) => e.id);

describe('/login providers — a button iff the provider is configured', () => {
  it('nothing configured: no buttons, only the honest unavailable rows', ts, () => {
    const list = withEnv({}, () => providers.signInProviders({ available: available() }));
    assert.deepEqual(linksOf(list), []);
    assert.deepEqual(soonOf(list), ['password', 'gluecron']);
  });

  it('GitHub only (production today)', ts, () => {
    const list = withEnv({ ...BASE, GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's' },
      () => providers.signInProviders({ available: available(), next: '/dashboard/usage' }));
    assert.deepEqual(linksOf(list), ['github']);
    assert.equal(list[0].label, 'Sign in with GitHub');
    assert.equal(list[0].href, '/api/auth/github?next=%2Fdashboard%2Fusage');
  });

  it('GitHub + Google (production once GOOGLE_CLIENT_ID/SECRET are set)', ts, () => {
    const list = withEnv({ ...BASE, GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs' },
      () => providers.signInProviders({ available: available() }));
    assert.deepEqual(linksOf(list), ['github', 'google']);
    assert.equal(list[1].label, 'Continue with Google');
    assert.equal(list[1].href, '/api/auth/google');
  });

  // 05-synthesis.md §3 "Sign in" (2026-10-08): GitLab is hidden until it is
  // walked end to end. Not offered, not listed as unavailable, even when set.
  it('GitLab is hidden even when configured; GitHub and Google keep their order', ts, () => {
    const list = withEnv({ ...BASE, GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs', GITLAB_CLIENT_ID: 'l', GITLAB_CLIENT_SECRET: 'ls' },
      () => providers.signInProviders({ available: available(), next: '/scan/status?id=1', passwordAuth: true }));
    assert.deepEqual(linksOf(list), ['github', 'google', 'password']);
    assert.ok(!list.some((e) => e.id === 'gitlab'), 'GitLab appears nowhere in the list');
    assert.ok(providers.HIDDEN.has('gitlab'));
  });

  it('a provider with only a client id (no secret) is NOT offered', ts, () => {
    const list = withEnv({ ...BASE, GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's', GOOGLE_CLIENT_ID: 'g' },
      () => providers.signInProviders({ available: available() }));
    assert.deepEqual(linksOf(list), ['github']);
  });

  it('no SESSION_SECRET: nothing is offered, whatever else is set', ts, () => {
    const list = withEnv({ NEXT_PUBLIC_BASE_URL: 'https://example.test', GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs' },
      () => providers.signInProviders({ available: available() }));
    assert.deepEqual(linksOf(list), []);
  });

  it('Merjax unconfigured: an unavailable row with its reason and no href, and the copy names no env var', () => {
    const list = providers.signInProviders({ available: { github: true, google: true, gitlab: true } });
    const glue = list.find((e) => e.id === 'gluecron');
    assert.equal(glue.href, undefined);
    assert.equal(glue.label, 'Merjax');
    assert.equal(glue.note, 'Merjax sign-in is not switched on yet.');
    assert.doesNotMatch(providersSrc, /process\.env/, 'the list is pure; the page passes the getters in');
    assert.doesNotMatch(providersSrc, /GLUECRON_OAUTH/, 'no env leak in customer copy');
    assert.doesNotMatch(read('app/login/page.tsx'), /GLUECRON_OAUTH/);
  });

  it('Gluecron configured (client id, no secret = public client + PKCE): a real button, first, carrying next', ts, () => {
    const list = withEnv({ ...BASE, GLUECRON_OAUTH_CLIENT_ID: 'glc', GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's' },
      () => providers.signInProviders({ available: available(), next: '/dashboard/usage' }));
    assert.deepEqual(linksOf(list), ['gluecron', 'github']);
    assert.equal(list[0].label, 'Sign in with Merjax');
    assert.equal(list[0].href, '/api/auth/gluecron?next=%2Fdashboard%2Fusage');
    assert.deepEqual(soonOf(list), ['password'], 'the coming-soon line is gone once the button is real');
  });

  it('Gluecron with a client secret is offered too; without SESSION_SECRET it is not', ts, () => {
    const withSecret = withEnv({ ...BASE, GLUECRON_OAUTH_CLIENT_ID: 'glc', GLUECRON_OAUTH_CLIENT_SECRET: 'gs' },
      () => providers.signInProviders({ available: available() }));
    assert.deepEqual(linksOf(withSecret), ['gluecron']);
    const noSession = withEnv({ NEXT_PUBLIC_BASE_URL: 'https://example.test', GLUECRON_OAUTH_CLIENT_ID: 'glc' },
      () => providers.signInProviders({ available: available() }));
    assert.deepEqual(linksOf(noSession), []);
    assert.deepEqual(soonOf(noSession), ['password', 'gluecron']);
  });

  it('the Gluecron getter: redirect URI from NEXT_PUBLIC_BASE_URL, base URL from GLUECRON_OAUTH_BASE_URL > GLUECRON_BASE_URL > gluecron.com', ts, () => {
    const cfg = withEnv({ ...BASE, GLUECRON_OAUTH_CLIENT_ID: 'glc' }, () => customerSession.getGluecronOAuthConfig());
    assert.equal(cfg.ok, true);
    assert.equal(cfg.config.redirectUri, 'https://example.test/api/auth/gluecron/callback');
    assert.equal(cfg.config.gluecronBaseUrl, 'https://gluecron.com');
    assert.equal(cfg.config.clientSecret, '');
    const staged = withEnv({ ...BASE, GLUECRON_OAUTH_CLIENT_ID: 'glc', GLUECRON_BASE_URL: 'https://staging.gluecron.com/' }, () => customerSession.getGluecronOAuthConfig());
    assert.equal(staged.config.gluecronBaseUrl, 'https://staging.gluecron.com');
    const missing = withEnv({ SESSION_SECRET: SECRET }, () => customerSession.getGluecronOAuthConfig());
    assert.deepEqual(missing.missing, ['GLUECRON_OAUTH_CLIENT_ID', 'NEXT_PUBLIC_BASE_URL']);
  });

  it('email + password links to /login/password only behind PASSWORD_AUTH_ENABLED', () => {
    const off = providers.signInProviders({ available: {}, passwordAuth: false }).find((e) => e.id === 'password');
    assert.equal(off.href, undefined);
    assert.equal(off.label, 'Email and password');
    const on = providers.signInProviders({ available: {}, passwordAuth: true, next: '/dashboard' }).find((e) => e.id === 'password');
    assert.equal(on.href, '/login/password?next=%2Fdashboard');
  });

  it('PASSWORD_AUTH_ENABLED is a boolean constant, and true only once /login/password exists', () => {
    const flags = read('app/lib/auth-features.ts');
    const m = flags.match(/export const PASSWORD_AUTH_ENABLED = (true|false);/);
    assert.ok(m, 'auth-features.ts must export a literal PASSWORD_AUTH_ENABLED');
    assert.match(read('app/login/page.tsx'), /passwordAuth: PASSWORD_AUTH_ENABLED/);
    if (m[1] === 'true') {
      assert.ok(fs.existsSync(path.join(WEB, 'app/login/password/page.tsx')), 'flag is on but app/login/password/page.tsx is missing');
    }
  });

  it('every error code a callback redirects with has copy', () => {
    for (const rel of ['app/api/auth/callback/route.ts', 'app/api/auth/google/callback/route.ts', 'app/api/auth/gitlab/callback/route.ts', 'app/api/auth/gluecron/callback/route.ts']) {
      const src = read(rel);
      const codes = [...src.matchAll(/\/login\?error=(\w+)`/g), ...src.matchAll(/return fail\("(\w+)"\);/g)].map((m) => m[1]);
      assert.ok(codes.length >= 4, `${rel} redirects with ${codes.length} codes`);
      for (const code of codes) {
        assert.equal(typeof providers.ERROR_COPY[code], 'string', `${rel}: no copy for ${code}`);
        assert.notEqual(providers.errorMessage(code), providers.GENERIC_ERROR, `${rel}: ${code} falls through to the generic line`);
      }
    }
    assert.match(providers.errorMessage('google_token_failed'), /^Google /);
    assert.match(providers.errorMessage('gitlab_user_failed'), /^GitLab /);
    assert.match(providers.errorMessage('gluecron_user_failed'), /^Merjax did not return your profile/);
    assert.match(providers.errorMessage('gluecron_email_unverified'), /^Merjax /);
    assert.equal(providers.errorMessage('nonsense'), providers.GENERIC_ERROR);
    assert.equal(providers.errorMessage(undefined), null);
  });

  it('copy: one sentence on /login and register; no provider "needs" another; Gluecron spelled exactly', () => {
    const page = read('app/login/page.tsx');
    const register = read('app/login/password/register/page.tsx');
    const parts = read('app/components/SignInParts.tsx');
    assert.match(parts, /Signing in creates your account\./);
    assert.match(parts, /Scan <code[^>]*>\{scanId\}<\/code> comes with you\./);
    for (const src of [page, register]) {
      assert.match(src, /<SignInSentence /, 'both pages render the one shared sentence');
      assert.doesNotMatch(src, /no separate sign-up/i, 'never "no separate sign-up" beside "Create an account"');
      assert.match(src, /<UnavailableRow /, 'both pages list what is not available, with its reason');
    }
    assert.doesNotMatch(page, /signing in with GitHub is how an account starts/);
    for (const src of [page, providersSrc]) {
      assert.doesNotMatch(src, /needs? Gluecron/i);
      assert.doesNotMatch(src, /GlueCron|Glue Cron|glue cron/);
      assert.doesNotMatch(src, /Vapron/);
    }
  });
});

// ── Header CTA (owner directive 2026-09-29) ──────────────────────────────────
describe('header: Install Gluecron replaces Install GitHub App', () => {
  const nav = read('app/components/site-nav.ts');
  const navbar = read('app/components/Navbar.tsx');

  // GT-D.2: nothing installs GateTest on Gluecron yet, so the header offers no
  // "Install Gluecron" action and no nav item leads to "Not available yet".
  it('the header has no Install Gluecron action; the door page remains', () => {
    assert.doesNotMatch(nav, /install: \{/);
    assert.doesNotMatch(nav, /Install Gluecron/);
    assert.doesNotMatch(navbar, /NAV_ACTIONS\.install/);
    assert.ok(fs.existsSync(path.join(WEB, 'app', 'connect', 'gluecron', 'page.tsx')), 'the door page exists');
    assert.doesNotMatch(navbar, /target="_blank"/, 'no header action opens a new tab');
    assert.doesNotMatch(nav, /install: \{[^}]*external: true/, 'the header action never leaves the site');
    assert.doesNotMatch(nav, /Install GitHub App/);
  });

  it('no other header/nav surface still says "Install GitHub App"', () => {
    for (const rel of ['app/components/Navbar.tsx', 'app/components/Footer.tsx', 'app/components/SiteChrome.tsx', 'app/components/site-nav.ts']) {
      assert.doesNotMatch(read(rel), /Install GitHub App/, rel);
    }
  });

  // Onboarding audit 2026-10-08 (PR 1b) supersedes the 30 Sep hero order:
  // the hero has ONE primary action, the scan box; the GitHub App is the hero's second, outlined button.
  it('the home hero has one primary button, the scan box; the GitHub App is second', () => {
    const home = read('app/page.tsx');
    const hero = read('app/components/HeroScan.tsx');
    assert.match(home, /<HeroScan \/>/);
    assert.doesNotMatch(home, /v2-btn-primary|btn-cta/, 'the page itself adds no second primary button');
    assert.equal((hero.match(/v2-btn-primary/g) || []).length, 1, 'exactly one primary button in the hero');
    assert.match(hero, /<button type="submit" className="v2-btn v2-btn-primary[^"]*"[^>]*>\s*\{host === "merjax" \? "Check score" : "Scan"\}\s*<\/button>/, 'the primary is the Scan submit (Check score while Merjax is chosen)');
    assert.match(hero, /<a href=\{appInstallUrl\(\)\} className="v2-btn[^"]*"[^>]*>Install the GitHub App<\/a>/);
    assert.ok(hero.indexOf('v2-btn-primary') < hero.indexOf('>Install the GitHub App</a>'), 'scan box comes first');
  });
});

describe('next.config redirects', () => {
  const cfg = read('next.config.ts');

  it('/register, /signup, /sign-up -> /login with an explicit 301', () => {
    assert.match(cfg, /\["\/register", "\/signup", "\/sign-up"\]\.map\(\(source\) => \(\{\s*source,\s*destination: "\/login",\s*statusCode: 301,/);
    assert.match(cfg, /\.\.\.SIGNUP_URLS,/);
  });

  it('/scan, /scans are config redirects (307, empty body), not pages that call redirect(); /docs is a real index page', () => {
    assert.doesNotMatch(cfg, /source: "\/docs"/, '/docs must not redirect: it is the documentation home');
    assert.ok(fs.existsSync(path.join(WEB, 'app', 'docs', 'page.tsx')), '/docs/page.tsx is the documentation index');
    for (const [source, destination] of [['/scan', '/playground'], ['/scans', '/precision']]) {
      assert.match(cfg, new RegExp(`\\{ source: "${source}", destination: "${destination}", permanent: false \\}`), source);
      assert.ok(!fs.existsSync(path.join(WEB, 'app', source, 'page.tsx')), `${source}/page.tsx must not exist - a prerendered redirect page ships an __next_error__ body`);
    }
    assert.match(cfg, /\.\.\.REDIRECT_ONLY_ROUTES,/);
  });

  it('CONTROL — no other public page.tsx redirects unconditionally at top level', () => {
    const offenders = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.next' || e.name === 'admin' || e.name === 'api') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name === 'page.tsx') {
          const src = fs.readFileSync(full, 'utf8');
          // `export default function X() { redirect("/y"); }` and nothing else.
          if (/export default (async )?function \w+\([^)]*\)\s*\{\s*redirect\("[^"]+"\);?\s*\}/.test(src)) offenders.push(path.relative(WEB, full));
        }
      }
    })(path.join(WEB, 'app'));
    assert.deepEqual(offenders, []);
  });
});
