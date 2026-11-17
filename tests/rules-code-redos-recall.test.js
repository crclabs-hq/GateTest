'use strict';
// Review of 41f2547c (comment 34ddfe45): the rewrite must never catch less than main's redos checker.
// F1 inline flags, F2 code points of 128 and above and \p{..}, unparseable patterns are NOT CHECKED (and fall
// back to main's checker), F4 a compiled pattern not shown used with .fullmatch is a warning, F5 /^(\S+\s?)+$/.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Redos = require('../src/modules/redos');
const { analyzeRegex } = require('../src/core/regex-ambiguity');

async function scan(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdr-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', rel), code);
    const out = { hits: [], notChecked: [] };
    await new Redos().run({
      addCheck: (n, p, d = {}) => {
        if (d.notChecked) out.notChecked.push(d.message);
        else if (p === false && /^redos:(?:nested-quantifier|overlapping-alternation):/.test(n)) out.hits.push(d.severity);
      },
    }, { projectRoot: root });
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('F1: inline flags are parsed, not a quiet pass', () => {
  for (const line of [
    're.compile(r"(?i)(\\w+)+$")',
    're.match(r"(?m)^(\\d+)+$", s)',
    're.compile(r"(?x) (\\w+)+ $")',
    're.fullmatch(r"(?i)(\\w+)+", s)',
    're.search(r"(?s)(\\w+)+$", s)',
    're.search(r"(?a)(\\w+)+$", s)',
    're.search(r"(?u)(\\w+)+$", s)',
    're.search(r"(?#why)(\\w+)+$", s)',
    're.fullmatch(r"(?ix)^ (\\w+)+ # a comment", s)',
  ]) {
    it(`errors on ${line}`, async () => {
      const r = await scan('a.py', `import re\n${line}\n`);
      assert.deepStrictEqual(r.hits, ['error'], JSON.stringify(r));
    });
  }

  it('errors on the JS modifier group /^(?i:(\\w+)+)$/ and honours its scope', async () => {
    assert.deepStrictEqual((await scan('a.js', 'const r = /^(?i:(\\w+)+)$/;\n')).hits, ['error']);
    assert.strictEqual(analyzeRegex('(?i:(a+)+A)').kind, null); // A folds to a inside the scope: one is given back
    assert.strictEqual(analyzeRegex('(?i:(a+)+)A').kind, 'exponential'); // outside the scope A is not folded
    assert.strictEqual(analyzeRegex('(?i)(a+)+A').kind, null); // a global inline flag folds what follows
    assert.strictEqual(analyzeRegex('(?-i:(a+)+A)', 'i').kind, 'exponential'); // a removed flag stops folding
  });

  it('(?m) makes $ match before a line break', () => {
    assert.strictEqual(analyzeRegex('(?m)(.+)+$').kind, null);
    assert.strictEqual(analyzeRegex('(.+)+$').kind, 'exponential');
  });

  it('(?P=name) is a back-reference to the named group', () => {
    assert.strictEqual(analyzeRegex('(?P<q>a)(b+)+(?P=q)').kind, 'exponential');
    assert.strictEqual(analyzeRegex('(?P<q>a)(b+)+(?P=q)').unknown, false);
  });
});

describe('F2: code points of 128 and above, and \\p{..} classes', () => {
  for (const re of ['/^([à-ÿ]+)+$/', '/^([а-я]+)+$/i', '/^([\\w\\p{L}]+)+$/u', '/^([^\\x00-\\x7F]+)+$/', '/^([一-龥]+)+$/',
    '/^(\\p{L}+)+$/u', '/^([\\u00e0-\\u00ff]+)+$/', '/^(é+)+$/', '/^([\\P{L}]+)+$/u', '/^(?:[\\x80-\\xff]+)*$/']) {
    it(`errors on ${re}`, async () => {
      assert.deepStrictEqual((await scan('a.js', `const r = ${re};\n`)).hits, ['error']);
    });
  }
  for (const re of ['/^[à-ÿ]+$/', '/^([à-ÿ]+\\s)+$/', '/^(\\p{L}+\\s)*$/u', '/^(?:[^\\x00-\\x7F]+,)*$/']) {
    it(`CONTROL: quiet on ${re}`, async () => {
      assert.deepStrictEqual((await scan('a.js', `const r = ${re};\n`)).hits, []);
    });
  }
  it('\\p{L} holds the ASCII letters too: it overlaps a', () => {
    assert.strictEqual(analyzeRegex('^(?:\\p{L}|a)+$', 'u').kind, 'exponential');
    assert.strictEqual(analyzeRegex('^(?:\\p{N}|a)+$', 'u').kind, null);
  });
});

describe('a pattern that fails to parse is NOT CHECKED, never a quiet pass', () => {
  it('the analysis says unknown with the reason unparseable', () => {
    const a = analyzeRegex('(?(1)a|b)(a+)+$');
    assert.strictEqual(a.unknown, true);
    assert.strictEqual(a.reason, 'unparseable');
  });

  it("the module counts it as not checked and falls back to main's checker", async () => {
    const r = await scan('a.js', 'const r = /(?(1)x)(\\w+)+$/;\n');
    assert.deepStrictEqual(r.hits, ['error']);
    assert.strictEqual(r.notChecked.length, 1);
    assert.match(r.notChecked[0], /1 regex pattern\(s\) were NOT checked.*1 not parseable/);
    const quiet = await scan('a.js', 'const r = /(?(1)x)abc$/;\n');
    assert.deepStrictEqual(quiet.hits, []);
    assert.strictEqual(quiet.notChecked.length, 1);
  });
});

describe('F4: a compiled pattern not shown used with .fullmatch', () => {
  it('is a warning when only the end anchor of fullmatch makes it fail', async () => {
    assert.deepStrictEqual((await scan('a.py', 'import re\nPAT = re.compile(r"(\\w+)+")\n')).hits, ['warning']);
  });
  it('stays an error when .fullmatch is on the call site, or the pattern fails without it', async () => {
    assert.deepStrictEqual((await scan('a.py', 'import re\nre.compile(r"(\\w+)+").fullmatch(s)\n')).hits, ['error']);
    assert.deepStrictEqual((await scan('a.py', 'import re\nPAT = re.compile(r"(\\w+)+$")\n')).hits, ['error']);
  });
});

describe('F5: a body that takes every character still fails on a two-character suffix', () => {
  it('flags /^(\\S+\\s?)+$/ as exponential', async () => {
    assert.strictEqual(analyzeRegex('^(\\S+\\s?)+$').kind, 'exponential');
    assert.deepStrictEqual((await scan('a.js', 'const r = /^(\\S+\\s?)+$/;\n')).hits, ['error']);
  });
  it('CONTROL: quiet when nothing follows the repeat, or the body cannot split a run', () => {
    assert.strictEqual(analyzeRegex('(\\S+\\s?)+').kind, null);
    assert.strictEqual(analyzeRegex('^(\\S+\\s)+$').kind, null);
  });
});
