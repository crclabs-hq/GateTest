'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { nestedQuantifier, overlappingAlternation } = require('../src/core/regex-ambiguity');
const Redos = require('../src/modules/redos');

describe('redos AST: nested quantifiers (item 1)', () => {
  for (const re of ['^(a+)+$', '(a+)+$', '^(\\w+\\s?)*$', '(x+x+)+y', '(.*a)*b', '(?:\\s*,\\s*)*$', '^((a+)b?)+$']) {
    it(`flags /${re}/`, () => assert.ok(nestedQuantifier(re), re));
  }
  for (const re of ['^a+$', '(ab)+', '^(\\d{1,3}\\.){3}\\d{1,3}$', '(a{1,5}){1,5}', '(a{1,5})+', '(ba+)+', '^(\\w+\\s)*$', '(?=(a+))b', 'a++b', '([', '^[\\w.+-]+@[\\w-]+\\.[\\w.]+$']) {
    it(`quiet on /${re}/`, () => assert.ok(!nestedQuantifier(re), re));
  }
});

describe('redos AST: overlapping alternation (item 1)', () => {
  for (const re of ['(a|a)*b', '(a|aa)+$', '(\\d|\\d+)*x', '(abc|abc)+$']) {
    it(`flags /${re}/`, () => assert.ok(overlappingAlternation(re), re));
  }
  // (a|ab)* is linear on V8 (the longer branch's tail cannot continue the loop): quiet since 2026-11-13
  for (const re of ['(a|b)*', '(ab|cd)*', '(?:foo|bar)+', '(a|b)', '(a|ab)*c', '(?:abc|abcd)+$', '(a+)+', '(a|a)*']) {
    it(`quiet on /${re}/`, () => assert.ok(!overlappingAlternation(re), re));
  }
});

describe('redos module end to end (item 1)', () => {
  async function scan(code) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    const checks = [];
    await new Redos().run({ addCheck: (n, p, d) => checks.push({ n, p, ...d }) }, { projectRoot: root });
    fs.rmSync(root, { recursive: true, force: true });
    return checks.filter((c) => c.p === false).map((c) => c.n.split(':')[1]);
  }
  it('flags the textbook cases that used to pass', async () => {
    for (const re of ['/^(a+)+$/', '/(a+)+$/', '/^(\\w+\\s?)*$/', '/(x+x+)+y/']) {
      assert.deepStrictEqual(await scan(`const r = ${re};\n`), ['nested-quantifier'], re);
    }
    assert.deepStrictEqual(await scan('const r = /(a|aa)+$/;\n'), ['overlapping-alternation']);
  });
  it('stays quiet on the safe look-alikes', async () => {
    for (const re of ['/^a+$/', '/(ab)+/', '/^(\\d{1,3}\\.){3}\\d{1,3}$/']) {
      assert.deepStrictEqual(await scan(`const r = ${re};\n`), [], re);
    }
  });
});
