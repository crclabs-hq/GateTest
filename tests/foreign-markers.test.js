'use strict';

/**
 * Inline suppression markers from other tools (gitleaks:allow, nosec, NOSONAR,
 * nosemgrep, gluecron:allow-*, selfcheck-ignore): src/core/foreign-markers.js.
 *
 * Control pairs (Doctrine #3): every marker is shown suppressing on a trusted
 * scan and blind on an untrusted one; the same text in a string, on an
 * unrelated line, in the wrong family or naming another rule is not honoured.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');
const fm = require('../src/core/foreign-markers');
const ignoreFile = require('../src/core/ignore-file');
const trust = require('../src/core/trust-context');

const LIVE = new Set(['Stripe Live Key', 'GitHub PAT']);
const classifier = (t) => LIVE.has(t);

/** A synthetic failed check from `module` on line `line` of `src`. */
function run(src, { module = 'security', name, line = 2, details, trusted = true, file = 'src/a.js', cls = classifier } = {}) {
  const result = { module, checks: [{ name: name || `${module}:eval():${file}:${line}`, passed: false, file, line, ...(details ? { details } : {}) }] };
  fm.applyToResult(result, { read: () => src, trusted, classifier: cls });
  return result.checks[0];
}

const code = (comment) => `'use strict';\nrun(eval(x)); ${comment}\n`;

describe('the marker table is one definition, reachable from the ignore line home', () => {
  it('ignore-file re-exports the same table', () => {
    assert.equal(ignoreFile.foreign.MARKERS, fm.MARKERS);
  });
  it('host-ambient: and verdict-site: are unmapped, and honoured nowhere', () => {
    assert.deepEqual([...fm.UNMAPPED_MARKERS], ['host-ambient:', 'verdict-site:']);
    for (const m of fm.UNMAPPED_MARKERS) {
      assert.equal(run(code(`// ${m} reviewed`)).suppressed, undefined, m);
      assert.equal(Object.keys(fm.MARKERS).some((k) => k.startsWith(m)), false);
    }
  });
});

describe('security-family markers', () => {
  const MARKS = ['// nosec', '# nosec B307', '// #nosec G204', '// nosemgrep', '// nosemgrep: eval', '// gluecron:allow-static-scan', '// selfcheck-ignore', '// selfcheck-ignore eval', '// NOSONAR'];
  for (const mark of MARKS) {
    it(`trusted suppresses, untrusted discloses: ${mark}`, () => {
      const hash = mark.startsWith('#');
      const file = hash ? 'src/a.rb' : 'src/a.js';
      const src = hash ? `x = 1\neval(x) ${mark}\n` : code(mark);
      const t = run(src, { file });
      assert.equal(t.suppressed, true);
      assert.equal(t.suppressReason, 'foreign-marker');
      assert.equal(t.foreignMarker.status, 'honoured');
      const u = run(src, { file, trusted: false });
      assert.equal(u.suppressed, undefined, 'untrusted does not suppress');
      assert.equal(u.foreignMarker.status, 'not-honoured');
    });
  }
  it('the line directly above counts when it is a comment alone', () => {
    assert.equal(run("'use strict';\n// nosec\nrun(eval(x));\n", { line: 3 }).suppressed, true);
  });
  it('a comment two lines up, or above code, is an unrelated line', () => {
    assert.equal(run("// nosec\n'use strict';\nrun(eval(x));\n", { line: 3 }).suppressed, undefined);
    assert.equal(run('run(1); // nosec\nrun(eval(x));\n', { line: 2 }).suppressed, undefined);
  });
  it('a marker inside a string literal is nothing', () => {
    assert.equal(run("run(eval(x), '// nosec');\n", { line: 1 }).suppressed, undefined);
    assert.equal(run('run(eval(x), "NOSONAR");\n', { line: 1 }).suppressed, undefined);
    assert.equal(run('run(eval(x), `nosemgrep`);\n', { line: 1 }).suppressed, undefined);
  });
  it('the wrong family does not suppress', () => {
    assert.equal(run(code('// gitleaks:allow')).suppressed, undefined);
    assert.equal(run(code('// gluecron:allow-secret')).suppressed, undefined);
  });
  it('nosemgrep: <other-rule> does not cover a different rule', () => {
    assert.equal(run(code('// nosemgrep: javascript.lang.sql-injection')).suppressed, undefined);
    assert.equal(run(code('// nosemgrep: a.b.eval')).suppressed, true, 'control: the rule named, by its last segment');
  });
  it('selfcheck-ignore <other-rule> does not cover a different rule', () => {
    assert.equal(run(code('// selfcheck-ignore sql-injection')).suppressed, undefined);
  });
  it('nosec does not silence a secret detector', () => {
    const c = run("const k = 'x'; // nosec\n", { module: 'secrets', line: 1, details: [{ type: 'Generic', line: 1 }] });
    assert.equal(c.suppressed, undefined);
  });
  it('NOSONAR covers every family, and says it is line-wide', () => {
    const c = run(code('// NOSONAR'));
    assert.equal(c.suppressed, true);
    assert.match(trust.disclosureSentence({ mode: 'trusted', total: 0, foreignMarkers: fm.summarize([{ checks: [c] }]) }), /NOSONAR: 1 line-wide/);
    assert.equal(run("const k = 'x'; // NOSONAR\n", { module: 'secrets', line: 1, details: [{ type: 'Generic', line: 1 }] }).suppressed, true);
  });
  it('a lower-case nosonar is not Sonar\'s marker', () => {
    assert.equal(run(code('// nosonar')).suppressed, undefined);
  });
});

