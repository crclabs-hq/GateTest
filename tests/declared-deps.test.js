'use strict';
// Guard: a file under tests/ or scripts/ that requires a bare package must
// find it in the root package.json. A transitive-only package (js-yaml came in
// through @eslint/eslintrc) breaks CI the day its parent drops it.
// Control pair: a fixture requiring an undeclared name is flagged, a declared
// name and a builtin are not.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const DECLARED = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
// Loaded inside try/catch and reported as "not checked" when absent: optional by design.
const OPTIONAL = new Set(['playwright']);
const STMT = /^\s*(?:(?:const|let|var)\s[^=\n]*=\s*)?require\(\s*['"]([^'"]+)['"]\s*\)/;

function bareName(spec) {
  if (/^[./#~$]/.test(spec) || spec.startsWith('node:')) return null;
  const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  return builtinModules.includes(name) || !/^(@[\w.-]+\/)?[\w.-]+$/.test(name) ? null : name;
}

function undeclaredIn(file, declared) {
  const bad = [];
  // Template literals hold fixture source text, not real requires: blank them, keep line breaks.
  // One pass over comments, quoted strings and templates so a backtick inside a quoted string is not a template start.
  const src = fs.readFileSync(file, 'utf8').replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g,
    (t) => (t[0] === '`' ? t.replace(/[^\n]/g, ' ') : t),
  );
  for (const line of src.split(/\r?\n/)) {
    const m = STMT.exec(line);
    const name = m && bareName(m[1]);
    if (name && !declared.has(name) && !OPTIONAL.has(name)) bad.push(name);
  }
  return bad;
}

function listJs(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'fixtures') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listJs(p, out);
    else if (/\.(c|m)?js$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('declared-deps: control pair', () => {
  it('fixture requiring an undeclared package is flagged', () => {
    const f = path.join(makeTempDir('declared-deps-'), 'a.js');
    fs.writeFileSync(f, "const x = require('not-a-declared-pkg-xyz');\n");
    assert.deepEqual(undeclaredIn(f, DECLARED), ['not-a-declared-pkg-xyz']);
  });
  it('declared package, builtin and local path pass', () => {
    const f = path.join(makeTempDir('declared-deps-'), 'b.js');
    fs.writeFileSync(f, "const y = require('js-yaml');\nconst fs = require('node:fs');\nconst p = require('path');\nconst l = require('./x');\n");
    assert.deepEqual(undeclaredIn(f, DECLARED), []);
  });
});

describe('declared-deps: tests/ and scripts/', () => {
  it('js-yaml is declared', () => {
    assert.ok(DECLARED.has('js-yaml'));
  });
  it('every bare require is declared in package.json', () => {
    const found = [];
    for (const d of ['tests', 'scripts']) {
      for (const f of listJs(path.join(ROOT, d))) {
        for (const n of undeclaredIn(f, DECLARED)) found.push(`${path.relative(ROOT, f)}: ${n}`);
      }
    }
    assert.deepEqual(found, []);
  });
});
