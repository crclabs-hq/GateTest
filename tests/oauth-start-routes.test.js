'use strict';
/**
 * Characterization of the four OAuth initiate routes (GitHub, GitLab, Google,
 * Merjax). They share lib/oauth-start.ts; this test pins what a visitor and
 * the callback can observe, per route: the provider redirect URL, every
 * cookie set (name, value, flags), the cookie deleted when there is no `next`,
 * and the unconfigured answer (503 page, no env var names). The expected
 * values were captured from the pre-merge per-route code.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/verified-session-harness');
const { loadTsRoute } = h;

const STATE = 'fixed-state';
const FLAGS = { httpOnly: true, sameSite: 'lax', secure: false, maxAge: 600, path: '/' };

async function drive(rel, { configured, next, nodeEnv = 'test' }) {
  const cs = h.customerSession();
  const csFixed = { ...cs, generateState: () => STATE };
  const sets = [];
  const deleted = [];
  const store = { set: (n, v, o) => sets.push([n, v, o]), delete: (n) => deleted.push(n) };
  const headers = { cookies: async () => store };
  const realOauth = require('../website/app/lib/gluecron-oauth.js'); // retired-ok — existing filename
  const glc = {
    ...realOauth,
    pkcePair: () => ({ verifier: 'VERIFIER', challenge: 'CHALLENGE' }),
    discoverEndpoints: async () => ({ authorization_endpoint: 'https://m.test/oauth/authorize' }),
  };
  const unavailable = loadTsRoute('app/lib/auth-unavailable.ts');
  const nextServer = { NextResponse: h.FakeResponse, NextRequest: class {} };
  const mocks = { 'next/server': nextServer, 'next/headers': headers };
  const lib = {
    'customer-session': csFixed, 'auth-unavailable': unavailable, 'gluecron-oauth': glc, // retired-ok — existing filename
  };
  const startMocks = { ...mocks, './customer-session': csFixed, './auth-unavailable': unavailable };
  for (const [k, v] of Object.entries(lib)) mocks[`../../../lib/${k}`] = v;
  mocks['../../../lib/oauth-start'] = loadTsRoute('app/lib/oauth-start.ts', startMocks);
  const saved = { ...process.env };
  const restore = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  Object.assign(process.env, { NODE_ENV: nodeEnv, SESSION_SECRET: h.SECRET, NEXT_PUBLIC_BASE_URL: 'https://site.test' });
  for (const k of ['GITHUB', 'GITLAB', 'GOOGLE']) {
    delete process.env[`${k}_CLIENT_ID`]; delete process.env[`${k}_CLIENT_SECRET`];
    if (configured) { process.env[`${k}_CLIENT_ID`] = 'cid'; process.env[`${k}_CLIENT_SECRET`] = 'sec'; }
  }
  // retired-ok — existing env names
  const glcEnv = ['GLUECRON_OAUTH_CLIENT_ID', 'GLUECRON_OAUTH_CLIENT_SECRET']; // retired-ok — existing env names
  for (const k of glcEnv) { delete process.env[k]; if (configured) process.env[k] = 'cid'; }
  try {
    const route = loadTsRoute(rel, mocks);
    const qs = next === undefined ? '' : `?next=${encodeURIComponent(next)}`;
    const res = await route.GET({ nextUrl: new URL(`https://site.test/x${qs}`) });
    return { res, sets, deleted, body: res.body && res.text ? await res.text() : '' };
  } finally { restore(); }
}

const ROUTES = [
  { rel: 'app/api/auth/github/route.ts', label: 'GitHub', prefix: 'gh',
    url: 'https://github.com/login/oauth/authorize?client_id=cid&redirect_uri=https%3A%2F%2Fsite.test%2Fapi%2Fauth%2Fcallback&scope=read%3Auser+user%3Aemail&state=fixed-state', extra: [] },
  { rel: 'app/api/auth/gitlab/route.ts', label: 'GitLab', prefix: 'gl',
    url: 'https://gitlab.com/oauth/authorize?client_id=cid&redirect_uri=https%3A%2F%2Fsite.test%2Fapi%2Fauth%2Fgitlab%2Fcallback&response_type=code&scope=read_user&state=fixed-state', extra: [] },
  { rel: 'app/api/auth/google/route.ts', label: 'Google', prefix: 'goog',
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=cid&redirect_uri=https%3A%2F%2Fsite.test%2Fapi%2Fauth%2Fgoogle%2Fcallback&response_type=code&scope=openid+email+profile&state=fixed-state&access_type=online&prompt=select_account', extra: [] },
  { rel: 'app/api/auth/gluecron/route.ts', label: 'Merjax', prefix: 'glc', pkce: true }, // retired-ok — existing route path
];

for (const r of ROUTES) {
  describe(`${r.label} initiate route`, () => {
    it('sets state (+ PKCE verifier) then next, all httpOnly/lax/600s/path /, and redirects to the provider', async () => {
      const { res, sets, deleted } = await drive(r.rel, { configured: true, next: '/dashboard/usage' });
      const names = [`${r.prefix}_oauth_state`, ...(r.pkce ? [`${r.prefix}_oauth_pkce`] : []), `${r.prefix}_oauth_next`];
      assert.deepEqual(sets.map((s) => s[0]), names);
      assert.deepEqual(sets.map((s) => s[1]), [STATE, ...(r.pkce ? ['VERIFIER'] : []), '/dashboard/usage']);
      for (const s of sets) assert.deepEqual(s[2], FLAGS);
      assert.deepEqual(deleted, []);
      assert.equal(res.status, 307);
      const loc = res.headers.get('location');
      if (r.pkce) {
        assert.match(loc, /^https:\/\/m\.test\/oauth\/authorize\?/);
        assert.match(loc, /code_challenge=CHALLENGE/);
        assert.match(loc, /state=fixed-state/);
      } else {
        assert.equal(loc, r.url);
      }
    });
    it('control: no or unsafe next sets no next cookie and deletes any stale one', async () => {
      for (const next of [undefined, 'https://evil.example/', '//evil.example/']) {
        const { sets, deleted } = await drive(r.rel, { configured: true, next });
        assert.ok(!sets.some((s) => s[0].endsWith('_oauth_next')), `next=${next}`);
        assert.deepEqual(deleted, [`${r.prefix}_oauth_next`]);
      }
    });
    it('production sets Secure on every cookie', async () => {
      const { sets } = await drive(r.rel, { configured: true, next: '/x', nodeEnv: 'production' });
      for (const s of sets) assert.equal(s[2].secure, true);
    });
    it('unconfigured: a 503 HTML page naming the provider, no cookies, no env var names', async () => {
      const { res, sets, deleted, body } = await drive(r.rel, { configured: false, next: '/x' });
      assert.equal(res.status, 503);
      assert.deepEqual([sets.length, deleted.length], [0, 0]);
      assert.match(res.headers.get('content-type'), /text\/html/);
      assert.ok(!/CLIENT_(ID|SECRET)/.test(body));
      assert.ok(body.includes(r.label));
    });
  });
}