describe('secret-family markers and the live-credential refusal', () => {
  const secret = (comment, details, opts = {}) => run(`const k = 'abc'; ${comment}\n`, { module: 'secrets', line: 1, details, ...opts });
  for (const mark of ['// gitleaks:allow', '// gluecron:allow-secret', '// selfcheck-ignore']) {
    it(`trusted suppresses a non-live finding, untrusted discloses: ${mark}`, () => {
      assert.equal(secret(mark, [{ type: 'Generic Password', line: 1 }]).suppressed, true);
      const u = secret(mark, [{ type: 'Generic Password', line: 1 }], { trusted: false });
      assert.equal(u.suppressed, undefined);
      assert.equal(u.foreignMarker.status, 'not-honoured');
    });
  }
  it('a high-confidence live credential is refused, trusted or not', () => {
    for (const trusted of [true, false]) {
      const c = secret('// gitleaks:allow', [{ type: 'Stripe Live Key', line: 1 }], { trusted });
      assert.equal(c.suppressed, undefined);
      assert.equal(c.foreignMarker.status, 'refused');
      assert.equal(c.foreignMarker.reason, fm.REFUSED_LIVE);
    }
  });
  it('one live value among several refuses the whole finding', () => {
    const src = "a = 'x' // gitleaks:allow\nb = 'y' // gitleaks:allow\n";
    const c = run(src, { module: 'secrets', line: 1, details: [{ type: 'Generic', line: 1 }, { type: 'GitHub PAT', line: 2 }] });
    assert.equal(c.foreignMarker.status, 'refused');
  });
  it('a marker on only some of the lines leaves the finding blocking', () => {
    const src = "a = 'x' // gitleaks:allow\nb = 'y'\n";
    const c = run(src, { module: 'secrets', line: 1, details: [{ type: 'Generic', line: 1 }, { type: 'Generic', line: 2 }] });
    assert.equal(c.suppressed, undefined);
    assert.equal(c.foreignMarker.status, 'ineffective');
  });
  it('without a classifier, or without a type, a secret is not suppressed (not checked)', () => {
    const noClass = secret('// gitleaks:allow', [{ type: 'Generic', line: 1 }], { cls: null });
    assert.equal(noClass.suppressed, undefined);
    assert.equal(noClass.foreignMarker.reason, fm.REFUSED_UNCLASSIFIED);
    assert.equal(secret('// gitleaks:allow', undefined).foreignMarker.reason, fm.REFUSED_UNCLASSIFIED);
  });
  it('gitleaks:allow on an SQL-injection line is the wrong family', () => {
    assert.equal(run(code('// gitleaks:allow'), { name: 'security:sql-injection:src/a.js:2' }).suppressed, undefined);
  });
  it('a security-module secret pattern is in the secret family, not the security one', () => {
    const c = run(code('// nosec'), { name: 'security:AWS Access Key:src/a.js:2' });
    assert.equal(c.suppressed, undefined);
  });
});

describe('the summary and the disclosure sentence', () => {
  it('counts by marker when trusted, and says so', () => {
    const a = run(code('// nosec')); const b = run(code('// NOSONAR'));
    const s = fm.summarize([{ checks: [a, b] }]);
    assert.equal(s.honoured, 2);
    assert.deepEqual(s.byMarker, { nosec: 1, NOSONAR: 1 });
    const rec = trust.buildTrustRecord({ mode: 'trusted', reason: null }, {}, null, s);
    assert.match(rec.disclosure, /2 findings suppressed by inline markers \(nosec: 1, NOSONAR: 1 line-wide\)/);
  });
  it('untrusted says how many it did not honour, with the exact sentence', () => {
    const s = fm.summarize([{ checks: [run(code('// nosec'), { trusted: false })] }]);
    const rec = trust.buildTrustRecord({ mode: 'untrusted', reason: 'x' }, {}, null, s);
    assert.match(rec.disclosure, /1 finding carries a foreign suppression marker that this untrusted scan did not honour\./);
    assert.match(trust.untrustedDisclosure(rec), /did not honour/);
  });
  it('a record with no markers says nothing new', () => {
    assert.equal(trust.buildTrustRecord({ mode: 'trusted', reason: null }, {}, null, fm.summarize([])).disclosure, null);
  });
});

