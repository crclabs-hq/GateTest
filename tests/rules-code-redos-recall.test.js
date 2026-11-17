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
    const out = { hits: [], notChecked: [], at: [], messages: [] };
    await new Redos().run({
      addCheck: (n, p, d = {}) => {
        if (d.notChecked) out.notChecked.push(d.message);
        else if (p === false && /^redos:(?:nested-quantifier|overlapping-alternation):/.test(n)) { out.hits.push(d.severity); out.at.push(`${d.line}/${d.severity}`); out.messages.push(d.message); }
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
      assert.deepStrictEqual((await scan('a.js', `${re}.test(s);\n`)).hits, []);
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
  it('is a warning when only the end anchor of fullmatch makes it fail and main did not flag it', async () => {
    assert.deepStrictEqual((await scan('a.py', 'import re\nPAT = re.compile(r"(\\w+\\s?)+")\n')).hits, ['warning']);
  });
  it("stays an error when main's shape check flagged it (never below main's severity)", async () => {
    assert.deepStrictEqual((await scan('a.py', 'import re\nPAT = re.compile(r"(\\w+)+")\n')).hits, ['error']);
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

// Review of 95f75971 (comment 290f019c): never below main, also past the file budget and behind a lookbehind.
describe('B1: patterns past the per-file analysis budget still get main\'s shape check', () => {
  it('reports main\'s errors on the lines after the budget ran out, and counts them not checked', async () => {
    const UNDECIDED = `(a+)+${'(?:\\b(?:[a-z]*\\d*)*|\\B(?:[a-z]*\\d*)*)'.repeat(30)}`;
    const lines = Array.from({ length: 40 }, (_, i) => `const r${i} = /${UNDECIDED}/;`);
    lines.push('const a = /(\\w+)+$/;', 'const b = new RegExp("(a|a)*$");');
    const r = await scan('a.js', `${lines.join('\n')}\n`);
    assert.ok(r.at.includes('41/error'), JSON.stringify(r.at.slice(-4)));
    assert.ok(r.at.includes('42/error'), JSON.stringify(r.at.slice(-4)));
    assert.match(r.notChecked[0], /skipped by the per-file analysis budget/);
  });
});

describe('B2: a lookbehind after the repeat is a failable tail, and never below main', () => {
  for (const re of ['/(\\w+)+(?<!a)/', '/(a|a)+(?<=b)/', '/^(\\w+)+(?<=z)/', '/(\\w+)+(?<=x)/']) {
    it(`errors on ${re}`, async () => {
      const r = await scan('a.js', `const r = ${re};\n`);
      assert.deepStrictEqual(r.hits, ['error']);
      assert.doesNotMatch(r.messages[0], /lookaround guards the repeat/);
    });
  }
  it('a single-set lookbehind is modelled: certain, exponential', () => {
    for (const re of ['(\\w+)+(?<!a)', '(a|a)+(?<=b)', '(\\w+)+(?<=x)']) {
      const a = analyzeRegex(re);
      assert.strictEqual(a.kind, 'exponential', re);
      assert.strictEqual(a.uncertain, false, re);
    }
  });
  it('CONTROL: a lookbehind the run always satisfies cannot fail: quiet', () => {
    assert.strictEqual(analyzeRegex('(a+)+(?<=a)').kind, null);
  });
  it("a multi-character lookbehind stays unmodelled, but main's shape keeps the error", async () => {
    const r = await scan('a.js', 'const r = /(\\w+)+(?<=ab)/;\n');
    assert.deepStrictEqual(r.hits, ['error']);
  });
});

describe('N1: unknown runtime flags never lower main\'s severity', () => {
  it('new RegExp("(.*)*$", flags) is an error', async () => {
    assert.deepStrictEqual((await scan('a.js', 'const r = new RegExp("(.*)*$", flags);\n')).hits, ['error']);
  });
});

// Review of c858df9f (comment 1fc9597a): quiet over main's finding only when the tail is proven unable to fail.
describe('round 3 B1: a tail the analysis does not model exactly keeps main\'s finding', () => {
  for (const [file, code] of [
    ['a.js', 'const r = /(.+)+\\B/;\n'],
    ['a.js', 'const r = /^(.+)+\\1/;\n'],
    ['a.js', 'const r = /(\\d+)*\\1/;\n'],
    ['a.py', 'import re\nre.search(r"(.+)+\\B", s)\n'],
    ['a.py', 'import re\nre.search(r"(\\d+)*\\1", s)\n'],
    ['a.py', 'import re\nre.match(r"^(.+)+\\1", s)\n'],
  ]) {
    it(`errors on ${code.trim().split('\n').pop()}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
  it('the analysis calls such a tail uncertain, never clean', () => {
    for (const re of ['(.+)+\\B', '^(.+)+\\1', '(\\d+)*\\1']) {
      const a = analyzeRegex(re);
      assert.ok(a.kind, re);
      assert.strictEqual(a.uncertain, true, re);
    }
  });
  it('CONTROL: the analysis proves these tails cannot fail; only the allowlisted ones are reported below main', async () => {
    for (const re of ['(\\w+)+\\b', '(\\d+)*(?!b)', '(\\w+)+', '(\\d+)*?']) assert.strictEqual(analyzeRegex(re).kind, null, re);
    // \b and lookarounds are off the allowlist (review 394152fe): main's finding stands
    for (const re of ['/(\\w+)+\\b/', '/(\\d+)*(?!b)/']) assert.deepStrictEqual((await scan('a.js', `${re}.test(s);\n`)).hits, ['error'], re);
    for (const re of ['/(\\w+)+/', '/(\\d+)*?/']) assert.deepStrictEqual((await scan('a.js', `${re}.test(s);\n`)).hits, [], re);
  });
});

describe('round 3 B2: a concatenated pattern is judged whole, an unknown part keeps main\'s finding', () => {
  for (const [file, code] of [
    ['a.js', "const r = new RegExp('^(\\\\w+)+' + '$');\n"],
    ['a.js', "const r = new RegExp('^(\\\\w+)+' + END);\n"],
    ['a.js', 'const r = new RegExp("(\\\\w+)+" + "$");\n'],
    ['a.js', "const r = new RegExp('^(\\\\w+)+' + '$', 'g');\n"],
    ['a.js', 'const r = new RegExp(`^(\\\\w+)+${END}`);\n'],
    ['a.js', "const r = new RegExp('^(\\\\w+)+' +\n  '$');\n"],
    ['a.py', 'import re\nre.compile(r"^(\\w+)+" r"$")\n'],
    ['a.py', 'import re\nre.search(r"^(\\w+)+" r"$", s)\n'],
    ['a.py', 'import re\nre.search("^(\\\\w+)+" "$", s)\n'],
    ['a.py', 'import re\nre.search(r"^(\\w+)+" + END, s)\n'],
    ['a.py', 'import re\nre.search(r"^(\\w+)+"\n          r"$", s)\n'],
  ]) {
    it(`errors on ${JSON.stringify(code.split('\n').slice(-2).join(' ').trim())}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
  it('a shape main did not flag, with an unknown part, is an uncertain warning; a joined failable tail is an error', async () => {
    assert.deepStrictEqual((await scan('a.js', "const r = new RegExp('^(\\\\w+\\\\s?)+' + END);\n")).hits, ['warning']);
    assert.deepStrictEqual((await scan('a.js', "const r = new RegExp('^(\\\\S+\\\\s?)+' + '$');\n")).hits, ['error']);
  });
  it('CONTROL: a concatenation with no ambiguous repeat stays quiet', async () => {
    assert.deepStrictEqual((await scan('a.js', "const r = new RegExp('^a+' + END + '$');\n")).hits, []);
    assert.deepStrictEqual((await scan('a.py', 'import re\nre.compile(r"^a+" r"$")\n')).hits, []);
  });
});

// Review a1505c4f (round 4): non-ASCII collapsed to one symbol (B1), Unicode word boundaries (B2), a Python
// back-reference to a group that took no part (B3); with non-ASCII spaces and the Kelvin sign.
describe('round 4 B1-B3: what the probes cannot tell apart keeps main\'s finding', () => {
  for (const [file, code] of [
    ['a.js', 'const r = /(?:[\u00e9]+)+\u00e8/;\n'],
    ['a.js', 'const r = /(?:[^\\n]+)+[^\\r]/;\n'],
    ['a.js', 'const r = /(?:[^a]+)+[^\u00e9]/;\n'],
    ['a.js', 'const r = /(?:[\u00e9]+)+(?=\u00e8)/;\n'],
    ['a.py', "import re\nre.search(r'(?:[\u00e9]+)+\u00e8', s)\n"],
    ['a.py', "import re\nre.search(r'(?:[!\u00e9]+)+\\B', s)\n"],
    ['a.js', 'const r = /(?:[!\u017f]+)+\\B/iu;\n'],
    ['a.py', "import re\nre.search(r'(?:(a)|b)(?:[a]+)+\\1', s)\n"],
    ['a.js', 'const r = /(?:[\u00a0]+)+./;\n'],
    ['a.js', 'const r = /(?:[^\\n]+)+[^\u00a0]/;\n'],
    ['a.js', 'const r = /(?:[!\u212a]+)+\\B/iu;\n'],
  ]) {
    it(`errors on ${JSON.stringify(code.trim().split(/\r?\n/).pop())}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
  it('CONTROL: an ASCII-only body and tail stays proven by the analysis: (\\w+)+\\b and (\\d+)*(?!b)', () => {
    for (const re of ['(\\w+)+\\b', '(\\d+)*(?!b)']) assert.strictEqual(analyzeRegex(re).kind, null, re);
  });
});

describe('round 4 B4: a regex literal whose .source is joined into another pattern has an unknown tail', () => {
  for (const code of [
    "const r = new RegExp(/(\\d+)+/.source + '$');\n",
    'const r = new RegExp(/(\\d+)+/.source + END);\n',
    'const r = new RegExp(`${/(\\d+)+/.source}$`);\n',
    "const r = new RegExp([/(\\d+)+/.source, '$'].join(''));\n",
  ]) {
    it(`errors on ${code.trim()}`, async () => {
      assert.deepStrictEqual((await scan('a.js', code)).hits, ['error']);
    });
  }
});

describe('round 4 NB: a lookaround wider than one character is not modelled exactly', () => {
  it('(\\d+)*(?!ab), (a+)+(?=a+) and (\\w+)+(?!\\w\\w\\w\\w) are uncertain, never clean', () => {
    for (const re of ['(\\d+)*(?!ab)', '(a+)+(?=a+)', '(\\w+)+(?!\\w\\w\\w\\w)']) {
      const a = analyzeRegex(re);
      assert.ok(a.kind, re);
      assert.strictEqual(a.uncertain, true, re);
    }
  });
});

describe('round 4 B4: a named regex literal keeps main\'s finding', () => {
  it("errors on const A = /^(\\d+)+/; then new RegExp(A.source + '$')", async () => {
    assert.deepStrictEqual((await scan('a.js', "const A = /^(\\d+)+/;\nconst r = new RegExp(A.source + '$');\n")).hits, ['error']);
  });
  it('a named literal keeps main\'s finding even with no .source read; used in place it stays quiet (review d22d30bf)', async () => {
    assert.deepStrictEqual((await scan('a.js', 'const A = /^(\\d+)+/;\nA.test(s);\n')).hits, ['error']);
    assert.deepStrictEqual((await scan('a.js', '/^(\\d+)+/.test(s);\n')).hits, []);
  });
});

async function scanFiles(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdm-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    for (const [rel, code] of Object.entries(files)) fs.writeFileSync(path.join(root, 'src', rel), code);
    const hits = [];
    await new Redos().run({
      addCheck: (n, p, d = {}) => { if (p === false && /^redos:(?:nested-quantifier|overlapping-alternation):/.test(n)) hits.push(`${d.file}:${d.line}/${d.severity}`); },
    }, { projectRoot: root });
    return hits;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('round 5 B1: \\s, \\d and \\w are as wide as the engine reads them', () => {
  for (const [file, code] of [
    ['a.js', 'const r = /(?:[ \\t\\n\\r\\v\\f]+)+(?!\\s)/;\n'],
    ['a.js', 'const r = /(?:[ \\t\\n\\r\\v\\f]+)+(?!\\s)/u;\n'],
    ['a.js', 'const r = /(?:[ \\t\\n\\r\\v\\f]+)+(?!\\s)/i;\n'],
    ['a.js', 'const r = /(?:[\\t-\\r ]+)+(?!\\s)/m;\n'],
    ['a.js', 'const r = /(?:[ \\t\\n\\r\\v\\f]+)+(?![\\s])/;\n'],
    ['a.py', "import re\nre.search(r'(?:[0-9]+)+(?!\\d)', s)\n"],
    ['a.py', "import re\nre.match(r'(?:[0-9]+)+(?![\\d])', s)\n"],
    ['a.py', "import re\nre.sub(r'(?:[ \\t\\n\\r\\f\\v]+)+(?!\\s)', '', s)\n"],
    ['a.py', "import re\nre.findall(r'(?:[\\t-\\r ]+)+(?!\\s)', s)\n"],
    ['a.py', "import re\nre.search('(?:[0-9]+)+(?!\\\\d)', s)\n"],
  ]) {
    it(`errors on ${code.trim().split('\n').pop()}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
  it('CONTROL: (?a) narrows Python to ASCII, and an ASCII-only tail after an ASCII body stays proven by the analysis', () => {
    assert.strictEqual(analyzeRegex('(?a)(?:[0-9]+)+(?!\\d)', '', { python: true }).kind, null);
    assert.ok(analyzeRegex('(?:[0-9]+)+(?!\\d)', '', { python: true }).kind);
    assert.strictEqual(analyzeRegex('(?:[0-9]+)+(?!\\d)').kind, null);
  });
});

describe('round 5 B2: a regex literal not used in place as a regex keeps main\'s finding', () => {
  for (const code of [
    "const R = [/(\\d+)+/];\nconst r = new RegExp(R[0].source + '$');\n",
    "const R = { a: /(\\d+)+/ };\nconst r = new RegExp(R['a'].source + '$');\n",
    "const f = () => /(\\d+)+/;\nconst r = new RegExp(f().source + '$');\n",
    "function f() { return /(\\d+)+/; }\nconst r = new RegExp(f().source + '$');\n",
    "const A = /(\\d+)+/;\nconst r = new RegExp(A?.source + '$');\n",
    "const A = /(\\d+)+/;\nconst r = new RegExp(A['source'] + '$');\n",
    "const A = /(\\d+)+/;\nconst { source } = A;\nconst r = new RegExp(source + '$');\n",
    "const A = ok ? /(\\d+)+/ : /x/;\nconst r = new RegExp(A.source + '$');\n",
    "function g(x) { return new RegExp(x.source + '$'); }\ng(/(\\d+)+/);\n",
    "const r = new RegExp([/(\\d+)+/, /$/].map((x) => x.source).join(''));\n",
    "const r = new RegExp(String(/(\\d+)+/).slice(1, -1) + '$');\n",
    "const r = new RegExp(/(\\d+)+/.toString().slice(1, -1) + '$');\n",
  ]) {
    it(`errors on ${JSON.stringify(code.trim())}`, async () => {
      assert.ok((await scanFiles({ 'a.js': code })).some((h) => /\/error$/.test(h)));
    });
  }
  it('errors on an exported literal whose .source another file reads', async () => {
    const hits = await scanFiles({
      'a.js': 'export const DIGITS = /(\\d+)+/;\n',
      'b.js': "import { DIGITS } from './a';\nexport const r = new RegExp(DIGITS.source + '$');\n",
    });
    assert.deepStrictEqual(hits, ['src/a.js:1/error']);
  });
  it('CONTROL: a literal used in place on itself stays quiet; as an argument, on any receiver, it keeps main\'s finding', async () => {
    for (const code of ['/(\\d+)+/.test(s);\n', '/(\\d+)+/.exec(s);\n']) assert.deepStrictEqual(await scanFiles({ 'a.js': code }), [], code);
    for (const code of ["'a1'.replace(/(\\d+)+/g, '');\n", '`${v}`.split(/(\\d+)+/);\n']) {
      assert.deepStrictEqual(await scanFiles({ 'a.js': code }), ['src/a.js:1/error'], code);
    }
  });
  // review d22d30bf B3: `index.search(DIGITS)` where search builds new RegExp(re.source + '$') took 2.97 s at n=26
  for (const code of [
    'const DIGITS = /(\\d+)+/;\nindex.search(DIGITS);\n',
    "s.replace(/(\\d+)+/g, '');\n",
    'index.search(/(\\d+)+/);\n',
    'const A = /(\\d+)+/;\nA.test(s);\ns.match(A);\n',
  ]) {
    it(`a receiver not shown to be a string keeps main's finding: ${JSON.stringify(code.trim())}`, async () => {
      assert.ok((await scanFiles({ 'a.js': code })).some((h) => /\/error$/.test(h)));
    });
  }
});

describe('round 5 NB: a non-raw Python string pattern is read as Python', () => {
  it("errors on re.search('(?:[!é]+)+\\\\B', s)", async () => {
    assert.deepStrictEqual((await scan('a.py', "import re\nre.search('(?:[!é]+)+\\\\B', s)\n")).hits, ['error']);
  });
});

describe('round 6: constructs the model does not implement in full keep main\'s finding (review d22d30bf)', () => {
  for (const [file, code] of [
    ['a.js', '/^([^\u2019]+)+$/.test(s);\n'],
    ['a.js', '/^([^\u00a0]+)+$/.test(s);\n'],
    ['a.js', '/^([^\\n\u00e9]+)+$/.test(s);\n'],
    ['a.js', '/^([^\u00e9]+)+$/.test(s);\n'],
    ['a.py', "import re\nre.match(r'^([^\u2019]+)+$', s)\n"],
    ['a.js', '/(?:[\\d--5]+)+(?!\\d)/v.test(s);\n'],
    ['a.js', '/(?:[\\w--k]+)+(?!\\w)/v.test(s);\n'],
  ]) {
    it(`errors on ${JSON.stringify(code.trim().split(/\r?\n/).pop())}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
  it('a wide range in a negated class leaves only ASCII: /^([^\\x80-\\uffff]+)+$/ is exponential', async () => {
    const a = analyzeRegex('^([^\\x80-\\uffff]+)+$');
    assert.strictEqual(a.kind, 'exponential');
    assert.strictEqual(a.uncertain, false);
    assert.deepStrictEqual((await scan('a.js', '/^([^\\x80-\\uffff]+)+$/.test(s);\n')).hits, ['error']);
  });
});

// Review 394152fe (round 7): each of these took over 10 s at n=30 in V8 or CPython while head reported nothing.
describe('round 7: only a direct pattern made of allowlisted tokens may be reported below main', () => {
  for (const [file, code] of [
    ['a.py', "import re\nre.match(r'^(?:[0-9U]+)+(?![0-9\\U00000041])', s)\n"],
    ['a.py', "import re\nre.match(r'^(?:[0-9U]+)*(?![0-9\\U00000041])', s)\n"],
    ['a.py', "import re\nre.search(r'(?m)(?:[^\\n\\r]+)+$', s)\n"],
    ['a.py', "import re\nre.search(r'(?m)^(?:[^\\n\\r]+)+$', s)\n"],
    ['a.py', "import re\nre.search(r'(?m)(?:[^\\r\\n]+)+(?:\\r?\\n|$)', s)\n"],
    ['a.js', '/(.+)+(?:[\\n\\r]|$)/.test(s);\n'],
    ['a.js', '/(?:.+)*(?:[\\r\\n]|$)/.test(s);\n'],
    ['a.js', '/^(?:[a-z]+)+(?![a-z\\c])/.test(s);\n'],
    ['a.js', '/^(?:[a-z]+)+(?![a-z]|\\c)/.test(s);\n'],
    ['a.js', '/^(?:[a-z1]+)+(?![a-z\\c1])/.test(s);\n'],
    ['a.js', '/^(?:[a-z_]+)+(?![a-z\\c_])/.test(s);\n'],
    ['a.js', '/(?:[a-z]+)+(?![a-z]|\\c)/.test(s);\n'],
    ['a.js', '/^(?:[a-z]+)*(?![a-z\\c])/.test(s);\n'],
    ['a.js', 'tag`x`.search(/(\\d+)+/);\n'],
    ['a.js', '$String(v).search(/(\\d+)+/);\n'],
    ['a.js', 'obj.String(v).search(/(\\d+)+/);\n'],
    ['a.js', 'const String = make;\nString(v).search(/(\\d+)+/);\n'],
    // mutation M1 (JS \s read as ASCII only) drops this; 34 s at n=30 in V8
    ['a.js', '/(?:[^\\t\\n\\x0b\\x0c\\r ]+)+(?!\\s)/.test(s);\n'],
    // mutation M5 (\p{..} not marked) has no catastrophic case of its own; \p is outside the allowlist
    ['a.js', '/^(?:[a-z]+)+(?!\\p{L})/u.test(s);\n'],
  ]) {
    it(`errors on ${JSON.stringify(code.trim().split(/\r?\n/).pop())}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
  it('CONTROL: allowlisted, used directly, nothing failable after the repeat: quiet', async () => {
    for (const [file, code] of [
      ['a.js', '/(\\d+)+/.test(s);\n'],
      ['a.js', 'new RegExp("^(\\\\d+)+").test(s);\n'],
      ['a.py', "import re\nre.search(r'(?:[0-9]+)+', s)\n"],
    ]) assert.deepStrictEqual((await scan(file, code)).hits, [], code);
  });
  it('the analysis itself reads JS \\s as reaching non-ASCII spaces (kills mutation M1)', () => {
    assert.ok(analyzeRegex('(?:[^\\t\\n\\x0b\\x0c\\r ]+)+(?!\\s)').kind);
  });
  it('a re.* call with a flags argument (not read) keeps main\'s finding', async () => {
    assert.deepStrictEqual((await scan('a.py', "import re\nre.search(r'(?:[0-9]+)+', s, re.I)\n")).hits, ['error']);
  });
});

// Review f12ff098 (round 8): a verdict that found something, even "only" polynomial, is not a proof of safety. Each row
// cost seconds at n=300..3000 in V8 or CPython while head reported nothing.
describe('round 8 H1: a polynomial or incomplete verdict keeps main\'s finding', () => {
  for (const [file, code] of [
    ['a.js', '/\\d*\\.?\\d*e(\\d+)+/.test(s);\n'],
    ['a.js', '/(?:[0-9]+)+|[a-z]*[a-z]*$/.test(s);\n'],
    ['a.js', '/\\w*\\w*\\w*!(\\w+)*/.test(s);\n'],
    ['a.js', '/\\d+\\d+x(\\d+)*/.test(s);\n'],
    ['a.js', '/[ab]*[a]*[b]*c(\\d+)+/.test(s);\n'],
    ['a.js', '/(?:[a-z]+){2}(?:[a-z]+){2}!(\\d+)+/.test(s);\n'],
    ['a.js', '/^(?:[a-z]+){2}(?:[a-z]+){2}!(\\d+)+/.test(s);\n'],
    ['a.js', '/^[a-z]*[a-z]*[a-z]*!(\\w+)+/.test(s);\n'],
    ['a.py', "import re\nre.search(r'[a-z]*[a-z]*[a-z]*!([0-9]+)+', s)\n"],
    ['a.py', "import re\nre.search(r'[0-9]*[0-9]*x([0-9]+)+', s)\n"],
    ['a.js', '/(?:a(?:[a-z]{1,}1|a*?|[0-9]1{1,}a{1,}){2}ab{1,}|x{2})+b(?:\\d+)+/.test(s);\n'],
    ['a.js', '/(?:[a-z]{1,}(?:\\w?|\\w{1,}\\w[a-z]{1,})?)?[a-c]*?\\w{2}([ab]+)+/.test(s);\n'],
  ]) {
    it(`errors on ${JSON.stringify(code.trim().split(/\r?\n/).pop())}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
});

describe('round 8: the flag check and the \\s exclusion each hold at module level (mutations M1, M3b)', () => {
  it('a direct literal under /i keeps main\'s finding', async () => {
    assert.deepStrictEqual((await scan('a.js', '/(\\d+)+/i.test(s);\n')).hits, ['error']);
  });
  it('a direct literal with \\s keeps main\'s finding', async () => {
    assert.deepStrictEqual((await scan('a.js', '/(\\s+)+/.test(s);\n')).hits, ['error']);
  });
});

describe('round 8 known limits made cheap to close: flags through *args, the regex module, a shadowed RegExp', () => {
  for (const [file, code] of [
    ['a.py', "import re\nre.search(r'([a-z]+)+', *args)\n"],
    ['a.py', "import re\nre.search(r'([a-z]+)+', s, **kw)\n"],
    ['a.py', "import regex as re\nre.search(r'([a-z]+)+', s)\n"],
    ['a.js', 'const RegExp = Wrapped;\nnew RegExp("([a-z]+)+").test(s);\n'],
  ]) {
    it(`keeps main's finding: ${JSON.stringify(code.trim())}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
});
