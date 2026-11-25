'use strict';

// =============================================================================
// cookieSecurity — a framework's defaults file defines the setting; an
// application misconfigures it
// =============================================================================
// django/django @ main, scanned 2026-09-14: `django/conf/global_settings.py:581`
// reads `CSRF_COOKIE_HTTPONLY = False` — the framework's own documented default
// — and the rule reported it at confidence 1.0, gate-BLOCKING, as "cookie
// readable from JS. XSS becomes session takeover."
//
// Two things are true about that line, and the rule now knows both:
//   1. `global_settings.py` DEFINES the default. The place an application
//      turns a cookie flag off is its own `settings.py`; a defaults file is a
//      framework's starting point, not a deployment. Every Python cookie rule
//      drops to info there and the message says why.
//   2. `CSRF_COOKIE_HTTPONLY = False` is Django's documented default anywhere:
//      the CSRF token is not a session credential, page JS reads it for AJAX,
//      and Django's docs say HttpOnly on it "doesn't offer any practical
//      protection". Written out in an application it is a warning to look at,
//      not a gate. `SESSION_COOKIE_HTTPONLY = False` in an application keeps
//      blocking — that one IS session takeover.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const CookieSecurityModule = require('../src/modules/cookie-security');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}
function run(projectRoot) {
  const mod = new CookieSecurityModule();
  const result = makeResult();
  return mod.run(result, { projectRoot }).then(() => result);
}
function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
const fired = (r, prefix) => r.checks.filter((c) => !c.passed && c.name.startsWith(prefix));

// django/conf/global_settings.py, the CSRF block verbatim (lines 575-585).
const DJANGO_GLOBAL_SETTINGS = [
  '# Settings for CSRF cookie.',
  'CSRF_COOKIE_NAME = "csrftoken"',
  'CSRF_COOKIE_AGE = 60 * 60 * 24 * 7 * 52',
  'CSRF_COOKIE_DOMAIN = None',
  'CSRF_COOKIE_PATH = "/"',
  'CSRF_COOKIE_SECURE = False',
  'CSRF_COOKIE_HTTPONLY = False',
  'CSRF_COOKIE_SAMESITE = "Lax"',
  'CSRF_HEADER_NAME = "HTTP_X_CSRFTOKEN"',
  'CSRF_TRUSTED_ORIGINS = []',
  'CSRF_USE_SESSIONS = False',
  '',
].join('\n');

describe('cookieSecurity — framework defaults files', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cookie-defaults-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('django/conf/global_settings.py — every cookie finding is info, and says it is a defaults file', async () => {
    write(tmp, 'django/conf/global_settings.py', DJANGO_GLOBAL_SETTINGS);
    const r = await run(tmp);
    const hits = fired(r, 'cookie-sec:py-');
    assert.strictEqual(hits.length, 2, 'both the SECURE and the HTTPONLY line are still on the report');
    for (const h of hits) {
      assert.strictEqual(h.severity, 'info', `${h.name} must not block`);
      assert.match(h.message, /framework defaults file/);
    }
    const httponly = hits.find((h) => h.name === 'cookie-sec:py-cookie-httponly-false:django/conf/global_settings.py:7');
    assert.ok(httponly, 'the finding keeps its line');
  });

  for (const name of ['app/default_settings.py', 'pkg/conf/defaults.py', 'ext/settings_defaults.py']) {
    it(`${name} — SESSION_COOKIE_HTTPONLY = False is info in a defaults file`, async () => {
      write(tmp, name, 'SESSION_COOKIE_HTTPONLY = False\n');
      const r = await run(tmp);
      const hits = fired(r, 'cookie-sec:py-cookie-httponly-false:');
      assert.strictEqual(hits.length, 1);
      assert.strictEqual(hits[0].severity, 'info');
    });
  }

  it('POSITIVE CONTROL — SESSION_COOKIE_HTTPONLY = False in an application settings.py still blocks', async () => {
    write(tmp, 'mysite/settings.py', 'SESSION_COOKIE_HTTPONLY = False\n');
    const r = await run(tmp);
    const hits = fired(r, 'cookie-sec:py-cookie-httponly-false:');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].severity, 'error');
    assert.match(hits[0].message, /session takeover/);
    assert.doesNotMatch(hits[0].message, /framework defaults file/);
  });

  it('POSITIVE CONTROL — httponly=False on set_cookie in application code still blocks', async () => {
    write(tmp, 'app/views.py', 'response.set_cookie("sid", sid, httponly=False)\n');
    const r = await run(tmp);
    const hits = fired(r, 'cookie-sec:py-fastapi-httponly-false:');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].severity, 'error');
  });

  it('NEGATIVE CONTROL — `defaults` as a directory, not the basename, is not a defaults file', async () => {
    write(tmp, 'defaults/settings.py', 'SESSION_COOKIE_HTTPONLY = False\n');
    const r = await run(tmp);
    assert.strictEqual(fired(r, 'cookie-sec:py-cookie-httponly-false:')[0].severity, 'error');
  });
});