describe('JSX text is not a comment', () => {
  const jsx = (line) => `const a = 1;\n${line}\n`;
  const at = (src, file) => run(src, { line: 2, file });
  it('FIRES control: a real // comment after code in a .jsx file suppresses', () => {
    assert.equal(at(jsx('const x = eval(y); // nosec'), 'src/a.jsx').suppressed, true);
  });
  it('a // inside JSX text does not suppress (the reviewer fixture)', () => {
    const c = at(jsx('const x = <p>// nosec</p>; eval(y)'), 'src/a.jsx');
    assert.equal(c.suppressed, undefined);
    assert.match(c.foreignMarker.reason, /not suppressed: .*JSX text/);
  });
  it('a /* */ in JSX text does not suppress either', () => {
    assert.equal(at(jsx('const x = <p>/* nosec */</p>; eval(y)'), 'src/a.tsx').suppressed, undefined);
  });
  it('JSX text on its own line above does not suppress', () => {
    assert.equal(run("const a = (\n  <p>\n    // nosec\n  </p>\n);\neval(y);\n", { line: 3, file: 'src/a.jsx' }).suppressed, undefined);
  });
  it('a {/* */} JSX expression comment is a comment', () => {
    assert.equal(run('const a = (\n  <p>\n    {/* nosec */}\n    {eval(y)}\n  </p>\n);\n', { line: 4, file: 'src/a.jsx' }).suppressed, true);
  });
  it('comparisons and generics are not elements', () => {
    assert.equal(at(jsx('if (a < b && c > d) eval(y); // nosec'), 'src/a.tsx').suppressed, true);
    assert.equal(at(jsx('const m: Map<string, number> = eval(y); // nosec'), 'src/a.tsx').suppressed, true);
  });
});

describe('markers that are present but do nothing say so', () => {
  it('the security module\'s secret rule is a secret rule, with the same refusal', () => {
    const c = run("const k = 'x'; // gitleaks:allow\n", { name: 'security:secret:src/a.js:1', line: 1 });
    assert.equal(c.suppressed, undefined);
    assert.equal(c.foreignMarker.status, 'refused');
    assert.equal(c.foreignMarker.reason, fm.REFUSED_UNCLASSIFIED);
  });
  it('a wrong-family marker is reported as not effective, with the reason', () => {
    const c = run(code('// gitleaks:allow'));
    assert.equal(c.suppressed, undefined);
    assert.equal(c.foreignMarker.status, 'ineffective');
    assert.match(c.foreignMarker.reason, /^not suppressed: gitleaks:allow does not cover this rule family/);
  });
  it('another rule id and partial coverage are reported too', () => {
    assert.match(run(code('// nosemgrep: other-rule')).foreignMarker.reason, /names a different rule/);
    const c = run("a = 'x' // gitleaks:allow\nb = 'y'\n", { module: 'secrets', line: 1, details: [{ type: 'Generic', line: 1 }, { type: 'Generic', line: 2 }] });
    assert.match(c.foreignMarker.reason, /covers 1 of 2 lines/);
  });
  it('no marker, nothing said', () => {
    assert.equal(run(code('// ordinary comment')).foreignMarker, undefined);
  });
  it('the ineffective count is summarised', () => {
    assert.equal(fm.summarize([{ checks: [run(code('// gitleaks:allow'))] }]).ineffective, 1);
  });
});

describe('the live-credential classifier composes with the secrets module export', () => {
  it('reads VENDOR_SHAPED_TYPES when the secrets module exports it, else fails closed', () => {
    const exported = require('../src/modules/secrets').VENDOR_SHAPED_TYPES;
    const classify = fm.defaultLiveClassifier();
    if (exported instanceof Set) {
      assert.equal(typeof classify, 'function');
      const live = [...exported][0];
      assert.equal(classify(live), true);
      assert.equal(classify('Generic Password'), false);
      const c = run("const k = 'x'; // gitleaks:allow\n", { module: 'secrets', line: 1, details: [{ type: live, line: 1 }], cls: classify });
      assert.equal(c.foreignMarker.reason, fm.REFUSED_LIVE);
    } else {
      assert.equal(classify, null, 'no export yet: the classifier is absent and secrets fail closed');
    }
  });
});

