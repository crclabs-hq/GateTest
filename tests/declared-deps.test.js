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
const acorn = require('acorn');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const DECLARED = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
// Loaded inside try/catch and reported as "not checked" when absent: optional by design.
// The list has one home, package.json peerDependenciesMeta (Doctrine 4).
const OPTIONAL = new Set(Object.entries(pkg.peerDependenciesMeta || {}).filter(([, v]) => v && v.optional).map(([k]) => k));
const RUNTIME = new Set(Object.keys(pkg.dependencies || {}));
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

// The published package (package.json "files") installs only "dependencies".
// A shipped file may load a package that is a dependency, or an optional peer
// from inside a try block so its absence is reported, never thrown. Parsed
// with acorn: a regex cannot tell a require from one quoted in a rule's text.
function parseShipped(src) {
  const opts = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true };
  try { return acorn.parse(src, { ...opts, sourceType: 'module' }); } catch { return acorn.parse(src, { ...opts, sourceType: 'script' }); }
}

function loadedSpec(n) {
  if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require') {
    const a0 = n.arguments[0];
    return a0 && a0.type === 'Literal' && typeof a0.value === 'string' ? a0.value : null;
  }
  const hasSource = ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(n.type);
  return hasSource && n.source && n.source.type === 'Literal' && typeof n.source.value === 'string' ? n.source.value : null;
}

// Every bare package a source text loads, with whether the load sits in a try block.
function loadsIn(src) {
  const out = [];
  (function walk(n, guarded) {
    if (!n || typeof n.type !== 'string') return;
    const spec = loadedSpec(n);
    const name = spec && bareName(spec);
    if (name) out.push({ name, guarded });
    for (const k of Object.keys(n)) {
      const v = n[k];
      const g = guarded || (n.type === 'TryStatement' && k === 'block');
      if (Array.isArray(v)) v.forEach((c) => walk(c, g));
      else if (v && typeof v === 'object') walk(v, g);
    }
  })(parseShipped(src), false);
  return out;
}

function shippedProblems(src) {
  const bad = [];
  for (const { name, guarded } of loadsIn(src)) {
    if (RUNTIME.has(name)) continue;
    if (!OPTIONAL.has(name)) bad.push(`${name}: not in dependencies or optional peers`);
    else if (!guarded) bad.push(`${name}: optional peer loaded outside a try block`);
  }
  return bad;
}

function shippedFiles() {
  const out = [];
  for (const entry of pkg.files) {
    const p = path.join(ROOT, entry);
    if (entry.endsWith('/')) { if (fs.existsSync(p)) listJs(p, out); } else if (/\.(c|m)?js$/.test(entry)) out.push(p);
  }
  return out;
}

describe('declared-deps: the published package', () => {
  it('control: an undeclared package and an unguarded optional peer are flagged', () => {
    assert.deepEqual(shippedProblems("const m = require('not-a-declared-pkg-xyz');"), ['not-a-declared-pkg-xyz: not in dependencies or optional peers']);
    assert.deepEqual(shippedProblems("const pw = require('playwright');"), ['playwright: optional peer loaded outside a try block']);
    assert.deepEqual(shippedProblems("import yaml from 'js-yaml';"), ['js-yaml: not in dependencies or optional peers']);
  });
  it('control: a dependency, a guarded optional peer and quoted text pass', () => {
    const quiet = "const a = require('acorn');\nlet ts; try { ts = require('typescript'); } catch { ts = null; }\nconst msg = \"use require('left-pad') instead\";\n// require('left-pad')\n";
    assert.deepEqual(shippedProblems(quiet), []);
  });
  it('playwright and typescript are optional peers, never installed for the customer', () => {
    assert.deepEqual([...OPTIONAL].sort(), ['playwright', 'typescript']);
    for (const n of OPTIONAL) {
      // A floor, never a wildcard (our own dependencies:wildcard rule) and never an upper bound a customer's newer install would trip.
      assert.match(pkg.peerDependencies[n], /^>=\d+\.\d+\.\d+$/);
      assert.ok(!RUNTIME.has(n) && !(pkg.optionalDependencies || {})[n]);
    }
  });
  it('every shipped file (and every engine source file bundled into dist/) loads only dependencies or guarded optional peers', () => {
    const files = shippedFiles();
    assert.ok(files.length >= 30, `expected compiled shipped tree, saw ${files.length} files`);
    const sourceFiles = [];
    for (const dir of ['bin', 'src', 'lib']) listJs(path.join(ROOT, dir), sourceFiles);
    assert.ok(sourceFiles.length > 300, `expected engine source tree, saw ${sourceFiles.length} files`);
    const found = [];
    for (const f of new Set([...files, ...sourceFiles])) {
      for (const b of shippedProblems(fs.readFileSync(f, 'utf8'))) found.push(`${path.relative(ROOT, f)}: ${b}`);
    }
    assert.deepEqual(found, []);
  });
});
