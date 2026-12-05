'use strict';

// GT-F.263: Python single-line string literal blanking in scanPyCode (control
// pairs) and removal of the dead `_findUnquotedHash` helper.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const CookieSecurityModule = require('../src/modules/cookie-security');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

async function scanPy(tmp, rel, src) {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, src);
  const result = makeResult();
  await new CookieSecurityModule().run(result, { projectRoot: tmp });
  return result.checks.filter((c) => !c.passed && c.name.startsWith('cookie-sec:py-'));
}

describe('cookieSecurity — Python single-line string literals (GT-F.263)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f263-pystr-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const quietCases = [
    ['double-quoted set_cookie example', 'doc = "response.set_cookie(\'session_id\', tok, httponly=False)"\n'],
    ['single-quoted set_cookie example', 'msg = \'response.set_cookie("session_id", tok, httponly=False)\'\n'],
    ['single-quoted SESSION_COOKIE_HTTPONLY', "msg = 'SESSION_COOKIE_HTTPONLY = False'\n"],
    ['double-quoted SESSION_COOKIE_SECURE', 'msg = "SESSION_COOKIE_SECURE = False"\n'],
    ['escaped quotes inside string literal', 'msg = "avoid \\"set_cookie(\'sid\', v, httponly=False)\\""\n'],
    ['backslash-continued single-line string', 'doc = "avoid \\\n, httponly=False"\n'],
    ['hash inside single-line string', 'msg = "note # , httponly=False"\n'],
    ['CSRF cookie exemption preserved', 'response.set_cookie("csrf_token", tok, httponly=False)\n'],
    ['secure cookie after string literal', 'doc = "cookie docs"\nresponse.set_cookie("session_id", tok, httponly=True, secure=True)\n'],
  ];

  for (const [label, src] of quietCases) {
    it(`QUIET control: ${label}`, async () => {
      const hits = await scanPy(tmp, 'app/views.py', src);
      assert.strictEqual(hits.length, 0);
    });
  }

  it('MUST FIRE: real set_cookie(httponly=False) fires on exact line', async () => {
    const src = [
      'doc = "response.set_cookie(\'session_id\', tok, httponly=False)"',
      'response.set_cookie("session_id", tok, httponly=False)',
      '',
    ].join('\n');
    const hits = await scanPy(tmp, 'app/views.py', src);
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].name, 'cookie-sec:py-fastapi-httponly-false:app/views.py:2');
    assert.strictEqual(hits[0].severity, 'error');
    assert.strictEqual(hits[0].line, 2);
  });

  it('MUST FIRE: real Django cookie settings fire on exact lines', async () => {
    const src = [
      "doc = 'SESSION_COOKIE_HTTPONLY = False'",
      'SESSION_COOKIE_HTTPONLY = False',
      'SESSION_COOKIE_SECURE = False',
      'CSRF_COOKIE_SECURE = False',
      '',
    ].join('\n');
    const hits = await scanPy(tmp, 'app/settings.py', src);
    assert.deepStrictEqual(
      hits.map((h) => [h.name, h.severity, h.line]),
      [
        ['cookie-sec:py-cookie-httponly-false:app/settings.py:2', 'error', 2],
        ['cookie-sec:py-cookie-secure-false:app/settings.py:3', 'warning', 3],
        ['cookie-sec:py-cookie-secure-false:app/settings.py:4', 'warning', 4],
      ],
    );
  });

  it('MUST FIRE: real call after string ending with escaped backslash', async () => {
    const src = 'msg = "path \\\\"; response.set_cookie("session_id", tok, httponly=False)\n';
    const hits = await scanPy(tmp, 'app/views.py', src);
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].line, 1);
  });

  it('MUST FIRE: real call after string containing # or triple quotes', async () => {
    const src = [
      'a = "#"; response.set_cookie("session_id", tok, httponly=False)',
      'b = \'"""\'',
      'response.set_cookie("session_id", tok, httponly=False)',
      '',
    ].join('\n');
    const hits = await scanPy(tmp, 'app/views.py', src);
    assert.deepStrictEqual(hits.map((h) => h.line), [1, 3]);
  });

  it('MUST FIRE: unclosed single-line quote does not swallow later lines', async () => {
    const src = [
      'broken = "unclosed',
      'response.set_cookie("session_id", tok, httponly=False)',
      '',
    ].join('\n');
    const hits = await scanPy(tmp, 'app/views.py', src);
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].line, 2);
  });

  it('MIXED control: flags only live code beside single-line, triple-quoted, and exempt calls', async () => {
    const src = [
      'doc1 = "response.set_cookie(\'session_id\', tok, httponly=False)"',
      'doc2 = """',
      'response.set_cookie("session_id", tok, httponly=False)',
      'SESSION_COOKIE_HTTPONLY = False',
      '"""',
      'response.set_cookie("csrf_token", tok, httponly=False)',
      'response.set_cookie("session_id", tok, httponly=True, secure=True)',
      'response.set_cookie("session_id", tok, httponly=False)',
      'SESSION_COOKIE_HTTPONLY = False',
      '',
    ].join('\n');
    const hits = await scanPy(tmp, 'app/mixed.py', src);
    assert.deepStrictEqual(
      hits.map((h) => [h.name, h.line]),
      [
        ['cookie-sec:py-fastapi-httponly-false:app/mixed.py:8', 8],
        ['cookie-sec:py-cookie-httponly-false:app/mixed.py:9', 9],
      ],
    );
  });

  it('dead `_findUnquotedHash` helper is removed from CookieSecurityModule', () => {
    assert.strictEqual(CookieSecurityModule.prototype._findUnquotedHash, undefined);
  });
});