describe('cookieSecurity — CSRF_COOKIE_HTTPONLY = False is Django\'s documented default', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cookie-csrf-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('in an application settings.py it is a warning, and the message explains why', async () => {
    write(tmp, 'mysite/settings.py', 'CSRF_COOKIE_HTTPONLY = False\n');
    const r = await run(tmp);
    const hits = fired(r, 'cookie-sec:py-cookie-httponly-false:');
    assert.strictEqual(hits.length, 1, 'still reported — someone wrote it out explicitly');
    assert.strictEqual(hits[0].severity, 'warning');
    assert.match(hits[0].message, /documented default/);
    assert.strictEqual(hits[0].setting, 'CSRF_COOKIE_HTTPONLY');
  });

  it('in a test path it drops one more step, to info', async () => {
    write(tmp, 'tests/settings.py', 'CSRF_COOKIE_HTTPONLY = False\n');
    const r = await run(tmp);
    assert.strictEqual(fired(r, 'cookie-sec:py-cookie-httponly-false:')[0].severity, 'info');
  });

  it('CONTROL PAIR — the two settings on adjacent lines get their own severities', async () => {
    write(tmp, 'mysite/settings.py', 'CSRF_COOKIE_HTTPONLY = False\nSESSION_COOKIE_HTTPONLY = False\n');
    const r = await run(tmp);
    const bySetting = Object.fromEntries(fired(r, 'cookie-sec:py-cookie-httponly-false:').map((h) => [h.setting, h.severity]));
    assert.deepStrictEqual(bySetting, { CSRF_COOKIE_HTTPONLY: 'warning', SESSION_COOKIE_HTTPONLY: 'error' });
  });
});

