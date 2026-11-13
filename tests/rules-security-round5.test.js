'use strict';
// Fifth review: the matcher is exact on the language it supports (ASCII patterns),
// refuses the rest; `basename` and `path.join` earn their credit from where they
// are bound and where the value sits; the invariants are pinned statically.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { compileRegex } = require('../src/core/safe-regex-match');
const { TRAVERSAL_PROBES, KEY_PROBES, KEY_PROBES_DEEP, ABSOLUTE_PROBES } = require('../src/core/guard-proofs');
const { everyDisjunctSufficient } = require('../src/core/guard-polarity');
const { expandChecks } = require('../src/core/guard-coverage');
const SecurityModule = require('../src/modules/security');

function fired(method, files) {
  const root = makeTempDir('gt-round5-');
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new SecurityModule()[method](root, { addCheck(n, p, m) { checks.push({ n, p, ...m }); } });
    return checks.filter((c) => !c.p);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('the matcher supports ASCII patterns only, and `iu` is refused', () => {
  it('FIRES: the reviewer\'s iu fixture (\\w*ſ\\w* under iu accepts "constructor" in the real engine)', () => {
    const body = "app.post('/set', (req, res) => {\n  const target = {};\n  if (!/^\\w*ſ\\w*$/iu.test(req.body.a)) { return; }\n  if (!/^\\w*ſ\\w*$/iu.test(req.body.b)) { return; }\n  target[req.body.a][req.body.b] = req.body.value;\n});\n";
    assert.strictEqual(fired('_checkPrototypePollution', { 'a.js': body }).length, 1);
    // ... and the real engine does accept the poison words, which is why a guard here is a lie:
    assert.ok(/^\w*ſ\w*$/iu.test('constructor'));
  });
  it('any code point >= 0x80 in a pattern, as a character or an escape, is refused regardless of flags', () => {
    for (const bad of ['^é$', '^[é]$', '^\\xe9$', '^\\u00e9$', '^\\u{e9}$', '^[\\u017f]$', '^\u{1F600}$', '^[a-ÿ]$']) {
      for (const flags of ['', 'i', 'u', 's']) assert.strictEqual(compileRegex(bad, flags), null, `${bad} /${flags}`);
    }
    assert.ok(compileRegex('^\\x7f$'), 'ASCII escapes stay');
  });
  it('i and u together are refused even for an ASCII pattern; i alone and u alone stay', () => {
    assert.strictEqual(compileRegex('^a$', 'iu'), null);
    assert.strictEqual(compileRegex('^[a-z]+$', 'ui'), null);
    assert.ok(compileRegex('^a$', 'i') && compileRegex('^a$', 'u'));
  });
  it('EVIDENCE for the decision: iu and i agree on ASCII input but not beyond it', () => {
    // On ASCII strings the two flag sets agree for every pattern below ...
    for (const src of ['^s$', '^k+$', '^[a-z]+$', '^\\w+$', '^[^s]$', '^\\W$', '^.$']) {
      for (const s of ['s', 'S', 'k', 'K', 'ab', '_', '-', ' ', '']) {
        assert.strictEqual(new RegExp(src, 'iu').test(s), new RegExp(src, 'i').test(s), `${src} on ${JSON.stringify(s)}`);
      }
    }
    // ... and disagree the moment the input leaves ASCII (long s, Kelvin sign): a matcher that does
    // not model that fold would be wrong, so the flag pair is refused rather than modelled.
    assert.notStrictEqual(/^s$/iu.test('ſ'), /^s$/i.test('ſ'));
    assert.notStrictEqual(/^k$/iu.test('K'), /^k$/i.test('K'));
  });
  it('every probe set the module uses is ASCII-only: that is what makes the ASCII model sound', () => {
    for (const probes of [TRAVERSAL_PROBES, KEY_PROBES, KEY_PROBES_DEEP, ABSOLUTE_PROBES]) {
      for (const p of probes) assert.ok([...p].every((ch) => ch.codePointAt(0) < 0x80), JSON.stringify(p));
    }
  });
  it('\\d \\w \\s \\D \\W \\S and . agree with the real engine on EVERY BMP code unit (so \\s has NBSP and the rest)', () => {
    const classes = ['\\d', '\\w', '\\s', '\\D', '\\W', '\\S', '.', '[^\\s]', '[\\s\\d]'];
    for (const cls of classes) {
      const ours = compileRegex(`^${cls}$`);
      const real = new RegExp(`^${cls}$`);
      for (let code = 0; code <= 0xffff; code++) {
        const ch = String.fromCharCode(code);
        if (ours.test(ch) !== real.test(ch)) assert.fail(`${cls} on U+${code.toString(16)}`);
      }
    }
  });
});

describe('quantifier and nesting edges', () => {
  it('stacked quantifiers are Unsupported (a JS SyntaxError); lazy ones are accepted', () => {
    for (const bad of ['^a**$', '^a+*$', '^a{2}{3}$', '^a?*$', '^a*+$']) assert.strictEqual(compileRegex(bad), null, bad);
    for (const ok of ['^a*?$', '^a+?$', '^a??$', '^a{2}?$', '^a{2,3}?$']) {
      assert.ok(compileRegex(ok), ok);
      for (const s of ['', 'a', 'aa', 'aaa']) assert.strictEqual(compileRegex(ok).test(s), new RegExp(ok).test(s), `${ok} on ${s}`);
    }
  });
  it('nesting depth 8 is accepted, 9 is Unsupported', () => {
    const nest = (n) => `^${'('.repeat(n)}a${')'.repeat(n)}$`;
    assert.ok(compileRegex(nest(8)));
    assert.strictEqual(compileRegex(nest(9)), null);
    assert.strictEqual(compileRegex(nest(8)).test('a'), true);
  });
});

describe('"||" needs every disjunct sufficient (unit and module)', () => {
  const ctx = { probes: TRAVERSAL_PROBES, refs: ['p'], denyNames: [], lines: [], masked: [] };
  const ret = (text) => ({ m: text, r: text });
  it('unit with raw text: includes("..") alone or startsWith alone is insufficient', () => {
    const r = (m, rawText) => ({ m, r: rawText });
    const partial = r('!p.includes("  ") || p.startsWith(root)', '!p.includes("..") || p.startsWith(root)');
    assert.strictEqual(everyDisjunctSufficient(partial, ctx), false);
    const complete = r('(!p.includes("  ") && p.startsWith(root)) || (!p.includes("  ") && p.startsWith(tmp))', '(!p.includes("..") && p.startsWith(root)) || (!p.includes("..") && p.startsWith(tmp))');
    assert.strictEqual(everyDisjunctSufficient(complete, ctx), true);
    assert.strictEqual(everyDisjunctSufficient(r('p.startsWith(root)', 'p.startsWith(root)'), ctx), true, 'no disjunction: nothing to check here');
  });
  it('module pair', () => {
    const h = (def) => `${def}\napp.get('/f', (req, res) => {\n  if (!ok(req.query.name)) return;\n  fs.readFile('/data/' + req.query.name, cb);\n});\n`;
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h('function ok(p) { return !p.includes("..") || p.startsWith("/data/"); }') }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h('function ok(p) { return !p.includes("..") && p.startsWith("/data/"); }') }).length, 0);
  });
});

