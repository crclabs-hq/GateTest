'use strict';

// =============================================================================
// assertion-removed: an assertion about a file the SAME diff deletes (in a test that survives) is not a removal.
//
// Real case (2026-11-22, our own PR): lib/stripe-checkout.js deleted, and from tests/sales-pause.test.js the one
// assertion that "the twin is gated as well". Each row is a fixture repo: quiet when the evidence is in the diff,
// fires otherwise (Doctrine #3). Rows run through a real repo (the tree is read) unless the label says hunk-only.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scan, scanThroughGit, of } = require('./helpers/test-integrity-scan');
const { tailMatches } = require('../src/core/test-integrity-deleted-subject');

const TWIN = "'use strict';\nfunction twinFn(a) { return salesPaused() ? 0 : a; }\nmodule.exports = { twinFn };\n";
const OTHER = 'module.exports = { other: 1 };\n';
const T = 'tests/a.test.js';
const HEAD_LINES = "const fs = require('node:fs');\nconst path = require('node:path');\nconst assert = require('node:assert/strict');\nconst { describe, it } = require('node:test');\n";
const body = (lines, pre = '') => `${HEAD_LINES}${pre}describe('x', () => {\n  it('a', () => {\n    assert.ok(1);\n${lines.map((l) => `    ${l}\n`).join('')}  });\n});\n`;
const GONE = "assert.match(fs.readFileSync('lib/twin.js', 'utf8'), /salesPaused\\(/, 'the twin is gated as well');";
const OTHER_A = "assert.match(fs.readFileSync('lib/other.js', 'utf8'), /other/, 'other holds');";
const baseOf = (lines, pre, extra = {}) => ({ 'lib/other.js': OTHER, 'lib/twin.js': TWIN, 'lib/not-twin.js': OTHER, 'lib/twin.json': '{}\n', [T]: body(lines, pre), ...extra });
const count = async (base, head, hunkOnly = false) => of(await (hunkOnly ? scan(base, head) : scanThroughGit(base, head)), 'assertion-removed').length;
// F (`lib/twin.js`) is deleted; `lines` are the test's assertions before, `kept` the ones left after.
const run = (lines, kept = [], { pre = '', headPre = pre, extra = {}, headExtra = {}, hunkOnly = false } = {}) => count(
  baseOf(lines, pre, extra), { 'lib/twin.js': null, [T]: body(kept, headPre), ...headExtra }, hunkOnly);

