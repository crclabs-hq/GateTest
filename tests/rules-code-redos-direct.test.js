'use strict';
// PR #8622, review f370fbf5: what counts as a pattern used directly, and the linear shape a drop below main needs.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Redos = require('../src/modules/redos');

async function scan(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdx-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', rel), code);
    const out = { hits: [] };
    await new Redos().run({
      addCheck: (n, p, d = {}) => {
        if (p === false && !d.notChecked && /^redos:(?:nested-quantifier|overlapping-alternation):/.test(n)) out.hits.push(d.severity);
      },
    }, { projectRoot: root });
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}


// Review f370fbf5 (round 9): a RegExp built by a constructor is direct only as the immediate receiver of .test/.exec.
describe('round 9 S: a stored, returned or composed constructor keeps main\'s finding', () => {
  for (const [file, code] of [
    ['a.js', "const DIGITS = new RegExp('(\\\\d+)+');\nconst LINE = new RegExp(DIGITS.source + '$');\nLINE.test(s);\n"],
    ['a.js', 'const WORD = new RegExp("([a-z]+)+");\nconst FULL = new RegExp(`^${WORD.source}$`);\n'],
    ['a.js', "export const ID = RegExp('(\\\\w+)+');\n"],
    ['a.js', 'function make() { return new RegExp("([a-z]+)+"); }\n'],
    ['a.js', 'const RULES = { word: new RegExp("([a-z]+)+") };\n'],
    ['a.js', 'check(new RegExp("([a-z]+)+"), s);\n'],
    ['a.js', 'new RegExp("([a-z]+)+").source;\n'],
    ['a.py', "import re\nWORD = re.compile(r'([a-z]+)+')\n"],
    ['a.py', "import re\nFULL = re.compile(re.compile(r'([a-z]+)+').pattern + '$')\n"],
    ['a.py', "import re\ndef make():\n    return re.compile(r'([a-z]+)+')\n"],
    ['a.py', "import re\nRULES = {'word': re.compile(r'([a-z]+)+')}\n"],
  ]) {
    it(`errors on ${JSON.stringify(code.trim())}`, async () => {
      assert.deepStrictEqual((await scan(file, code)).hits, ['error']);
    });
  }
  it('control: a constructor used in place still drops a linear bare repeat', async () => {
    assert.deepStrictEqual((await scan('a.js', 'new RegExp("([a-z]+)+").test(s);\n')).hits, []);
  });
});

describe('round 9: the linear-shape rule holds (mutations N1 nested group, N2 two quantified atoms)', () => {
  for (const code of ['/((\\d+)+)/.test(s);\n', '/(?:b|(\\d+)+)+/.test(s);\n', '/(a+b+|a+b+)+/.test(s);\n', '/(a*a*|a*a*)+/.test(s);\n']) {
    it(`errors on ${code.trim()}`, async () => {
      assert.deepStrictEqual((await scan('a.js', code)).hits, ['error']);
    });
  }
});
