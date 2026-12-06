const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const RedosModule = require('../src/modules/redos');
const foreignMarkers = require('../src/core/foreign-markers');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function run(projectRoot) {
  const mod = new RedosModule();
  const result = makeResult();
  return mod.run(result, { projectRoot }).then(() => result);
}

// The runner honours `// redos-ok` through the shared foreign-marker path; apply it the way the runner does.
async function runMarked(root, trusted = true) {
  const r = await run(root);
  r.module = 'redos';
  foreignMarkers.applyToResult(r, { read: (f) => fs.readFileSync(path.join(root, f), 'utf8'), trusted });
  return r;
}
const live = (r) => r.checks.filter((c) => c.passed === false && c.name && c.name.startsWith('redos:') && !c.suppressed);

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

// 2026-11-13: a repeat is only reported when something AFTER it can fail to match (a bare
// `/(\\w+)+/` succeeds on its first greedy pass and never backtracks), so every pattern pinned
// here carries a failable tail (`$`). The bare shapes are asserted quiet in rules-code-redos-corpus.
describe('RedosModule — discovery', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-disc-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('no-op when nothing to scan', async () => {
    write(tmp, 'README.md', '# hi\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name === 'redos:no-files'));
  });

  it('records scanning when source files exist', async () => {
    write(tmp, 'src/a.ts', 'const x = /foo/;\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name === 'redos:scanning'));
  });
});

describe('RedosModule — nested quantifier', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-nest-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('errors on (a+)+ literal', async () => {
    write(tmp, 'src/a.ts', 'const re = /(\\w+)+$/;\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('redos:nested-quantifier:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'error');
  });

  it('errors on (.*)*$ literal', async () => {
    write(tmp, 'src/a.ts', 'const re = /(.*)*$/;\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:nested-quantifier:')));
  });

  it('errors on (?:[abc]+)*$ non-capturing nested quantifier', async () => {
    write(tmp, 'src/a.ts', 'const re = /(?:[abc]+)*$/;\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:nested-quantifier:')));
  });

  it('errors on new RegExp("(\\d+)*$")', async () => {
    write(tmp, 'src/a.ts', 'const re = new RegExp("(\\\\d+)*$");\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:nested-quantifier:')));
  });

  it('does NOT flag a simple anchored pattern', async () => {
    write(tmp, 'src/a.ts', 'const re = /^[a-z]+$/;\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('redos:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('does NOT flag a single quantifier', async () => {
    write(tmp, 'src/a.ts', 'const re = /foo.*bar/;\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('redos:nested-quantifier:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('RedosModule — overlapping alternation', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-alt-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('errors on (a|a)*$ — same branch repeated', async () => {
    write(tmp, 'src/a.ts', 'const re = /(a|a)*$/;\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:overlapping-alternation:')));
  });

  it('errors on (\\d|\\d+)*$ — prefix overlap', async () => {
    write(tmp, 'src/a.ts', 'const re = /(\\d|\\d+)*$/;\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:overlapping-alternation:')));
  });

  it('does NOT flag distinct alternation (a|b)*', async () => {
    write(tmp, 'src/a.ts', 'const re = /(a|b)*/;\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('redos:overlapping-alternation:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('RedosModule — user-controlled regex', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-usr-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('errors on new RegExp(req.body.pattern)', async () => {
    write(tmp, 'src/a.ts', 'const re = new RegExp(req.body.pattern);\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('redos:user-controlled-regex:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'error');
  });

  it('errors on RegExp(req.query.filter)', async () => {
    write(tmp, 'src/a.ts', 'const re = RegExp(req.query.filter);\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:user-controlled-regex:')));
  });

  it('errors on new RegExp(userInput)', async () => {
    write(tmp, 'src/a.ts', 'function f(userInput) { return new RegExp(userInput); }\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:user-controlled-regex:')));
  });

  it('does NOT flag new RegExp("literal")', async () => {
    write(tmp, 'src/a.ts', 'const re = new RegExp("literal");\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('redos:user-controlled-regex:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('RedosModule — greedy backtrack', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-grd-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('warns on .*X.*Y pattern', async () => {
    write(tmp, 'src/a.ts', 'const re = /.*foo.*bar.*/;\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('redos:greedy-backtrack:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'warning');
  });
});

describe('RedosModule — suppressions and exemptions', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-supp-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('respects `// redos-ok` on the same line, and counts it as a suppression', async () => {
    write(tmp, 'src/a.ts', 'const re = /(\\w+)+$/; // redos-ok — checked against bounded input\n');
    const r = await runMarked(tmp);
    assert.strictEqual(live(r).length, 0);
    assert.strictEqual(foreignMarkers.summarize([r]).honoured, 1);
  });

  it('respects `// redos-ok` on the preceding comment line', async () => {
    write(tmp, 'src/a.ts', '// redos-ok: the input is fixed-length\nconst re = /(\\w+)+$/;\n');
    const hits = live(await runMarked(tmp));
    assert.strictEqual(hits.length, 0);
  });

  it('does NOT honour the marker two lines above, inside a string, or on an untrusted scan', async () => {
    write(tmp, 'src/a.ts', '// redos-ok: too far away\nconst x = 1;\nconst re = /(\\w+)+$/;\n');
    assert.strictEqual(live(await runMarked(tmp)).length, 1);
    write(tmp, 'src/b.ts', "const re = /(\\w+)+$/; const why = 'redos-ok';\n");
    assert.strictEqual(live(await runMarked(tmp)).filter((c) => c.file === 'src/b.ts').length, 1);
    write(tmp, 'src/c.ts', 'const re = /(\\w+)+$/; // redos-ok\n');
    assert.strictEqual(live(await runMarked(tmp, false)).filter((c) => c.file === 'src/c.ts').length, 1);
  });

  it('downgrades error → warning in test files', async () => {
    write(tmp, 'tests/a.test.ts', 'const re = /(\\w+)+$/;\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('redos:nested-quantifier:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'warning');
  });

  it('ignores regexes inside block comments', async () => {
    write(tmp, 'src/a.ts', '/* example: const re = /(\\w+)+$/; */\nconst x = 1;\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('redos:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('ignores regexes inside line comments', async () => {
    write(tmp, 'src/a.ts', 'const x = 1; // example: /(\\w+)+$/\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('redos:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('RedosModule — Python', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-py-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('errors on re.compile with catastrophic pattern', async () => {
    write(tmp, 'src/a.py', 'import re\nre.compile(r"(\\w+)*$")\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:nested-quantifier:')));
  });
  // Review of 1e2915fd (FAIL): `re.fullmatch` is anchored at the end with no `$`, so a repeat with nothing
  // after it still backtracks when the match fails (measured in CPython: doubling per character). A
  // compiled pattern can be used with `.fullmatch` anywhere, so it is judged as anchored too; when the call site does
  // not show `.fullmatch`, that anchor is assumed, so the finding is a warning (review 34ddfe45, F4) unless main's
  // shape check flags the pattern: then it is never below main's severity (review 290f019c).
  for (const [what, src, severity] of [
    ['re.fullmatch', 're.fullmatch(r"(\\w+)+", s)', 'error'],
    ['re.compile(...).fullmatch', 're.compile(r"(\\w+)+").fullmatch(s)', 'error'],
    ['re.compile held in a name, a shape main flags', 'PAT = re.compile("(\\\\d+)*")', 'error'],
    ['re.compile held in a name, a shape main missed', 'PAT = re.compile(r"(\\w+\\s?)+")', 'warning'],
  ]) {
    it(`reports ${what} with a nested repeat and no $ (${severity})`, async () => {
      write(tmp, 'src/a.py', `import re\n${src}\n`);
      const hits = live(await run(tmp)).filter((c) => c.name.startsWith('redos:nested-quantifier:'));
      assert.strictEqual(hits.length, 1, JSON.stringify(hits));
      assert.strictEqual(hits[0].severity, severity);
    });
  }
  it('CONTROL: re.search with a nested repeat and nothing after it succeeds on its first pass: quiet', async () => {
    // [a-z0-9_], not \w: Python's \w is Unicode, off the allowlist, so it keeps main's finding (review 394152fe)
    write(tmp, 'src/a.py', 'import re\nre.search(r"([a-z0-9_]+)+", s)\n');
    assert.strictEqual(live(await run(tmp)).filter((c) => c.name.startsWith('redos:nested-quantifier:')).length, 0);
  });
});

describe('RedosModule — summary', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-sum-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('records a summary', async () => {
    write(tmp, 'src/a.ts', 'const re = /^[a-z]+$/;\n');
    const r = await run(tmp);
    const s = r.checks.find((c) => c.name === 'redos:summary');
    assert.ok(s);
    assert.match(s.message, /file\(s\).*issue\(s\)/);
  });
});

describe('RedosModule — self-scan fixture false positives', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-self-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('does NOT flag a test-fixture regex literal nested in a string arg', async () => {
    write(
      tmp,
      'tests/redos.test.js',
      "write(tmp, 'src/a.ts', 'const re = /(a|a)*$/;\\n');\n",
    );
    const r = await run(tmp);
    const hits = r.checks.filter((c) => c.passed === false);
    assert.strictEqual(hits.length, 0);
  });

  it('does NOT flag a test-fixture RegExp() taint call nested in a string arg', async () => {
    write(
      tmp,
      'tests/redos.test.js',
      "write(tmp, 'src/a.ts', 'const re = new RegExp(req.body.pattern);\\n');\n",
    );
    const r = await run(tmp);
    const hits = r.checks.filter((c) => c.passed === false);
    assert.strictEqual(hits.length, 0);
  });

  it('still flags the same pattern when it is real (unquoted) source', async () => {
    write(tmp, 'src/a.ts', 'const re = /(a|a)*$/;\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('redos:overlapping-alternation:')));
  });
});

// Control pair for the one-stripper migration (2026-09-05): every shape is
// located on the masked line (BaseModule._maskedLines), so a pattern quoted
// in a string, a template literal or a block comment is data; the real one
// beside them is still a finding. The per-line quote counter this replaced
// could not see a template or a block comment that spans lines.
describe('RedosModule — strings, templates and comments are not patterns', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-mask-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('a regex inside a string, a template or a comment is not a finding; the real one beside them is (2026-09-05)', async () => {
    write(tmp, 'src/a.js', [
      'const doc = "const re = /(\\w+)+$/; new RegExp(req.query.q);";',
      'const tpl = `',
      '  const re2 = /(\\d+)+$/;',
      '  new RegExp(req.query.q);',
      '`;',
      '/* example:',
      '   const re3 = /(\\s+)+$/;',
      '   new RegExp(req.query.q);',
      '*/',
      'const real = /(\\w+)+$/;',
      'const dyn = new RegExp(req.query.q);',
      '',
    ].join('\n'));
    const r = await run(tmp);
    const nested = r.checks.filter((c) => c.name.startsWith('redos:nested-quantifier:'));
    assert.deepStrictEqual(nested.map((c) => [c.line, c.pattern]), [[10, '(\\w+)+$']]);
    const dyn = r.checks.filter((c) => c.name.startsWith('redos:user-controlled-regex:'));
    assert.deepStrictEqual(dyn.map((c) => [c.line, c.source]), [[11, 'req.query.q']]);
  });

  it('Python: the stripper runs one line at a time, so an apostrophe in a `#` comment does not swallow the file', async () => {
    write(tmp, 'src/a.py', [
      'import re',
      "# don't match twice",
      "PAT = re.compile(r'(\\w+)+$')  # quoted example: re.compile(r'(\\d+)+$')",
      "DOC = 're.compile(r\"(\\s+)+$\")'",
      '',
    ].join('\n'));
    const r = await run(tmp);
    const nested = r.checks.filter((c) => c.name.startsWith('redos:nested-quantifier:'));
    assert.deepStrictEqual(nested.map((c) => [c.line, c.pattern]), [[3, '(\\w+)+$']]);
  });
});

describe('RedosModule — Wave 34 real-world FP regression tests', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdos-w34-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('stays quiet on literal-space quantifier & regex-escaped input while flagging real nested quantifier & tainted RegExp', async () => {
    write(tmp, 'src/a.js', 'const a = s.replace(/\\{ *([\\w_]+) *\\}/g, f);\nconst b = new RegExp(escapeRegExp(req.query.q), "i");\nconst c = /([a-z]+)+$/;\nconst d = new RegExp(req.query.q, "i");\n');
    const hits = (await run(tmp)).checks.filter((c) => c.passed === false);
    assert.deepStrictEqual(hits.map((c) => c.line), [3, 4]);
  });

  it('control pair: ignores bare local names (body/param/cookie/event) in RegExp templates while flagging request-tainted templates', async () => {
    write(tmp, 'src/locals-vs-taint.js', [
      'const safe1 = new RegExp(`^${body.replace(/\\*/g, "[^/]*")}$`);',
      'const safe2 = new RegExp(`^${param.replace(/\\$/g, "\\\\$")}$`);',
      'const safe3 = new RegExp(`cookieStore\\.set\\("${cookie}"\\)`);',
      'const safe4 = new RegExp(`eventType === "${event}"`);',
      'const bad1 = new RegExp(`^${req.body.pattern}$`);',
      'const bad2 = new RegExp(`^${req.params.name.replace(/\\$/g, "\\\\$")}$`);',
      'const bad3 = new RegExp(`^${ctx.query.filter}$`);',
      'const bad4 = new RegExp(`^${event.queryStringParameters.q}$`);',
      'const bad5 = new RegExp(`^${userPattern}$`);',
      '',
    ].join('\n'));
    const hits = (await run(tmp)).checks.filter((c) => c.passed === false && c.name.startsWith('redos:user-controlled-regex:'));
    assert.deepStrictEqual(hits.map((c) => c.line), [5, 6, 7, 8, 9]);
  });
});