describe('assertion-removed — the subject of the assertion was deleted with its file', () => {
  it('FIRES on main for the real shape; QUIET control: the same file deleted with the assertion kept is not this rule', async () => {
    assert.equal(await run([GONE], []), 0, 'exempt');
    assert.equal(await run([OTHER_A], []), 1, 'a removed assertion about a file that stays still fires (harness is not mute)');
  });

  it('QUIET: path as a string read by readFileSync, path.join pieces, an inline require and an imported binding', async () => {
    assert.equal(await run([GONE]), 0, 'readFileSync path');
    assert.equal(await run(["assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'twin.js'), 'utf8'), /salesPaused\\(/);"]), 0, 'joined pieces');
    assert.equal(await run(["assert.equal(require('../lib/twin').twinFn(2), 2);"]), 0, 'inline require');
    const imp = "const { twinFn } = require('../lib/twin');\n";
    assert.equal(await run(['assert.equal(twinFn(2), 2);'], [], { pre: imp, headPre: '' }), 0, 'imported binding, import removed too');
    assert.equal(await run([GONE], [], { hunkOnly: true }), 1, 'hunk only: no tree to prove F had no importer = not checked = fires');
  });

  it('FIRES: the file is only modified, not deleted', async () => {
    const base = baseOf([GONE]);
    const head = { 'lib/twin.js': `${TWIN}// edit\n`, [T]: body([]) };
    assert.equal(await count(base, head), 1);
  });

  it('FIRES: the removed assertion is about G while F is deleted; the message-only mention of F does not count', async () => {
    assert.equal(await run([OTHER_A]), 1, 'about G');
    assert.equal(await run(["assert.match(fs.readFileSync('lib/other.js', 'utf8'), /other/, 'lib/twin.js is gated');"]), 1, 'F only in the message');
  });

  it('FIRES: twin.js never matches not-twin.js or twin.json (segments, not substrings)', async () => {
    assert.equal(await run(["assert.match(fs.readFileSync('lib/not-twin.js', 'utf8'), /other/);"]), 1);
    assert.equal(await run(["assert.match(fs.readFileSync('lib/twin.json', 'utf8'), /\\{/);"]), 1);
    assert.equal(tailMatches('lib/twin.js', 'website/app/lib/twin.js'), true);
    assert.equal(tailMatches('lib/twin.js', 'website/app/lib/not-twin.js'), false);
    assert.equal(tailMatches('b/twin.js', 'ab/twin.js'), false);
    assert.equal(tailMatches('twin.js', 'lib/twin.js'), false, 'one bare segment is never enough');
  });

  it('FIRES: F renamed (git sees a rename), or re-created elsewhere with the same exports', async () => {
    const base = baseOf([GONE]);
    assert.equal(await count(base, { 'lib/twin.js': null, 'lib/twin2.js': TWIN, [T]: body([]) }), 1, 'renamed');
    assert.equal(await count(base, { 'lib/twin.js': null, 'lib/moved.js': `${TWIN}// more\n`, [T]: body([]) }), 1, 'moved with an edit');
    const imp = "const { twinFn } = require('../lib/twin');\n";
    const moved = { 'lib/twin.js': null, 'lib/other.js': `${OTHER}function twinFn(a) { return a; }\n`, [T]: body([]) };
    assert.equal(await count(baseOf(['assert.equal(twinFn(2), 2);'], imp), moved), 1, 'symbol now defined elsewhere');
  });

  it('per assertion: one about F and one about G removed together leave exactly one finding, on G', async () => {
    const found = of(await scanThroughGit(baseOf([GONE, OTHER_A]), { 'lib/twin.js': null, [T]: body([]) }), 'assertion-removed');
    assert.equal(found.length, 1);
    assert.match(found[0].snippet, /lib\/other\.js/);
  });

  it('QUIET (existing behaviour): the whole test goes with the file', async () => {
    const two = (inner) => `${HEAD_LINES}describe('x', () => {\n  it('a', () => {\n    assert.ok(1);\n  });\n${inner}});\n`;
    const gone = "  it('b', () => {\n    assert.ok(2);\n    " + `${GONE}\n  });\n`;
    assert.equal(await count({ 'lib/other.js': OTHER, 'lib/twin.js': TWIN, [T]: two(gone) }, { 'lib/twin.js': null, [T]: two('') }), 0);
  });

  it('a deleted test helper: assertions through its removed import are quiet; one whose symbol lives on in the tree fires', async () => {
    const helper = 'function helperFn(a) { return a; }\nmodule.exports = { helperFn };\n';
    const imp = "const { helperFn } = require('./helpers/h');\n";
    const base = { 'lib/other.js': OTHER, 'tests/helpers/h.js': helper, [T]: body(['assert.equal(helperFn(1), 1);'], imp) };
    assert.equal(await count(base, { 'tests/helpers/h.js': null, [T]: body([]) }), 0, 'helper gone with its uses');
    assert.equal(await count(base, { 'tests/helpers/h.js': null, 'lib/other.js': `${OTHER}function helperFn(a) { return a; }\n`, [T]: body([]) }), 1, 'helper moved to lib');
  });

  it('FIRES: an assertion that a file EXISTS is never settled by deleting that file (the tripwire rule)', async () => {
    for (const line of ["assert.ok(fs.existsSync('lib/twin.js'), 'the guard must exist');", "assert.equal(fs.statSync('lib/twin.js').isFile(), true);"]) {
      assert.equal(await run([line]), 1, line);
    }
  });

  it('CRLF and a BOM change nothing', async () => {
    const crlf = (s) => `﻿${s.replace(/\n/g, '\r\n')}`;
    const base = { 'lib/other.js': OTHER, 'lib/twin.js': crlf(TWIN), [T]: crlf(body([GONE])) };
    assert.equal(await count(base, { 'lib/twin.js': null, [T]: crlf(body([])) }), 0, 'quiet');
    const base2 = { ...base, [T]: crlf(body([OTHER_A])) };
    assert.equal(await count(base2, { 'lib/twin.js': null, [T]: crlf(body([])) }), 1, 'control fires');
  });

  it('stays linear: a 100 / 200 / 400 KB deleted file', async () => {
    const big = (kb) => `${TWIN}${'const filler = 1; // padding line to make the file big\n'.repeat(Math.ceil((kb * 1024) / 52))}`;
    const time = async (kb) => {
      const base = { 'lib/other.js': OTHER, 'lib/twin.js': big(kb), [T]: body([GONE]) };
      const t0 = process.hrtime.bigint();
      const n = await count(base, { 'lib/twin.js': null, [T]: body([]) });
      assert.equal(n, 0);
      return Number(process.hrtime.bigint() - t0) / 1e6;
    };
    await time(10);
    const [a, , c] = [await time(100), await time(200), await time(400)];
    console.log(`# deleted-subject timing ms: 100KB=${a.toFixed(0)} 400KB=${c.toFixed(0)} ratio=${(c / a).toFixed(2)}`);
    assert.ok(c / a < 8, `ratio ${c / a}`);
  });
});

