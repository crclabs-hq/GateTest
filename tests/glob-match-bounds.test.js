'use strict';

// DOS-GLOB: hostile pattern text must cost a bounded number of steps, asserted by a
// step counter (not wall-clock), and no source file may turn pattern text into a RegExp.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gm = require('../src/core/glob-match');
const { parseRobots, isAllowed, patternMatches } = require('../src/core/robots-txt');
const ws = require('../src/core/workspaces');

const segBound = (p, n) => (p + 1) * (n + 1) + p + n + 10;

describe('glob-match: bounded by construction (step counts)', () => {
  it('stars: 5 and 50 stars against 250 chars, and the hostile "no match" tail', () => {
    for (const stars of [4, 5, 8, 50]) {
      const pat = `${'a*'.repeat(stars)}b`;
      const name = 'a'.repeat(250);
      const b = gm.newBudget();
      assert.equal(gm.matchSegment(pat, name, b), false);
      assert.ok(b.steps <= segBound(pat.length, name.length), `${stars} stars: ${b.steps} steps`);
    }
  });

  it('question marks: a?*30 + b and 200 `?` against 250 chars', () => {
    const cases = [['a?'.repeat(30) + 'b', 'a'.repeat(250)], ['?'.repeat(200), 'a'.repeat(250)], ['?'.repeat(200), 'a'.repeat(199)]];
    for (const [pat, name] of cases) {
      const b = gm.newBudget();
      gm.matchSegment(pat, name, b);
      assert.ok(b.steps <= segBound(pat.length, name.length), `${pat.length}x${name.length}: ${b.steps} steps`);
    }
    assert.equal(gm.matchSegment('?'.repeat(200), 'a'.repeat(200)), true);
    assert.equal(gm.matchSegment('?'.repeat(200), 'a'.repeat(199)), false);
  });

  it('globstar: "**/" x8 and x200 against a 40-segment path, then a match', () => {
    const p40 = Array.from({ length: 40 }, (_, i) => `d${i}`).join('/');
    for (const n of [8, 200]) {
      const pat = `${'**/'.repeat(n)}z`;
      const b = gm.newBudget();
      assert.equal(gm.matchPath(pat, p40, b), false);
      const segs = n + 1;
      assert.ok(b.steps <= (pat.length + 1) * (p40.length + 1) + segs * 41 * 3 + 100, `x${n}: ${b.steps} steps`);
    }
    assert.equal(gm.matchPath(`${'**/'.repeat(8)}z`, `${p40}/z`), true);
  });

  it('a 4,096-char name against a starry pattern, and over-cap inputs are refused and flagged', () => {
    const name = 'a'.repeat(4096);
    const pat = `${'a*'.repeat(50)}b`;
    const b = gm.newBudget();
    assert.equal(gm.matchSegment(pat, name, b), false);
    assert.ok(b.steps <= segBound(pat.length, name.length), `${b.steps} steps`);
    assert.equal(b.capped, false);
    const over = gm.newBudget();
    assert.equal(gm.matchSegment('a*', 'a'.repeat(4097), over), false);
    assert.equal(over.capped, true);
    const pover = gm.newBudget();
    assert.equal(gm.matchPath('a'.repeat(1025), 'a', pover), false);
    assert.equal(pover.capped, true);
    const pathOver = gm.newBudget();
    assert.equal(gm.matchPath('a/*', `a/${'b'.repeat(8192)}`, pathOver), false);
    assert.equal(pathOver.capped, true);
  });

  it('control: the same matcher still finds real matches next to the hostile shapes', () => {
    assert.equal(gm.matchSegment('a*a*a*a*b', `${'a'.repeat(250)}b`), true);
    assert.equal(gm.matchPath('a/**/z', 'a/b/c/z'), true);
  });
});