describe('hole 1: basename counts only when it is Node\'s path.basename in that file', () => {
  const h = (extra, helper) => `${extra}\n${helper}\napp.get('/f', (req, res) => {\n  fs.readFile('/data/' + clean(req.query.name), cb);\n});\n`;
  const helper = (call) => `function clean(p) { return ${call}(p); }`;
  it('FIRES: an identity function named basename, a local path object, a shadowing parameter', () => {
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h('const basename = (s) => s;', helper('basename')) }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h('const path = { basename: (s) => s };', helper('path.basename')) }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h("const path = require('path');\nconst wrap = (path) => path.basename;", "function clean(p) { const path = { basename: (s) => s }; return path.basename(p); }") }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h("const { basename } = require('path');\nconst basename2 = 1;\nfunction f(basename) { return basename; }", helper('basename')) }).length, 1, 'redeclared');
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h("const path = require('./my-path');", helper('path.basename')) }).length, 1, 'not Node\'s path');
  });
  it('QUIET: the forms bound to Node\'s path module', () => {
    const quiet = (extra, call) => assert.strictEqual(fired('_checkPathTraversal', { 'a.js': h(extra, helper(call)) }).length, 0, extra);
    quiet("const path = require('node:path');", 'path.basename');
    quiet("const path = require('path');", 'path.basename');
    quiet("import path from 'path';", 'path.basename');
    quiet("import { basename } from 'node:path';", 'basename');
    quiet("const { basename } = require('path');", 'basename');
    quiet("const path = require('path');", 'path.posix.basename');
    quiet("const path = require('path');", 'path.win32.basename');
    quiet("import { basename as bn } from 'path';", 'bn');
  });
  it('inline path.basename(v) at the sink follows the same rule', () => {
    const inline = (extra) => `${extra}\napp.get('/f', (req, res) => {\n  fs.readFile(path.join('/d', path.basename(req.query.name)), cb);\n});\n`;
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': inline("const path = require('path');") }).length, 0);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': inline("const path = { basename: (s) => s, join: (a, b) => a + b };") }).length, 1);
  });
});

