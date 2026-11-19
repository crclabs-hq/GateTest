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

describe('redos module: flags written as escapes, unknown flags, bounded-repeat threshold (round 4)', () => {
  async function findings(code) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-r4-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    const out = [];
    await new Redos().run({ addCheck: (n, p, d = {}) => { if (p === false && n.startsWith('redos:') && !n.includes('greedy')) out.push(`${d.severity}:${d.message}`); } }, { projectRoot: root });
    fs.rmSync(root, { recursive: true, force: true });
    return out;
  }

  it('a case-insensitive literal written as an escape is folded: \\x41, \\u0041, \\u{41} under iu, plain A under iu', async () => {
    for (const re of ['/(a+)+\\x41/i', '/(a+)+\\u0041/i', '/(a+)+\\u{41}/iu', '/(a+)+A/iu', '/(a+)+A/i']) assert.deepStrictEqual(await findings(`const r = ${re};\n`), [], re);
    for (const re of ['/(a+)+\\x41/', '/(a+)+\\u{41}/u', '/(a+)+A/u', '/(a+)+A/', '/(a+)+\\cA/i']) {
      const f = await findings(`const r = ${re};\n`);
      assert.strictEqual(f.length, 1, re);
      assert.match(f[0], /^error:/, re);
    }
  });

  it('constant flags are folded: new RegExp(src, "g" + "i") is quiet, a bare new RegExp(src) is an error', async () => {
    assert.deepStrictEqual(await findings("const r = new RegExp('(a+)+A', 'g' + 'i');\n"), []);
    assert.deepStrictEqual(await findings("const r = new RegExp('(a+)+A', 'i');\n"), []);
    assert.match((await findings("const r = new RegExp('(a+)+A');\n"))[0], /^error:/);
  });

  it('unknown flags: a verdict that depends on a flag is a conditional WARNING, one that does not is reported as today', async () => {
    const dependent = await findings("const r = new RegExp('(a+)+A', flags);\n");
    assert.strictEqual(dependent.length, 1);
    assert.match(dependent[0], /^warning:.*exponential unless the runtime flags include i/);
    assert.match((await findings("const r = new RegExp('(a+)+A', opts.flags || 'i');\n"))[0], /^warning:.*unless the runtime flags include i/);
    assert.match((await findings("const r = new RegExp('(a+)+$', flags);\n"))[0], /^error:.*catastrophic/);
  });

  it('a bounded outer repeat is reported from degree 3, not at degree 2', async () => {
    assert.deepStrictEqual(await findings('const r = /(a+){1,2}b/;\n'), []);
    const f = await findings('const r = /(a+){1,3}b/;\n');
    assert.strictEqual(f.length, 1);
    assert.match(f[0], /^warning:.*degree 3/);
    assert.match((await findings('const r = /(a+){1,5}b/;\n'))[0], /degree 5/);
  });

  it('legacy octal escapes: \\101 is A in non-u mode; in u/v mode a back-reference with no such group is NOT CHECKED', async () => {
    const { analyzeRegex } = require('../src/core/regex-ambiguity');
    assert.strictEqual(analyzeRegex('(a+)+\\101', '').kind, 'exponential');
    assert.strictEqual(analyzeRegex('(a+)+\\101', 'i').kind, null);
    assert.strictEqual(analyzeRegex('(a+)+\\1', '').kind, null); // a real back-reference
    const u = analyzeRegex('(a+)+\\101', 'u');
    assert.strictEqual(u.unknown, true);
    assert.strictEqual(u.reason, 'syntax');
    assert.strictEqual(u.kind, null);
  });
});