describe('robots: bounded by construction', () => {
  it('3, 4, 8 and 200 stars against 2,000 and 8,000 char paths', () => {
    for (const [stars, plen] of [[3, 2000], [4, 2000], [8, 2000], [200, 8000]]) {
      const rule = `/${'a*'.repeat(stars)}b`;
      const target = `/${'a'.repeat(plen)}`;
      const b = gm.newBudget();
      assert.equal(patternMatches(rule, target, b), false);
      assert.ok(b.steps <= segBound(rule.length, target.length), `${stars} stars x ${plen}: ${b.steps} steps`);
      assert.equal(b.capped, false);
    }
  });

  it('parseRobots + isAllowed with a hostile Disallow: allowed (nothing matches), within the step bound', () => {
    const rule = `/${'a*'.repeat(8)}b`;
    const parsed = parseRobots(`User-agent: *\nDisallow: ${rule}\n`);
    const target = `/${'a'.repeat(2000)}`;
    const b = gm.newBudget();
    assert.equal(isAllowed(parsed, 'GateTest', target, b), true);
    assert.ok(b.steps <= segBound(rule.length, target.length), `${b.steps}`);
    // control: the same rule blocks a path it really matches
    assert.equal(isAllowed(parsed, 'GateTest', `${target}b`), false);
  });

  it('caps: an over-long wildcard rule is ignored and flagged; a plain long prefix still blocks', () => {
    const b = gm.newBudget();
    assert.equal(patternMatches(`/${'a*'.repeat(600)}b`, '/aaab', b), false);
    assert.equal(b.capped, true);
    const longPrefix = `/${'x'.repeat(3000)}`;
    const b2 = gm.newBudget();
    assert.equal(patternMatches(longPrefix, `${longPrefix}/deeper`, b2), true);
    assert.equal(b2.capped, false);
    // a too-long path: DOS-GLOB-2 made this uniform. Neither an unanchored nor an anchored wildcard rule is
    // evaluated (no truncation); the budget says capped + 'path-too-long' and isAllowed fails closed on a Disallow.
    const huge = `/a/${'b'.repeat(9000)}`;
    const b3 = gm.newBudget();
    assert.equal(patternMatches('/a/*', huge, b3), false);
    assert.equal(b3.capped, true);
    assert.equal(b3.reason, 'path-too-long');
    const b4 = gm.newBudget();
    assert.equal(patternMatches('/a/*$', huge, b4), false);
    assert.equal(b4.capped, true);
  });
});

describe('workspaces: hostile globs through listWorkspacePackages', () => {
  it('a starry package.json workspace glob over a 250-char directory name completes and still finds real members', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dosglob-'));
    try {
      const mk = (rel, pkg) => { fs.mkdirSync(path.join(tmp, rel), { recursive: true }); if (pkg) fs.writeFileSync(path.join(tmp, rel, 'package.json'), JSON.stringify(pkg)); };
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ workspaces: ['a*a*a*a*a*a*a*a*b', 'packages/*', `!${'**/'.repeat(8)}z`] }));
      mk('a'.repeat(250), { name: 'decoy' });
      mk('packages/real', { name: 'real' });
      const members = ws.listWorkspacePackages(tmp);
      assert.deepEqual(members.map((m) => m.rel), ['packages/real']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('`?` in a workspace glob selects directories (it used to be a literal directory name)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dosglob-q-'));
    try {
      for (const d of ['pkg1', 'pkg2', 'pkg10']) {
        fs.mkdirSync(path.join(tmp, d));
        fs.writeFileSync(path.join(tmp, d, 'package.json'), JSON.stringify({ name: d }));
      }
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ workspaces: ['pkg?'] }));
      assert.deepEqual(ws.listWorkspacePackages(tmp).map((m) => m.rel), ['pkg1', 'pkg2']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('invariant: pattern text never becomes a RegExp', () => {
  it('glob-match.js, workspaces.js and robots-txt.js contain no `RegExp(` constructor call', () => {
    for (const f of ['glob-match.js', 'workspaces.js', 'robots-txt.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', f), 'utf8')
        .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
      assert.equal(/\bRegExp\s*\(/.test(src), false, `${f} builds a RegExp`);
    }
  });
});