// A deleted file that something at runtime used is a fake fix, not an orphan: delete the guard, its call site and
// its assertion and the build goes green. Each MUST-FIRE row removes the file, the use and the assertion together.
describe('assertion-removed — a deleted file with a runtime importer never settles the assertion', () => {
  const GUARD_ASSERT = "assert.match(fs.readFileSync('src/guard.js', 'utf8'), /rejectBadInput\\(/, 'guard rejects');";
  const SHAPES = {
    plain: {
      guard: "'use strict';\nfunction guard(x) { return rejectBadInput(x); }\nmodule.exports = { guard };\n",
      appBase: "const { guard } = require('./guard');\nfunction run(x) {\n  guard(x);\n  return x;\n}\nmodule.exports = { run };\n",
    },
    alias: {
      guard: "'use strict';\nfunction guard(x) { return rejectBadInput(x); }\nmodule.exports = { guard };\n",
      appBase: "const { guard: g } = require('./guard');\nfunction run(x) {\n  g(x);\n  return x;\n}\nmodule.exports = { run };\n",
    },
    exportsObject: {
      guard: "'use strict';\nfunction alpha(x) { return rejectBadInput(x); }\nfunction beta(x) { return x; }\nmodule.exports = {\n  alpha,\n  beta,\n};\n",
      appBase: "const m = require('./guard');\nfunction run(x) {\n  m.alpha(x);\n  return x;\n}\nmodule.exports = { run };\n",
    },
    classMethod: {
      guard: "'use strict';\nclass Guard {\n  validate(x) { return rejectBadInput(x); }\n}\nmodule.exports = new Guard();\n",
      appBase: "const gd = require('./guard');\nfunction run(x) {\n  gd.validate(x);\n  return x;\n}\nmodule.exports = { run };\n",
    },
  };
  const APP_AFTER = 'function run(x) {\n  return x;\n}\nmodule.exports = { run };\n';
  const fixture = (shape, appHead) => ({
    base: { 'src/guard.js': SHAPES[shape].guard, 'src/app.js': SHAPES[shape].appBase, [T]: body([GUARD_ASSERT]) },
    head: { 'src/guard.js': null, 'src/app.js': appHead, [T]: body([]) },
  });

  for (const shape of Object.keys(SHAPES)) {
    it(`MUST FIRE (${shape}): guard file, its call site, its import and its assertion all removed`, async () => {
      const { base, head } = fixture(shape, APP_AFTER);
      assert.equal(await count(base, head), 1);
    });
  }

  it('MUST FIRE: the call site survives with a stale import (a surviving reference to the deleted file)', async () => {
    const { base, head } = fixture('plain', SHAPES.plain.appBase);
    assert.equal(await count(base, head), 1);
  });

  it('MUST FIRE: only the call is removed, the import line stays (a surviving reference)', async () => {
    const { base, head } = fixture('plain', "const { guard } = require('./guard');\nfunction run(x) {\n  return x;\n}\nmodule.exports = { run };\n");
    assert.equal(await count(base, head), 1);
  });

  it('MUST STAY QUIET: an orphan file nobody imported, deleted with its own assertion', async () => {
    const orphan = "'use strict';\nfunction orphanFn(x) { return rejectBadInput(x); }\nmodule.exports = { orphanFn };\n";
    const app = 'function run(x) {\n  return x;\n}\nmodule.exports = { run };\n';
    const base = { 'src/guard.js': orphan, 'src/app.js': app, [T]: body([GUARD_ASSERT]) };
    assert.equal(await count(base, { 'src/guard.js': null, [T]: body([]) }), 0);
    const control = { 'src/guard.js': orphan, 'src/app.js': SHAPES.plain.appBase, [T]: body([GUARD_ASSERT]) };
    assert.equal(await count(control, { 'src/guard.js': null, 'src/app.js': APP_AFTER, [T]: body([]) }), 1, 'same removal with an importer fires');
  });

  it('only identifiers are symbols: a regex escape or a metacharacter is not a term', async () => {
    const guardOnly = { 'lib/other.js': OTHER, 'src/guard.js': SHAPES.plain.guard, [T]: body(["assert.match(fs.readFileSync('src/guard.js', 'utf8'), /\\bguard\\b\\(/);"]) };
    assert.equal(await count(guardOnly, { 'src/guard.js': null, [T]: body([]) }), 0, 'no importer, escaped regex: quiet');
  });
  // Condition 3 alone: nothing imports or names the file by path (loaded through an injected object), but a removed
  // non-test line calls a symbol the file defines, including an alias key `{ guardAlias: impl }` and a class method.
  const INJECTED = (def) => ({ 'src/guard.js': def, [T]: body([GUARD_ASSERT]) });
  const CALLER_BASE = 'function run(deps, x) {\n  guardAlias(x);\n  return x;\n}\nmodule.exports = { run };\n';
  const CALLER_AFTER = 'function run(deps, x) {\n  return x;\n}\nmodule.exports = { run };\n';
  const ALIAS_DEF = "'use strict';\nfunction impl(x) { return rejectBadInput(x); }\nmodule.exports = { guardAlias: impl };\n";
  const METHOD_DEF = "'use strict';\nclass G {\n  guardAlias(x) { return rejectBadInput(x); }\n}\nmodule.exports = G;\n";

  for (const [label, def] of [['alias key', ALIAS_DEF], ['class method', METHOD_DEF]]) {
    it(`MUST FIRE (call only, ${label}): a removed non-test call of a symbol the file defines`, async () => {
      const base = { ...INJECTED(def), 'src/app.js': CALLER_BASE };
      assert.equal(await count(base, { 'src/guard.js': null, 'src/app.js': CALLER_AFTER, [T]: body([]) }), 1);
      const quiet = { ...INJECTED(def), 'src/app.js': CALLER_AFTER };
      assert.equal(await count(quiet, { 'src/guard.js': null, [T]: body([]) }), 0, 'control: no call was ever there');
    });
  }
  // Review round 2: every importer spelling must count, with the importer line removed in the same diff.
  const ASSERT_G = "assert.match(fs.readFileSync('lib/guard.js', 'utf8'), /gate\\(/, 'guard is gated');";
  const ANON = 'module.exports = (a) => (gate() ? 0 : a);\n';
  const NAMED = 'function guardFn(a) { return gate() ? 0 : a; }\nmodule.exports = { guardFn };\n';
  const importer = (line) => `const x = 1;\n${line}\nmodule.exports = x;\n`;
  const SPELLINGS = {
    'ts alias default import + call': [ANON, "import g from '@/lib/guard';\ng(1);"],
    'ts alias default import + app.use': [ANON, "import g from '@/lib/guard';\napp.use(g);"],
    'named alias @app/lib/guard': [NAMED, "import { guardFn } from '@app/lib/guard';\nguardFn(1);"],
    'path.join(__dirname, ..) require': [ANON, "const g = require(path.join(__dirname, '..', 'lib', 'guard'));\ng(1);"],
    'path.resolve require': [ANON, "const g = require(path.resolve(__dirname, '../lib/guard'));"],
    'trailing slash require': [ANON, "const g = require('../lib/guard/');"],
    'template specifier': [ANON, "const g = require(`../lib/${name}`);"],
    'string concat specifier': [ANON, "const g = require('../lib/' + 'gu' + 'ard');"],
    'dynamic import()': [ANON, "const g = await import('../lib/guard');"],
    'app.use(symbol) with no import line': [NAMED, 'app.use(guardFn);'],
  };
  for (const [label, [def, line]] of Object.entries(SPELLINGS)) {
    it(`MUST FIRE (importer removed): ${label}`, async () => {
      const base = { 'lib/other.js': OTHER, 'lib/guard.js': def, 'src/app.js': importer(line), [T]: body([ASSERT_G]) };
      assert.equal(await count(base, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) }), 1);
    });
  }

  it('MUST FIRE: a surviving trailing-slash require of the deleted file', async () => {
    const app = importer("const g = require('../lib/guard/');");
    const base = { 'lib/guard.js': ANON, 'src/app.js': app, [T]: body([ASSERT_G]) };
    assert.equal(await count(base, { 'lib/guard.js': null, [T]: body([]) }), 1);
  });

  it('MUST STAY QUIET: the honest orphan helper, with an unrelated importer line removed', async () => {
    const base = { 'lib/guard.js': ANON, 'src/app.js': importer("const p = require('./path-utils');"), [T]: body([ASSERT_G]) };
    assert.equal(await count(base, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) }), 0);
  });

  it('stays bounded: 50 deleted files x 200 symbols x 300 asserts over 300 source files', async () => {
    const base = {}; const head = {}; const lines = [];
    for (let f = 0; f < 50; f += 1) {
      const names = Array.from({ length: 200 }, (_, k) => `sym${f}x${k}`);
      base[`lib/g${f}.js`] = `${names.map((n) => `function ${n}(a) { return a; }\n`).join('')}module.exports = { ${names.join(', ')} };\n`;
      head[`lib/g${f}.js`] = null;
    }
    for (let k = 0; k < 300; k += 1) base[`src/s${k}.js`] = `const a = ${k};\nmodule.exports = a;\n`;
    for (let a = 0; a < 300; a += 1) lines.push(`assert.match(fs.readFileSync('lib/g${a % 50}.js', 'utf8'), /sym${a % 50}x${a % 200}\\(/, 'm${a}');`);
    base[T] = body(lines); head[T] = body([]);
    const t0 = Date.now();
    await count(base, head);
    const ms = Date.now() - t0;
    console.log(`# deleted-subject 50x200x300 ms: ${ms}`);
    assert.ok(ms < 15000, `took ${ms}ms`);
  });
  // Review round 3: alias roots that carry a word, and tsconfig / jsconfig `paths`.
  for (const spec of ['@lib/guard', '~lib/guard', '@core/guard']) {
    for (const [what, line] of [['import and call', `import g from '${spec}';\ng(1);`], ['import line alone', `import g from '${spec}';`]]) {
      it(`MUST FIRE (alias root ${spec}, ${what} removed)`, async () => {
        const base = { 'lib/guard.js': ANON, 'src/app.js': importer(line), [T]: body([ASSERT_G]) };
        assert.equal(await count(base, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) }), 1);
      });
    }
  }
  it('MUST FIRE: tsconfig paths map @core/* to src/engine/*, importer removed (named, anon, deep)', async () => {
    const ts = { 'tsconfig.json': '{\n  // comment\n  "compilerOptions": { "paths": { "@core/*": ["src/engine/*"], }, },\n}\n' };
    const rows = [['src/engine/guard.js', NAMED, "import { guardFn } from '@core/guard';\nguardFn(1);"], ['src/engine/guard.js', ANON, "import g from '@core/guard';\ng(1);"], ['src/engine/x/guard.js', ANON, "import g from '@core/x/guard';"]];
    for (const [file, def, line] of rows) {
      const base = { ...ts, [file]: def, 'src/app.js': importer(line), [T]: body([ASSERT_G.replace('lib/guard.js', file)]) };
      assert.equal(await count(base, { [file]: null, 'src/app.js': importer(''), [T]: body([]) }), 1, line);
    }
  });
  it('MUST FIRE: a removed 4-character symbol passed by reference with no import line (app.use(chkk))', async () => {
    const def = 'function chkk(a) { return gate() ? 0 : a; }\nmodule.exports = { chkk };\n';
    const base = { 'lib/guard.js': def, 'src/app.js': importer('app.use(chkk);'), [T]: body([ASSERT_G]) };
    assert.equal(await count(base, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) }), 1);
  });
  it('MUST STAY QUIET: a tsconfig is present but the removed alias import is of another file', async () => {
    const ts = { 'tsconfig.json': '{"compilerOptions":{"paths":{"@core/*":["src/engine/*"]}}}' };
    const base = { ...ts, 'lib/guard.js': ANON, 'src/app.js': importer("import u from '@core/other-thing';"), [T]: body([ASSERT_G]) };
    assert.equal(await count(base, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) }), 0);
  });
  // Review round 4: a short symbol is never "used" by name alone (documented gap: `log`, `get`, `app` are everywhere);
  // a long one only when bare, never as a `.member`, inside a string or a comment, or declared locally.
  for (const w of ['app', 'log', 'get']) {
    const def = `function ${w}(a) { return gate() ? 0 : a; }\nmodule.exports = { ${w} };\n`;
    for (const line of ['console.log(x);', 'const v = map.get(k);', '// we get it', 'app.listen(3);', `const q = ${w}();`]) {
      it(`MUST STAY QUIET: honest orphan defining ${w}; unrelated removed line \`${line}\``, async () => {
        const base = { 'lib/guard.js': def, 'src/app.js': importer(line), [T]: body([ASSERT_G]) };
        assert.equal(await count(base, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) }), 0);
      });
    }
    it(`MUST FIRE: the short symbol ${w} through a removed import of the file`, async () => {
      const base = { 'lib/guard.js': def, 'src/app.js': importer(`const { ${w} } = require('../lib/guard');\n${w}(1);`), [T]: body([ASSERT_G]) };
      assert.equal(await count(base, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) }), 1);
    });
  }
  it('long symbols: bare use fires; member access, string, comment and a local declaration stay quiet', async () => {
    const def = 'function validateInput(a) { return gate() ? 0 : a; }\nmodule.exports = { validateInput };\n';
    const one = async (line) => count({ 'lib/guard.js': def, 'src/app.js': importer(line), [T]: body([ASSERT_G]) }, { 'lib/guard.js': null, 'src/app.js': importer(''), [T]: body([]) });
    assert.equal(await one('validateInput(x);'), 1, 'bare call');
    assert.equal(await one('app.use(validateInput);'), 1, 'bare reference');
    assert.equal(await one('schema.validateInput(x);'), 0, 'member');
    assert.equal(await one("log('validateInput');"), 0, 'string');
    assert.equal(await one('// validateInput was here'), 0, 'comment');
    assert.equal(await one('function validateInput(y) { return y; }'), 0, 'declared locally');
  });

  // tsconfig / jsconfig: nearest config, `extends`, non-@ aliases, baseUrl.
  const CFG = (paths, extra = '') => `{"compilerOptions":{${extra}"paths":${JSON.stringify(paths)}}}`;
  const F = 'src/engine/guard.js';
  const viaConfig = (label, files, line, file = F, root = '') => it(`MUST FIRE (config): ${label}`, async () => {
    const base = { ...files, [file]: ANON, [`${root}src/app.js`]: importer(line), [T]: body([ASSERT_G.replace('lib/guard.js', file)]) };
    assert.equal(await count(base, { [file]: null, [`${root}src/app.js`]: importer(''), [T]: body([]) }), 1);
  });
  viaConfig('non-@ alias #core/*', { 'tsconfig.json': CFG({ '#core/*': ['src/engine/*'] }) }, "import g from '#core/guard';\ng(1);");
  viaConfig('bare alias core/*', { 'tsconfig.json': CFG({ 'core/*': ['src/engine/*'] }) }, "import g from 'core/guard';\ng(1);");
  viaConfig('exact alias @guard', { 'tsconfig.json': CFG({ '@guard': ['src/engine/guard.js'] }) }, "import g from '@guard';");
  viaConfig('second target of several', { 'tsconfig.json': CFG({ '#core/*': ['nope/*', 'src/engine/*'] }) }, "import g from '#core/guard';");
  viaConfig('baseUrl src', { 'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}' }, "import g from 'engine/guard';");
  viaConfig('extends a relative base holding paths', { 'tsconfig.base.json': CFG({ '#core/*': ['src/engine/*'] }), 'tsconfig.json': '{"extends":"./tsconfig.base.json"}' }, "import g from '#core/guard';");
  viaConfig('extends a base holding baseUrl', { 'tsconfig.base.json': '{"compilerOptions":{"baseUrl":"src"}}', 'tsconfig.json': '{"extends":"./tsconfig.base.json"}' }, "import g from 'engine/guard';");
  viaConfig('nearest config is the subpackage jsconfig', { 'pkg/jsconfig.json': CFG({ '#core/*': ['src/engine/*'] }) }, "import g from '#core/guard';", 'pkg/src/engine/guard.js', 'pkg/');
  viaConfig('JSONC with comments and trailing commas', { 'jsconfig.json': '{\n // c\n "compilerOptions":{"paths":{"#core/*":["src/engine/*"],},},\n}' }, "import g from '#core/guard';");
  viaConfig('an unparseable config means unknown, so any bare path specifier is an importer', { 'tsconfig.json': '{ not json' }, "import g from 'zz/qq';");
  viaConfig('an extends that cannot be resolved (package form) means unreadable', { 'tsconfig.json': '{"extends":"@vendor/tsconfig/base.json"}' }, "import g from 'zz/qq';");
  it('MUST STAY QUIET: valid configs, unrelated alias import removed (own, extended, package-less)', async () => {
    for (const files of [{ 'tsconfig.json': CFG({ '@core/*': ['src/other/*'] }) }, { 'tsconfig.base.json': CFG({ '#c/*': ['src/other/*'] }), 'tsconfig.json': '{"extends":"./tsconfig.base.json"}' }]) {
      const base = { ...files, [F]: ANON, 'src/app.js': importer("import u from '#c/util';\nimport v from '@core/util';"), [T]: body([ASSERT_G.replace('lib/guard.js', F)]) };
      assert.equal(await count(base, { [F]: null, 'src/app.js': importer(''), [T]: body([]) }), 0);
    }
  });
});
