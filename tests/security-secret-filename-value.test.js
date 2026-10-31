'use strict';

// =============================================================================
// security:secret — a value that names a FILE is a name, not a credential
// =============================================================================
// django docs/_ext/djangodocs.py:287 (verdict #90, 2026-10-24):
//
//     for token in cmdline.split():
//         ...
//         elif token == "make":
//             token = "make.bat"
//
// `token` is the loop variable of a command-line rewriter and its value is a
// filename. secrets.js has known that since 2026-09-14 (FILENAME_VALUE_RE —
// its comment cites this very line); security.js never applied it, so the
// line blocked under `security:secret` at confidence 1.0 and took the
// `security:secrets-scan` rollup with it (verdict #91). The shape now has
// one definition, src/core/secret-value-shape.js, and both rules call it.
//
// The positive controls are credential-named assignments that look like the
// exemption and are not: a credential-shaped value wearing an extension, a
// path, an unknown extension, a plain token.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecurityModule = require('../src/modules/security');
const { TestResult } = require('../src/core/runner');
const { isBlockingCheck } = require('../src/core/confidence');

// Credential-shaped values are assembled at run time so no literal key sits
// in this file.
const RANDOM16 = ['Xk9fP2mQ', '7rT4wZ8v'].join('');
const LIVE_KEY = ['sk_live_', '51HxQz8d', 'LmP3vNtR2kY'].join('');

async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sec-filename-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    const result = new TestResult('security', { projectRoot: root });
    result.start();
    await new SecurityModule().run(result, { projectRoot: root });
    return {
      lines: result.checks.filter((c) => !c.passed && c.name.startsWith('security:secret:')).map((c) => `${c.file}:${c.line}`),
      rollup: result.checks.find((c) => c.name === 'security:secrets-scan'),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const DJANGODOCS = [
  'def args_to_win(cmdline):',
  '    changed = False',
  '    out = []',
  '    for token in cmdline.split():',
  '        if token == "make":',
  '            token = "make.bat"',
  '            changed = True',
  '        out.append(token)',
  '    return out',
  '',
].join('\n');

describe('security:secret — filename values (django djangodocs.py:287)', () => {
  it('silent: `token = "make.bat"` — and the secrets rollup passes', async () => {
    const r = await scan({ 'docs/_ext/djangodocs.py': DJANGODOCS });
    assert.deepStrictEqual(r.lines, []);
    assert.strictEqual(r.rollup.passed, true, r.rollup.message);
  });

  it('silent: a dotted config filename on a credential-named key', async () => {
    const r = await scan({ 'src/paths.js': 'const token = "settings.local.json";\n' });
    assert.deepStrictEqual(r.lines, []);
  });

  it('POSITIVE CONTROL: a credential-shaped value wearing a file extension still fires', async () => {
    const r = await scan({ 'src/a.py': `token = "${RANDOM16}.json"\n` });
    assert.deepStrictEqual(r.lines, ['src/a.py:1']);
    // The rollup is a note since 2026-10-31: the per-file finding is the blocking unit.
    assert.ok(!isBlockingCheck(r.rollup));
  });

  it('POSITIVE CONTROL: a path (with slashes) is not a filename value', async () => {
    const r = await scan({ 'src/a.py': 'secret = "../keys/prod_signing.key"\n' });
    assert.deepStrictEqual(r.lines, ['src/a.py:1']);
  });

  it('POSITIVE CONTROL: an extension the filename shape does not know still fires', async () => {
    const r = await scan({ 'src/a.py': 'password = "hunter22.backup"\n' });
    assert.deepStrictEqual(r.lines, ['src/a.py:1']);
  });

  it('POSITIVE CONTROL: a live-looking API key with no extension still fires', async () => {
    const r = await scan({ 'src/a.js': `const api_key = "${LIVE_KEY}";\n` });
    assert.deepStrictEqual(r.lines, ['src/a.js:1']);
  });

  it('mixed: the filename line is silent, the secret on the next line still fires', async () => {
    const r = await scan({ 'src/a.py': `token = "make.bat"\npassword = "${RANDOM16}"\n` });
    assert.deepStrictEqual(r.lines, ['src/a.py:2']);
  });
});

describe('secret-value-shape — one definition, both callers', () => {
  it('neither module declares its own FILENAME_VALUE_RE or entropy guard', () => {
    for (const rel of ['src/modules/secrets.js', 'src/modules/security.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.ok(!/const\s+FILENAME_VALUE_RE\s*=/.test(src), `${rel} declares its own FILENAME_VALUE_RE`);
      assert.ok(!/function\s+isCredentialShaped\s*\(/.test(src), `${rel} declares its own isCredentialShaped`);
      assert.ok(/require\('\.\.\/core\/secret-value-shape'\)/.test(src), `${rel} does not use the shared definition`);
    }
  });
});
