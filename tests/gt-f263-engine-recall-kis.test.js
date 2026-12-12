'use strict';

// GT-F.263: Control-pair regression suite closing engine Known Issues
// KI #259 (cookie-security Python triple-quoted strings & masked set_cookie),
// KI #260 (wp-malware CSS hidden-iframe recall + precision), and
// KI #261 (cookie-security stat-before-read >5 MB / unreadable NOT CHECKED).

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const CookieSecurityModule = require('../src/modules/cookie-security');
const WpMalwarePatternsModule = require('../src/modules/wp-malware-patterns');
const { ScanLimits } = require('../src/core/scan-limits');
const { TestResult } = require('../src/core/runner');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

async function runCookie(projectRoot, maxFileSize) {
  const result = makeResult();
  const mod = new CookieSecurityModule();
  if (maxFileSize !== undefined) mod._scanLimits = new ScanLimits({ maxFileSize, projectRoot });
  await mod.run(result, { projectRoot });
  return result;
}

async function scanWp(body, url = 'https://site.example') {
  const result = new TestResult('wpMalwarePatterns');
  await new WpMalwarePatternsModule().run(result, {
    wpMalwarePatterns: { url, fetchFn: async () => ({ status: 200, body }) },
  });
  return JSON.stringify(result.toJSON());
}

const wpFires = (t) => /wp-malware:hidden-iframe/.test(t) && /Malware indicator/.test(t);
const wpFrame = (style) => `<iframe src="//evil.example/x" style="${style}"></iframe>`;

describe('KI #259 — cookieSecurity Python triple-quoted strings & masked set_cookie (GT-F.263)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f263-ki259-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const scanPy = async (src) => {
    fs.writeFileSync(path.join(tmp, 'app.py'), src);
    const r = await runCookie(tmp);
    return r.checks.filter((c) => !c.passed && c.name.startsWith('cookie-sec:py-'));
  };

  const mustFire = [
    [
      'triple-quoted docstring with set_cookie("csrf_token",) before real call',
      'doc = """\nset_cookie("csrf_token", "x",\n"""\ncustom_cookie("session_id", tok, httponly=False)\n',
      'cookie-sec:py-fastapi-httponly-false:app.py:4',
    ],
    [
      'single-line string with set_cookie("csrf_token",) on same line as real call',
      'x = \'set_cookie("csrf_token",\'; custom_cookie("session_id", tok, httponly=False)\n',
      'cookie-sec:py-fastapi-httponly-false:app.py:1',
    ],
    [
      'comment with set_cookie("csrf_token",) before real call',
      '# set_cookie("csrf_token",\ncustom_cookie("session_id", tok, httponly=False)\n',
      'cookie-sec:py-fastapi-httponly-false:app.py:2',
    ],
    [
      'exempt CSRF set_cookie on same line before real session_id set_cookie',
      'resp.set_cookie("csrf_token", tok, httponly=False); resp.set_cookie("session_id", tok, httponly=False)\n',
      'cookie-sec:py-fastapi-httponly-false:app.py:1',
    ],
    [
      'Django SESSION_COOKIE_HTTPONLY after closing """ on same line',
      'x = """\ndoc\n"""; SESSION_COOKIE_HTTPONLY = False\n',
      'cookie-sec:py-cookie-httponly-false:app.py:3',
    ],
    [
      "Django SESSION_COOKIE_SECURE after closing ''' on same line",
      "x = '''\ndoc\n'''; SESSION_COOKIE_SECURE = False\n",
      'cookie-sec:py-cookie-secure-false:app.py:3',
    ],
    [
      'escaped backslash before closing """ then real call',
      'x = """a\\\\"""\nresp.set_cookie("session_id", tok, httponly=False)\n',
      'cookie-sec:py-fastapi-httponly-false:app.py:2',
    ],
    [
      'real session set_cookie with multiline triple-quoted value arg',
      'resp.set_cookie("session_id", """\nmultiline\n""", httponly=False)\n',
      'cookie-sec:py-fastapi-httponly-false:app.py:3',
    ],
  ];

  for (const [label, src, expectedName] of mustFire) {
    it(`FIRES: ${label}`, async () => {
      const hits = await scanPy(src);
      assert.strictEqual(hits.length, 1);
      assert.strictEqual(hits[0].name, expectedName);
    });
  }

  const mustStayQuiet = [
    [
      'calls and settings wholly inside """ block',
      'doc = """\nresp.set_cookie("session_id", tok, httponly=False)\nSESSION_COOKIE_HTTPONLY = False\n"""\n',
    ],
    [
      "settings wholly inside ''' block",
      "doc = '''\nSESSION_COOKIE_SECURE = False\n'''\n",
    ],
    [
      'legitimate CSRF set_cookie with multiline triple-quoted value arg',
      'resp.set_cookie("csrf_token", """\nmultiline\n""", httponly=False)\n',
    ],
    [
      'semicolon + Django setting inside a string literal',
      'x = "; SESSION_COOKIE_HTTPONLY = False"\n',
    ],
    [
      'exempt CSRF set_cookie followed on same line by safe session_id set_cookie',
      'resp.set_cookie("csrf_token", tok, httponly=False); resp.set_cookie("session_id", tok, httponly=True)\n',
    ],
  ];

  for (const [label, src] of mustStayQuiet) {
    it(`QUIET control: ${label}`, async () => {
      const hits = await scanPy(src);
      assert.strictEqual(hits.length, 0);
    });
  }
});