describe('console, JSON and PR comment agree on the foreign-marker line', () => {
  const { foreignMarkerNote } = trust;
  const publicComment = require('../lib/public-pr-comment');
  const results = [{ checks: [run(code('// NOSONAR')), run(code('// NOSONAR')), run(code('// nosec'))] }];
  const rec = trust.buildTrustRecord({ mode: 'trusted', reason: null }, {}, null, fm.summarize(results));
  it('trusted: one sentence, NOSONAR visibly line-wide', () => {
    assert.equal(foreignMarkerNote(rec), '3 findings suppressed by inline markers (NOSONAR: 2 line-wide, nosec: 1).');
    assert.ok(rec.disclosure.includes(foreignMarkerNote(rec)), 'the JSON disclosure carries the same sentence');
  });
  it('refused suppressions are counted on the same line', () => {
    const r2 = trust.buildTrustRecord({ mode: 'trusted', reason: null }, {}, null, { honoured: 1, refused: 2, byMarker: { nosec: 1 } });
    assert.match(foreignMarkerNote(r2), /1 finding suppressed by inline markers \(nosec: 1\)\. 2 suppressions refused/);
  });
  it('the public comment note counts honoured markers as hidden findings', () => {
    const view = publicComment.publicView([], { ...rec, counts: {}, suppressed: [], suppressedTotal: 0 });
    assert.ok(view.note.line, 'the note is not null');
    assert.match(view.note.line, /it hid 3 findings/);
  });
});

describe('end to end through the engine', () => {
  function repo(line) {
    const root = makeTempDir('gt-foreign-');
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fm","version":"1.0.0"}\n');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), `'use strict';\n${line}\nmodule.exports = { run };\n`);
    return root;
  }
  async function scan(root, options) {
    const prev = process.exitCode;
    try { return await new GateTest(root, { silent: true, ...options }).init().runModule('security'); } finally { process.exitCode = prev; }
  }
  const EVAL = 'function run(input) { return eval(input); }';
  const status = (r) => (r.summary || r).gateStatus;

  it('control: the eval blocks with no marker', async () => {
    assert.equal(status(await scan(repo(EVAL), {})), 'BLOCKED');
  });
  it('trusted: // nosec lets it through and the summary counts it', async () => {
    const r = await scan(repo(`${EVAL} // nosec`), {});
    const s = r.summary || r;
    assert.notEqual(s.gateStatus, 'BLOCKED');
    assert.equal(s.trust.foreignMarkers.honoured, 1);
    assert.equal(s.trust.foreignMarkers.byMarker.nosec, 1);
  });
  it('untrusted: the same repo still blocks and the report discloses it', async () => {
    const s = (r => r.summary || r)(await scan(repo(`${EVAL} // nosec`), { trust: 'untrusted' }));
    assert.equal(s.gateStatus, 'BLOCKED');
    assert.equal(s.trust.foreignMarkers.notHonoured, 1);
    assert.match(s.trust.disclosure, /foreign suppression marker that this untrusted scan did not honour/);
  });
  it('the console and the plain summary print the line on a trusted scan, matching the JSON', async () => {
    const { EventEmitter } = require('node:events');
    const { ConsoleReporter } = require('../src/reporters/console-reporter');
    const { plainSummaryLines } = require('../src/core/plain-summary');
    const summary = (r => r.summary || r)(await scan(repo(`${EVAL} // NOSONAR`), {}));
    const note = trust.foreignMarkerNote(summary.trust);
    assert.equal(note, '1 finding suppressed by inline markers (NOSONAR: 1 line-wide).');
    assert.ok(summary.trust.disclosure.includes(note), 'JSON');
    const runner = new EventEmitter();
    runner.options = {};
    new ConsoleReporter(runner);
    const lines = [];
    const orig = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try { runner.emit('suite:end', summary); } finally { console.log = orig; }
    const strip = (t) => t.replace(/\u001b\[[0-9;]*m/g, '');
    assert.ok(strip(lines.join('\n')).includes(note), 'console');
    assert.ok(strip(plainSummaryLines(summary, {}, { color: false }).join('\n')).includes(note), 'plain summary');
  });
  it('a marker in a string leaves the gate blocked even when trusted', async () => {
    assert.equal(status(await scan(repo("function run(input) { return eval(input, '// nosec'); }"), {})), 'BLOCKED');
  });
  it('the flywheel counts it as silenced (not baseline), and the noise model is not taught by it', async () => {
    const r = await scan(repo(`${EVAL} // nosec`), {});
    const marked = ((r.summary || r).results || []).flatMap((m) => m.checks || []).filter((c) => c.suppressReason === 'foreign-marker');
    assert.equal(marked.length, 1, 'scan-telemetry counts any suppressed check whose reason is not baseline as silenced');
    assert.deepEqual((r.summary || r).suppressedRules || [], [], 'only .gatetestignore module rules teach the noise model (noise-model-wiring.test.js)');
  });
});