describe('cookieSecurity — FastAPI httponly=False on the CSRF double-submit cookie', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cookie-csrf-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const KW = 'cookie-sec:py-fastapi-httponly-false';

  it('QUIET: the DavenRoe pair (session httponly=True, CSRF cookie httponly=False)', async () => {
    write(tmp, 'app/session_cookie.py', [
      'def set_session(response, token):',
      '    common = {"path": "/", "secure": True, "samesite": "lax"}',
      '    response.set_cookie(SESSION_COOKIE, token, httponly=True, **common)',
      '    response.set_cookie(CSRF_COOKIE, csrf, httponly=False, **common)',
      '',
    ].join('\n'));
    assert.strictEqual(fired(await run(tmp), KW).length, 0);
  });

  it('QUIET: quoted names, a resolved constant, and a multi-line call', async () => {
    write(tmp, 'a.py', [
      'CSRF_COOKIE = "davenroe_csrf"',
      'response.set_cookie("csrftoken", t, httponly=False)',
      'response.set_cookie("XSRF-TOKEN", t, httponly=False)',
      'response.set_cookie("csrf_token", t, httponly=False)',
      'response.set_cookie("app_csrf_token", t, httponly=False)',
      'response.set_cookie(CSRF_COOKIE, t, httponly=False)',
      'response.set_cookie(',
      '    "davenroe_csrf",',
      '    t, httponly=False,',
      ')',
      '',
    ].join('\n'));
    assert.strictEqual(fired(await run(tmp), KW).length, 0);
  });

  it('FIRES: the same multi-line shape with a session cookie', async () => {
    write(tmp, 'a2.py', [
      'response.set_cookie(',
      '    "session",',
      '    t, httponly=False,',
      ')',
      '',
    ].join('\n'));
    assert.strictEqual(fired(await run(tmp), KW).length, 1);
  });

  it('FIRES: csrf as one segment of an identifier-like name', async () => {
    write(tmp, 'e.py', [
      'resp.set_cookie("csrf_id", sid, httponly=False)',
      'resp.set_cookie("csrf_user", sid, httponly=False)',
      'resp.set_cookie("csrf_userid", sid, httponly=False)',
      'resp.set_cookie("csrf_remember_me", sid, httponly=False)',
      '',
    ].join('\n'));
    assert.strictEqual(fired(await run(tmp), KW).length, 4);
  });

  it('FIRES: a constant named CSRF that resolves to a session cookie name', async () => {
    write(tmp, 'f.py', 'CSRF = "sessionid"\nresp.set_cookie(CSRF, sid, httponly=False)\n');
    assert.strictEqual(fired(await run(tmp), KW).length, 1);
  });

  it('FIRES: an ambiguous constant (two literals, either order, branches, non-literal)', async () => {
    const cases = {
      'i1.py': 'CSRF = "csrf"\nCSRF = "sessionid"\nresp.set_cookie(CSRF, v, httponly=False)\n',
      'i2.py': 'CSRF = "sessionid"\nCSRF = "csrf"\nresp.set_cookie(CSRF, v, httponly=False)\n',
      'i3.py': 'if prod:\n    CSRF = "csrf"\nelse:\n    CSRF = "sessionid"\nresp.set_cookie(CSRF, v, httponly=False)\n',
      'i4.py': 'def a():\n    CSRF = "csrf"\ndef b():\n    CSRF = "sessionid"\n    resp.set_cookie(CSRF, v, httponly=False)\n',
      'i5.py': 'CSRF = "csrf"\nCSRF = os.environ["C"]\nresp.set_cookie(CSRF, v, httponly=False)\n',
      'i6.py': 'CSRF_TOKEN = os.environ["C"]\nresp.set_cookie(CSRF_TOKEN, v, httponly=False)\n',
    };
    for (const [f, src] of Object.entries(cases)) write(tmp, f, src);
    assert.strictEqual(fired(await run(tmp), KW).length, Object.keys(cases).length);
  });

  it('QUIET control: one literal assignment, and an imported token-named constant', async () => {
    write(tmp, 'j1.py', 'CSRF = "csrf"\nresp.set_cookie(CSRF, v, httponly=False)\n');
    write(tmp, 'j2.py', 'from cfg import CSRF_TOKEN\nresp.set_cookie(CSRF_TOKEN, v, httponly=False)\n');
    assert.strictEqual(fired(await run(tmp), KW).length, 0);
  });

  it('FIRES: every way to rebind a constant after CSRF = "csrf" (fail-closed allow-list)', async () => {
    const call = 'resp.set_cookie(CSRF, v, httponly=False)\n';
    const rebinds = [
      'CSRF, X = "sessionid", 1\n',
      'X, CSRF = 1, "sessionid"\n',
      '(CSRF := "sessionid")\n',
      'for CSRF in ["sessionid"]:\n    pass\n',
      'with open(f) as CSRF:\n    pass\n',
      'try:\n    pass\nexcept E as CSRF:\n    pass\n',
      'from cfg import SESS as CSRF\n',
      'globals()["CSRF"] = "sessionid"\n',
      'setattr(mod, "CSRF", "sessionid")\n',
      'X = 1; CSRF = "sessionid"\n',
      'def f(CSRF="sessionid"):\n    pass\n',
      'def f(x, CSRF):\n    pass\n',
      'A = CSRF = "sessionid"\n',
      'CSRF += "x"\n',
      'if prod:\n    CSRF = "sessionid"\n',
      '(CSRF,\n X) = "sessionid", 1\n',
      'globals().update(CSRF="sessionid")\n',
      'ys = [1 for CSRF in range(3)]\n',
      'CSRF \\\n = "sessionid"\n',
      'CSRF, \\\n b = "sessionid", 1\n',
      'CSRF \\\n += "x"\n',
    ];
    rebinds.forEach((r, k) => write(tmp, `rb${k}.py`, `CSRF = "csrf"\n${r}${call}`));
    const got = new Set(fired(await run(tmp), KW).map((c) => c.name.split(':')[2]));
    assert.deepStrictEqual(rebinds.map((_, k) => `rb${k}.py`).filter((f) => !got.has(f)), []);
  });

  it('QUIET controls: DavenRoe CSRF_COOKIE with its other reads, app_csrf_token, an imported name', async () => {
    write(tmp, 'q1.py', [
      'SESSION_COOKIE = "davenroe_session"',
      'CSRF_COOKIE = "davenroe_csrf"',
      'def set_session(response, token, csrf, common):',
      '    response.set_cookie(SESSION_COOKIE, token, httponly=True, **common)',
      '    response.set_cookie(CSRF_COOKIE, csrf, httponly=False, **common)',
      'def clear_session(response):',
      '    for name in (SESSION_COOKIE, CSRF_COOKIE):',
      '        response.delete_cookie(name, path="/")',
      'def check(request):',
      '    cookie = request.cookies.get(CSRF_COOKIE) or ""',
      '    return cookie',
      '',
    ].join('\n'));
    write(tmp, 'q2.py', 'r.set_cookie("app_csrf_token", v, httponly=False)\n');
    write(tmp, 'q3.py', 'from cfg import CSRF_TOKEN\nresp.set_cookie(CSRF_TOKEN, v, httponly=False)\n');
    write(tmp, 'q4.py', 'CSRF = "csrf"\nresp.set_cookie(\n    CSRF,\n    v, httponly=False)\n');
    assert.strictEqual(fired(await run(tmp), KW).length, 0);
  });

  it('FIRES: compound session words before csrf', async () => {
    write(tmp, 'k.py', [
      'r.set_cookie("sessionid_csrf", v, httponly=False)',
      'r.set_cookie("JSESSIONID_csrf", v, httponly=False)',
      'r.set_cookie("PHPSESSID_csrf", v, httponly=False)',
      'r.set_cookie("mysessid_csrf", v, httponly=False)',
      '',
    ].join('\n'));
    assert.strictEqual(fired(await run(tmp), KW).length, 4);
  });

  it('QUIET control: davenroe_csrf and app_csrf_token', async () => {
    write(tmp, 'l.py', 'r.set_cookie("davenroe_csrf", v, httponly=False)\nr.set_cookie("app_csrf_token", v, httponly=False)\n');
    assert.strictEqual(fired(await run(tmp), KW).length, 0);
  });

  it('PERF: identifier set_cookie calls over constants stay linear (growth at 8x, 50k calls at the top)', async () => {
    let last = null;
    const dirs = [];
    try {
    await assertGrowsLinearly(assert, 'set_cookie identifiers', (calls) => {
      const root = makeTempDir('gt-cookie-perf-');
      dirs.push(root);
      const consts = Math.max(1, Math.floor(calls / 5));
      const out = [];
      for (let n = 0; n < consts; n += 1) out.push(`C${n} = "app_csrf"`);
      for (let n = 0; n < calls; n += 1) out.push(`resp.set_cookie(C${n % consts}, v, httponly=False)`);
      out.push('S = "sessionid"', 'resp.set_cookie(S, v, httponly=False)'); // positive control: the file IS scanned
      write(root, 'cookies_big.py', out.join('\n') + '\n');
      return async () => {
        // The runner's default maxFileSize is 1 MiB (src/core/runner.js), which would skip this 3 MB file;
        // the 8 MB here is an explicit opt-in, as a customer's .gatetest.json `maxFileSize` would give.
        const mod = new CookieSecurityModule();
        mod._scanLimits = new (require('../src/core/scan-limits').ScanLimits)({ maxFileSize: '8mb', projectRoot: root });
        const r = makeResult();
        await mod.run(r, { projectRoot: root });
        last = r;
      };
    }, { sizes: [6250, 50000] });
    } finally { for (const d of dirs) removeTempDir(d); }
    assert.strictEqual(fired(last, KW).length, 1, 'only the session cookie fires');
  });

  it('FIRES: a look-alike (Cyrillic) credential prefix', async () => {
    write(tmp, 'g.py', 'resp.set_cookie("\u0455ession_csrf", sid, httponly=False)\n');
    assert.strictEqual(fired(await run(tmp), KW).length, 1);
  });

  it('FIRES: httponly=False in a separate call after a closed CSRF set_cookie', async () => {
    write(tmp, 'h.py', [
      'resp.set_cookie("csrf_token", t, secure=True)',
      'foo(',
      '    a,',
      '    x, httponly=False)',
      '',
    ].join('\n'));
    assert.strictEqual(fired(await run(tmp), KW).length, 1);
  });

  it('FIRES: a session, auth or refresh cookie with httponly=False', async () => {
    write(tmp, 'b.py', [
      'response.set_cookie(SESSION_COOKIE, token, httponly=False)',
      'response.set_cookie("auth_token", t, httponly=False)',
      'response.set_cookie("refresh_token", t, httponly=False)',
      'response.set_cookie("theme", t, httponly=False)',
      '',
    ].join('\n'));
    assert.strictEqual(fired(await run(tmp), KW).length, 4);
  });

  it('FIRES: a cookie whose name mixes csrf with a credential word', async () => {
    write(tmp, 'c.py', 'response.set_cookie("csrf_session", t, httponly=False)\n');
    assert.strictEqual(fired(await run(tmp), KW).length, 1);
  });

  it('FIRES: a call that cannot be located keeps the finding', async () => {
    write(tmp, 'd.py', 'kw = dict(a=1, httponly=False)\n');
    assert.strictEqual(fired(await run(tmp), KW).length, 1);
  });
});