describe('KI #260 — wpMalwarePatterns CSS hidden-iframe recall & precision (GT-F.263)', () => {
  const FIRE_STYLES = [
    "opacity:0;font-family:';opacity:1'", 'opacity:0;opacity:bogus', 'transform:scale(0);transform:bogus',
    'visibility:collapse;visibility:bogus', 'position:absolute;left:-9999px;left:bogus',
    'clip-path:inset(100%);clip-path:bogus', 'clip:rect(0px,0,0,0px)', 'clip:rect(+0px,10px,-0px,0px)',
    'clip:rect(10px,10px,5px,0px)', 'clip:rect(0px,5px,10px,10px)', 'clip-path:rect(0 0 0 0)',
    'clip-path:xywh(0 0 0 0)', 'clip-path:xywh(10px 10px 0px 100px)', 'scale:0', 'scale:1 0', 'scale:calc(1 - 1)',
    'translate:-9999px', 'translate:0 -100vw', 'translate:calc(-5000px - 5000px)', 'transform:scale(-0.001)',
    'opacity:calc(0)', 'opacity:calc(1 - 1)', 'position:absolute;left:calc(-9999px)',
    'position:absolute;inset:calc(-9999px)', 'position:absolute;inset:calc(-5000px - 5000px)',
    'position:absolute;left:-9999px;position:bogus', 'filter:opacity(0);filter:bogus',
    'filter:opacity(0);filter:blur(2px) bogus()', 'opacity:0;opacity:calc(1px)', 'opacity:0;opacity:calc(1$bogus)',
    'scale:0;scale:calc(1px)', 'scale:0;scale:1 1 1 1', 'translate:-9999px;translate:auto',
    'translate:-9999px;translate:10px 20px 30px 40px', 'clip:rect(0,0,0,0);clip:rect(bogus)',
    'clip:rect(0,0,0,0);clip:rect(0,10px,10px,bogus)', 'transform:scale(0);transform:bogus()',
    'transform:scale(0);transform:scale(1) bogus', 'transform:scale(0);transform:scale(1)bogus',
    'transform:translateX(0)scale(0)', 'filter:blur(0px)opacity(0)',
    'filter:drop-shadow(0 0 0 rgb(0,0,0)) opacity(0)', 'clip-path:inset(100%)border-box',
    'clip:rect(0pt,0pt,0pt,0pt)', 'opacity:0;opacity:calc(1e999 - 1e999)',
    'clip-path:inset(100%);clip-path:bogus()', 'clip-path:inset(100%);clip-path:circle(50%) bogus',
    'transform:scale(\n0)', 'transform:scale(&#10;0)', 'filter:opacity(\n0)', 'clip-path:inset(\n100%)',
    'transform:scale(0);transform:scale(1', 'transform:scale(0);transform:scale(1))',
  ];

  const QUIET_STYLES = [
    "font-family:';opacity:0';opacity:1", 'opacity:0;opacity:1', 'transform:scale(0);transform:none',
    'transform:scale(0);transform:scale(1)', 'transform:translateX(0)scale(1)', 'transform:translate(0,-1000%)',
    'visibility:collapse;visibility:visible', 'position:absolute;left:-9999px;left:0',
    'position:absolute;left:-9999px;position:static', 'filter:opacity(0);filter:none',
    'filter:opacity(0);filter:opacity(1)', 'filter:drop-shadow(0 0 0 rgb(0,0,0)) opacity(1)',
    'clip-path:inset(100%);clip-path:none', 'clip-path:inset(100%);clip-path:border-box',
    'clip:rect(0,0,0,0);clip:auto', 'clip:rect(0,0,0,0);clip:rect(0,10px,10px,0)',
    'clip:rect(0pt,10pt,10pt,0pt)', 'clip:rect(0px,100px,100px,0px)', 'clip-path:rect(0px 100px 100px 0px)',
    'clip-path:xywh(10px 10px 200px 100px)', 'scale:0;scale:1', 'scale:1', 'scale:0.5', 'scale:-1',
    'scale:1 1 0', 'scale:none', 'translate:-9999px;translate:0', 'translate:-10px', 'translate:-100%',
    'translate:0 0 -9999px', 'translate:none', 'transform:scale(-1)', 'opacity:calc(0.5 + 0.5)',
    'position:absolute;left:calc(-10px)', 'transform:scale(0);transform:scale(\n1)',
    'filter:opacity(0);filter:opacity(\n1)', 'clip-path:inset(100%);clip-path:inset(\n0%)',
  ];

  for (const s of FIRE_STYLES) {
    it(`FIRES style: ${s}`, async () => {
      assert.ok(wpFires(await scanWp(wpFrame(s))), s);
    });
  }

  for (const s of QUIET_STYLES) {
    it(`QUIET control style: ${s}`, async () => {
      assert.ok(!wpFires(await scanWp(wpFrame(s))), s);
    });
  }

  it('FIRES: HTML boolean hidden attribute on off-origin iframe', async () => {
    assert.ok(wpFires(await scanWp('<iframe hidden src="//evil.example/x"></iframe>')));
    assert.ok(wpFires(await scanWp('<iframe hidden="hidden" src="//evil.example/x"></iframe>')));
  });

  it('QUIET control: benign hidden iframes and non-hidden data-hidden attribute', async () => {
    assert.ok(!wpFires(await scanWp('<iframe hidden src="/sync.html"></iframe>')));
    assert.ok(!wpFires(await scanWp('<noscript><iframe hidden src="https://www.googletagmanager.com/ns.html?id=GTM-X"></iframe></noscript>')));
    assert.ok(!wpFires(await scanWp('<iframe data-hidden="true" src="//video.example/e" width="600" height="400"></iframe>')));
  });

  it('linear: quoted semicolons and invalid declarations scale linearly', async () => {
    await assertGrowsLinearly(assert, 'quoted semicolons and bogus decls', (n) => {
      const page = wpFrame(`font-family:'${';'.repeat(n * 8)}';${'opacity:bogus;'.repeat(n)}opacity:1`);
      return async () => { await scanWp(page); };
    }, { sizes: [400, 3200] });
  });
});

