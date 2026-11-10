'use strict';
/**
 * The git host's name, origin, domains and env aliases have ONE definition,
 * in two byte-identical copies (the npm package ships src/ without website/).
 * This test pins the values, the alias semantics, the drift guard, and a guard
 * that no runtime file re-introduces a second default or a bare env read.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ENGINE = path.join(ROOT, 'src/core/git-host-config.js');
const WEB = path.join(ROOT, 'website/app/lib/git-host-config.js');
const engine = require(ENGINE);
const web = require(WEB);

function sharedBlock(file) {
  const t = fs.readFileSync(file, 'utf8');
  const a = t.indexOf('// BEGIN SHARED');
  const b = t.indexOf('// END SHARED');
  assert.ok(a >= 0 && b > a, `${file} lost its SHARED markers`);
  return t.slice(a, b);
}

describe('git-host-config values', () => {
  it('names the host Merjax at https://merjax.com and still knows gluecron.com', () => {
    assert.strictEqual(engine.GIT_HOST_NAME, 'Merjax');
    assert.strictEqual(engine.DEFAULT_GIT_HOST_URL, 'https://merjax.com');
    assert.deepStrictEqual([...engine.GIT_HOST_DOMAINS], ['merjax.com', 'gluecron.com']);
  });

  it('isGitHostDomain: whole labels only', () => {
    for (const ok of ['merjax.com', 'gluecron.com', 'www.merjax.com', 'api.gluecron.com', 'MERJAX.COM.']) {
      assert.strictEqual(engine.isGitHostDomain(ok), true, ok);
    }
    for (const no of ['merjax.com.evil.com', 'notmerjax.com', 'github.com', '', undefined, 3]) {
      assert.strictEqual(engine.isGitHostDomain(no), false, String(no));
    }
  });

  it('the repo-URL pattern takes both domains', () => {
    for (const u of ['https://merjax.com/o/r', 'https://gluecron.com/o/r.git?x=1']) {
      const m = u.match(engine.GIT_HOST_REPO_URL_RE);
      assert.ok(m && m[1] === 'o' && m[2].startsWith('r'), u);
    }
    assert.strictEqual('https://github.com/o/r'.match(engine.GIT_HOST_REPO_URL_RE), null);
  });
});

describe('merjaxEnv alias semantics', () => {
  it('prefers MERJAX_, falls back to GLUECRON_, treats empty as unset', () => {
    assert.strictEqual(engine.merjaxEnv('API_TOKEN', { MERJAX_API_TOKEN: 'new', GLUECRON_API_TOKEN: 'old' }), 'new');
    assert.strictEqual(engine.merjaxEnv('API_TOKEN', { GLUECRON_API_TOKEN: 'old' }), 'old');
    assert.strictEqual(engine.merjaxEnv('API_TOKEN', { MERJAX_API_TOKEN: '  ', GLUECRON_API_TOKEN: 'old' }), 'old');
    assert.strictEqual(engine.merjaxEnv('API_TOKEN', { MERJAX_API_TOKEN: '' }), undefined);
    assert.strictEqual(engine.merjaxEnv('API_TOKEN', {}), undefined);
  });

  it('gitHostBaseUrl defaults to merjax.com and honours either name', () => {
    assert.strictEqual(engine.gitHostBaseUrl({}), 'https://merjax.com');
    assert.strictEqual(engine.gitHostBaseUrl({ GLUECRON_BASE_URL: 'https://old.example' }), 'https://old.example');
    assert.strictEqual(engine.gitHostBaseUrl({ MERJAX_BASE_URL: 'https://n.example', GLUECRON_BASE_URL: 'https://o.example' }), 'https://n.example');
  });
});

describe('git-host-config — engine and website copies must not drift', () => {
  it('shared blocks are byte-identical', () => {
    assert.strictEqual(sharedBlock(ENGINE), sharedBlock(WEB));
  });
  it('exports the same names', () => {
    assert.deepStrictEqual(Object.keys(engine).sort(), Object.keys(web).sort());
  });
});

// Runtime files only: no tests, docs or data, nor the config itself.
const RUNTIME_ROOTS = ['src', 'bin', 'lib', 'scripts', 'website/app', 'website/e2e'];
// website/app/components, stack and legal hold display links (href literals) that the
// copy sweep (R2) owns; they read no env and set no default, so they are out of R1's guard.
const SKIP = /(^|\/)(node_modules|\.next|tests?)\/|^website\/app\/(components|stack|legal)\/|git-host-config\.js$|\.(md|json|ya?ml|sh)$/;

function runtimeFiles() {
  const out = execFileSync('git', ['ls-files', ...RUNTIME_ROOTS], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\n').filter((f) => /\.(js|cjs|mjs|ts|tsx)$/.test(f) && !SKIP.test(f));
}

// A default origin literal, or a bare read of a git-host env name. Comment
// lines and lines carrying a `retired-ok:` marker are not code that runs.
const DEFAULT_LITERAL = /['"`]https:\/\/gluecron\.com['"`]/;
const BARE_ENV_READ = /process\.env\.GLUECRON_|\benv\.GLUECRON_|env\[['"]GLUECRON_/;

function violations(text, file) {
  const bad = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || /retired-ok:/.test(line)) return;
    if (DEFAULT_LITERAL.test(line)) bad.push(`${file}:${i + 1} default https://gluecron.com literal`);
    if (BARE_ENV_READ.test(line)) bad.push(`${file}:${i + 1} bare GLUECRON_ env read`);
  });
  return bad;
}

describe('runtime code reads the git host through the one config', () => {
  it('no file holds a gluecron.com default or a bare GLUECRON_ read', () => {
    const files = runtimeFiles();
    assert.ok(files.length > 100, 'the guard must actually see the runtime');
    const bad = files.flatMap((f) => violations(fs.readFileSync(path.join(ROOT, f), 'utf8'), f));
    assert.deepStrictEqual(bad, []);
  });

  it('control pair: fires on the forbidden shapes, quiet on the alias reader and a retired-ok line', () => {
    const fires = violations([
      "const BASE = 'https://gluecron.com';",
      'const t = process.env.GLUECRON_API_TOKEN;',
      'const s = env.GLUECRON_EMITTER_SECRET;',
    ].join('\n'), 'x.js');
    assert.strictEqual(fires.length, 3);
    const quiet = violations([
      "const t = merjaxEnv('API_TOKEN', env);",
      'const BASE = DEFAULT_GIT_HOST_URL;',
      "const OLD = 'https://gluecron.com'; // retired-ok: the old origin, on purpose",
      "// const t = process.env.GLUECRON_API_TOKEN (comment)",
    ].join('\n'), 'x.js');
    assert.deepStrictEqual(quiet, []);
  });
});