describe('hole 2: path.join prefixes the value only when constants come first and nothing request-derived precedes it', () => {
  const guarded = (sink) => `app.get('/f', (req, res) => {\n  if (!/^[\\w\\/-]+$/.test(req.query.name)) { return res.sendStatus(400); }\n${sink}\n});\n`;
  const root = "const root = '/data';\nconst path = require('path');\n";
  const run = (sink) => fired('_checkPathTraversal', { 'a.js': root + guarded(sink) }).length;
  it('FIRES: the value first, a request directory first, the value before the root', () => {
    assert.strictEqual(run("  fs.readFile(path.join(req.query.name, 'x.txt'), cb);"), 1);
    assert.strictEqual(run('  fs.readFile(path.join(req.query.dir, req.query.name), cb);'), 1);
    assert.strictEqual(run('  fs.readFile(path.join(req.query.name, root), cb);'), 1);
  });
  it('QUIET: a constant first', () => {
    assert.strictEqual(run('  fs.readFile(path.join(root, req.query.name), cb);'), 0);
    assert.strictEqual(run("  fs.readFile(path.join(__dirname, 'public', req.query.name), cb);"), 0);
    assert.strictEqual(run('  fs.readFile(path.join(root, path.normalize(req.query.name)), cb);'), 0);
  });
  it('+ and template literals follow the same rule', () => {
    assert.strictEqual(run("  fs.readFile(root + req.query.name, cb);"), 0);
    assert.strictEqual(run("  fs.readFile(req.query.dir + root + req.query.name, cb);"), 1, 'a request value anywhere before it');
    assert.strictEqual(run("  fs.readFile(req.query.name + '/x.txt', cb);"), 1);
    assert.strictEqual(run('  fs.readFile(`${root}/${req.query.name}`, cb);'), 0);
    assert.strictEqual(run('  fs.readFile(`${req.query.name}/x.txt`, cb);'), 1);
    assert.strictEqual(run('  fs.readFile(`${req.query.dir}/${req.query.name}`, cb);'), 1);
  });
});

describe('expandChecks interpolates scanned text through a function replacement', () => {
  it('a $& / $1 in the check text is copied literally', () => {
    const checks = [{ name: 'ok', rhs: "a.startsWith('$&$1')", raw: "a.startsWith('$&$1')" }];
    const out = expandChecks({ m: '!ok', r: '!ok' }, checks);
    assert.strictEqual(out.m, "!(a.startsWith('$&$1'))");
    assert.strictEqual(out.r, "!(a.startsWith('$&$1'))");
  });
});

describe('static invariant: no file passes scanned text as a PATTERN to the regex engine', () => {
  const SRC = path.join(__dirname, '..', 'src');
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.[cm]?js$/.test(e.name)) files.push(p);
    }
  }(SRC));
  // Names that carry scanned text or a repository's regex literal, used directly as the pattern.
  const CARRIER = '(?:line|content|raw|code|text|src|source|flags|pattern|literal|lines\\[[^\\]]*\\]|masked\\[[^\\]]*\\]|m\\[[0-9]\\])';
  const VIOLATION = new RegExp(`new RegExp\\(\\s*${CARRIER}\\s*[,)]|RegExp\\([^)]*\\$\\{\\s*${CARRIER}\\s*\\}|(?<![\\w$])RegExp\\(\\s*${CARRIER}\\s*[,)]|\\.(?:match|search|matchAll)\\(\\s*${CARRIER}\\s*\\)`);
  // Reviewed: each builds from ESCAPED or identifier-shaped text, outside the guard code paths.
  const REVIEWED = {
    'core/wall-clock-ceiling.js': 'patterns built from the module\'s own constants',
    'core/workspaces.js': 'workspace glob segments are regex-escaped, `*` mapped to [^/]*',
    'core/robots-txt.js': 'robots patterns are regex-escaped before `*` becomes .*',
    'core/universal-checker.js': 'p.pattern is the checker\'s own rule table; `flags` is the rule\'s flag string',
    'modules/bash-safety.js': 'm[1] is an identifier-shaped capture of CAPTURE_SWALLOW_RE',
  };
  const hits = files.map((f) => [path.relative(SRC, f).replace(/\\/g, '/'), fs.readFileSync(f, 'utf8')])
    .filter(([, text]) => VIOLATION.test(text.replace(/\/\/[^\n]*/g, '')))
    .map(([rel]) => rel);
  it('no unreviewed file matches, and the guard code paths match nowhere', () => {
    assert.deepStrictEqual(hits.filter((rel) => !(rel in REVIEWED)), []);
    for (const strict of ['core/guard-proofs.js', 'core/guard-polarity.js', 'core/guard-coverage.js', 'core/guard-text.js', 'core/import-resolve.js',
      'core/request-sink-rules.js', 'core/sink-prefix.js', 'core/safe-regex-match.js', 'core/safe-regex-parse.js']) {
      assert.ok(!hits.includes(strict), strict);
    }
  });
  it('the reviewed list does not rot: every entry still matches', () => {
    for (const rel of Object.keys(REVIEWED)) assert.ok(hits.includes(rel), `${rel} no longer matches: remove it from REVIEWED`);
  });
  it('POSITIVE CONTROL: the detector sees the shapes it forbids', () => {
    for (const bad of ['new RegExp(source)', 'new RegExp(m[1], "g")', 'new RegExp(`^${literal}$`)', 'line.match(pattern)', 'x.match(raw)']) {
      assert.ok(VIOLATION.test(bad), bad);
    }
    for (const fine of ['new RegExp(esc(name))', 'new RegExp(`^${esc(source)}$`)', 'text.match(/a/)']) assert.ok(!VIOLATION.test(fine), fine);
  });
});