describe('KI #261 — cookieSecurity >5 MB oversize & unreadable NOT CHECKED (GT-F.263)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f263-ki261-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('emits NOT CHECKED with reasonKind, byte size, and honest summary BEFORE reading >5 MB file', async () => {
    const bigPath = path.join(tmp, 'huge.js');
    fs.writeFileSync(bigPath, 'app.use(session({ httpOnly: false }));\n' + ' '.repeat(5 * 1024 * 1024 + 64));

    const origRead = fs.readFileSync;
    let readCalledOnHuge = false;
    fs.readFileSync = function wrappedRead(p, ...args) {
      if (path.resolve(String(p)) === path.resolve(bigPath)) readCalledOnHuge = true;
      return origRead.call(fs, p, ...args);
    };
    let r;
    try {
      r = await runCookie(tmp, 0);
    } finally {
      fs.readFileSync = origRead;
    }

    assert.strictEqual(readCalledOnHuge, false, 'oversize file must be rejected by stat BEFORE fs.readFileSync');
    const nc = r.checks.filter((c) => c.name === 'cookie-sec:not-checked:oversize:huge.js');
    assert.strictEqual(nc.length, 1);
    assert.strictEqual(nc[0].passed, false);
    assert.strictEqual(nc[0].notChecked, true);
    assert.strictEqual(nc[0].severity, 'info');
    assert.strictEqual(nc[0].reasonKind, 'stopped-at-work-limit');
    assert.ok(nc[0].bytes > 5 * 1024 * 1024);
    assert.strictEqual(nc[0].limitBytes, 5 * 1024 * 1024);
    assert.match(nc[0].message, /not checked.*huge\.js.*5 MB/i);

    const summary = r.checks.find((c) => c.name === 'cookie-sec:summary');
    assert.ok(summary);
    assert.strictEqual(summary.fileCount, 0);
    assert.strictEqual(summary.totalFiles, 1);
    assert.strictEqual(summary.notCheckedCount, 1);
    assert.match(summary.message, /0 file\(s\) scanned.*1 oversize.*huge\.js/i);
  });

  it('measures UTF-8 bytes, not UTF-16 chars: multi-byte file <5M chars but >5 MB bytes is NOT CHECKED', async () => {
    // 2.7M copies of 2-byte UTF-8 char 'é' => 2.7M JS chars, 5.4 MB on disk.
    fs.writeFileSync(path.join(tmp, 'utf8big.py'), '# ' + 'é'.repeat(2_700_000) + '\n');
    const r = await runCookie(tmp, 0);
    const nc = r.checks.filter((c) => c.name === 'cookie-sec:not-checked:oversize:utf8big.py');
    assert.strictEqual(nc.length, 1);
    assert.strictEqual(nc[0].notChecked, true);
    assert.strictEqual(nc[0].reasonKind, 'stopped-at-work-limit');
    assert.ok(nc[0].bytes > 5 * 1024 * 1024);
  });

  it('emits NOT CHECKED (file-unreadable) when a file cannot be read', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const locked = path.join(tmp, 'locked.py');
    fs.writeFileSync(locked, 'SESSION_COOKIE_HTTPONLY = False\n');
    fs.chmodSync(locked, 0o000);
    try {
      const r = await runCookie(tmp);
      const nc = r.checks.filter((c) => c.name === 'cookie-sec:not-checked:locked.py');
      assert.strictEqual(nc.length, 1);
      assert.strictEqual(nc[0].passed, false);
      assert.strictEqual(nc[0].notChecked, true);
      assert.strictEqual(nc[0].reasonKind, 'file-unreadable');
      assert.match(nc[0].message, /not checked.*locked\.py/i);
      const summary = r.checks.find((c) => c.name === 'cookie-sec:summary');
      assert.strictEqual(summary.fileCount, 0);
      assert.strictEqual(summary.notCheckedCount, 1);
    } finally {
      fs.chmodSync(locked, 0o644);
    }
  });

  it('QUIET control: normal-sized file produces zero not-checked and flags real issue cleanly', async () => {
    fs.writeFileSync(path.join(tmp, 'normal.py'), 'resp.set_cookie("session_id", tok, httponly=False)\n');
    const r = await runCookie(tmp);
    assert.strictEqual(r.checks.filter((c) => c.notChecked).length, 0);
    const hits = r.checks.filter((c) => !c.passed && c.name.startsWith('cookie-sec:py-fastapi-httponly-false'));
    assert.strictEqual(hits.length, 1);
    const summary = r.checks.find((c) => c.name === 'cookie-sec:summary');
    assert.strictEqual(summary.fileCount, 1);
    assert.strictEqual(summary.notCheckedCount, 0);
  });
});
