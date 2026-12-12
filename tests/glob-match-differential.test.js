'use strict';

// DOS-GLOB: the linear matcher (src/core/glob-match.js) must agree with the regex
// implementations it replaced on every input where those were safe and correct.
// The old functions live HERE, as references only; the product no longer builds
// a RegExp from pattern text. Every disagreement is an intended fix, listed below.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { matchPath, matchSegment, normalizeGlob, compileGlob } = require('../src/core/glob-match');
const { patternMatches } = require('../src/core/robots-txt');
const { globToRegExp } = require('../src/core/workspaces');

// ---- the old implementations, verbatim, as references --------------------
function oldGlobToRegExp(glob) {
  const src = glob
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .split('/')
    .map((seg, i, all) => {
      // gitignore semantics (GT-C.25): a non-last `**` is zero or more directories; a last one, one or more.
      if (seg === '**') return i < all.length - 1 ? '(?:[^/]+/)*' : '(?:[^/]+/)*[^/]+';
      return seg
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*') + (i < all.length - 1 ? '/' : '');
    })
    .join('');
  return new RegExp(`^${src}$`);
}

// Old robots matcher without the percent-encoding step (inputs below carry no `%`
// and are ASCII, where that step is the identity; the encoding cases are a fixed table).
function oldRobots(pattern, path) {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
const pick = (r, str) => str[Math.floor(r() * str.length)];

function randSeg(r, alphabet, maxLen) {
  let out = '';
  const n = Math.floor(r() * (maxLen + 1));
  for (let i = 0; i < n; i += 1) out += pick(r, alphabet);
  return out;
}

describe('glob-match: differential against the old globToRegExp', () => {
  it('3,000 seeded safe cases (<= 2 wildcard characters, names <= 12 chars) agree exactly', () => {
    const r = rng(20261113);
    let compared = 0;
    let matches = 0;
    for (let i = 0; i < 3000; i += 1) {
      let stars = 0;
      const segs = [];
      const nSeg = 1 + Math.floor(r() * 3);
      for (let k = 0; k < nSeg; k += 1) {
        if (r() < 0.2) { segs.push('**'); continue; }
        let seg = '';
        const len = Math.floor(r() * 4);
        for (let c = 0; c < len; c += 1) {
          if (stars < 2 && r() < 0.25) { seg += '*'; stars += 1; } else seg += pick(r, 'ab.-');
        }
        segs.push(seg === '' && r() < 0.7 ? 'a' : seg);
      }
      const glob = segs.join('/');
      const old = oldGlobToRegExp(glob);
      const norm = normalizeGlob(glob);
      for (let t = 0; t < 4; t += 1) {
        const nameSegs = [];
        const n = 1 + Math.floor(r() * 4);
        for (let k = 0; k < n; k += 1) nameSegs.push(randSeg(r, 'ab.-', 3));
        const name = nameSegs.join('/');
        if (name.length > 12) continue;
        const want = old.test(name);
        assert.equal(matchPath(norm, name), want, `glob ${JSON.stringify(glob)} name ${JSON.stringify(name)}`);
        assert.equal(globToRegExp(glob).test(name), want, `wrapper: ${JSON.stringify(glob)} ${JSON.stringify(name)}`);
        compared += 1;
        if (want) matches += 1;
      }
    }
    assert.ok(compared >= 3000, `compared ${compared}`);
    assert.ok(matches > 200, `the random cases must include real matches (got ${matches})`);
  });

  it('real workspace globs: same answers as the old matcher', () => {
    const table = [
      ['packages/*', ['packages/a', 'packages/a/b', 'packages', 'apps/a', 'packages/@scope']],
      ['apps/**', ['apps/a', 'apps/a/b/c', 'apps']],
      ['packages/private-*', ['packages/private-x', 'packages/private-', 'packages/public-x']],
      ['**/dist-*', ['a/dist-x', 'a/b/dist-x', 'dist-x', 'a/xdist-x']],
      ['tools/*/pkg', ['tools/a/pkg', 'tools/a/b/pkg', 'tools/pkg']],
      ['packages/@scope/*', ['packages/@scope/a', 'packages/@scope', 'packages/@other/a']],
      ['libs/**/package', ['libs/a/package', 'libs/a/b/package', 'libs/package']],
      ['examples/.*/*', ['examples/.x/y', 'examples/x/y']],
      ['./www/', ['www', 'www/x']],
      ['packages\\core', ['packages/core', 'packages/corex']],
      ['pkg[1]', ['pkg[1]', 'pkg1']],
      ['{a,b}', ['{a,b}', 'a']],
      ['a.b', ['a.b', 'axb']],
    ];
    for (const [glob, names] of table) {
      const old = oldGlobToRegExp(glob);
      for (const name of names) {
        assert.equal(matchPath(normalizeGlob(glob), name), old.test(name), `${glob} vs ${name}`);
      }
    }
  });

  it('INTENDED FIX: `?` is exactly one non-slash character, not a regex quantifier', () => {
    // Each row: [glob, name, old answer (the bug), new answer].
    const intended = [
      ['a?', 'a', true, false], // old: `a?` = optional a, matched the bare name
      ['a?', 'ab', false, true], // old: could not match "ab"
      ['a?', '', true, false],
      ['pkg-?', 'pkg-', true, false],
      ['pkg-?', 'pkg-1', false, true],
      ['a?c', 'ac', true, false],
      ['a?c', 'abc', false, true],
      ['a?', 'a/', false, false], // `?` never matches `/`
    ];
    for (const [glob, name, was, now] of intended) {
      assert.equal(oldGlobToRegExp(glob).test(name), was, `old ${glob} ${name}`);
      assert.equal(matchPath(glob, name), now, `new ${glob} ${name}`);
    }
    // The old matcher THREW for a leading `?` (a SyntaxError that aborted workspace discovery).
    assert.throws(() => oldGlobToRegExp('?x'), SyntaxError);
    assert.equal(matchPath('?x', 'ax'), true);
    assert.equal(matchPath('?x', 'x'), false);
  });

  it('`?` agrees with the old matcher when `?` is read as `[^/]` (the intended semantics), 1,000 cases', () => {
    const r = rng(77);
    for (let i = 0; i < 1000; i += 1) {
      let glob = '';
      const len = 1 + Math.floor(r() * 5);
      let wild = 0;
      for (let c = 0; c < len; c += 1) {
        if (wild < 2 && r() < 0.3) { glob += pick(r, '?*'); wild += 1; } else glob += pick(r, 'ab.');
      }
      const name = randSeg(r, 'ab.', 6);
      // The reference: the old translation with `?` read as one non-slash character.
      const want = new RegExp(`^${glob.split('').map((ch) => (ch === '?' ? '[^/]' : ch === '*' ? '[^/]*' : ch.replace(/[.]/g, '\\.'))).join('')}$`).test(name);
      assert.equal(matchSegment(glob, name), want, `${glob} vs ${name}`);
    }
  });

  it('INTENDED DECISION (GT-C.25, gitignore): a non-last `**` is zero or more directories, a last one is one or more', () => {
    assert.equal(oldGlobToRegExp('a/**/b').test('a/b'), true);
    assert.equal(matchPath('a/**/b', 'a/b'), true);
    assert.equal(matchPath('a/**/b', 'a/x/y/b'), true);
    assert.equal(matchPath('a/**', 'a'), false);
    assert.equal(matchPath('a/**', 'a/x'), true);
    assert.equal(matchPath('a**/b', 'a/x/b'), false, 'a**/b is not a globstar');
    assert.equal(matchPath('a/**/b', 'a/b', undefined, { globstarMin: 1 }), false, 'the legacy option still reads one-or-more');
  });

  it('a compiled glob is not a RegExp and an over-long glob matches nothing, flagged', () => {
    const c = compileGlob('a/*');
    assert.equal(c instanceof RegExp, false);
    assert.equal(c.test('a/b'), true);
    const big = compileGlob('a'.repeat(1025));
    assert.equal(big.capped, true);
    assert.equal(big.test('a'.repeat(1025)), false);
  });
});

describe('glob-match: differential against the old robots patternMatches', () => {
  it('3,000 seeded safe cases agree exactly (the `?` of robots is a literal, as before)', () => {
    const r = rng(9309);
    let compared = 0;
    let matches = 0;
    for (let i = 0; i < 3000; i += 1) {
      let stars = 0;
      let pattern = '/';
      const len = Math.floor(r() * 6);
      for (let c = 0; c < len; c += 1) {
        if (stars < 2 && r() < 0.25) { pattern += '*'; stars += 1; } else pattern += pick(r, 'ab/.?');
      }
      if (r() < 0.3) pattern += '$';
      for (let t = 0; t < 3; t += 1) {
        const p = `/${randSeg(r, 'ab/.?', 11)}`;
        const want = oldRobots(pattern, p);
        assert.equal(patternMatches(pattern, p), want, `rule ${JSON.stringify(pattern)} path ${JSON.stringify(p)}`);
        compared += 1;
        if (want) matches += 1;
      }
    }
    assert.ok(compared >= 3000);
    assert.ok(matches > 300, `must include real matches (got ${matches})`);
  });

  it('real robots rules: same answers as the old matcher', () => {
    const rules = ['/', '/*.pdf$', '/private/', '/a*b', '/*?session=', '/$', '/fish*', '/*.php', '/x$', '/a$b'];
    const paths = ['/', '/a.pdf', '/a.pdf?x=1', '/private/x', '/private', '/ab', '/a/zb', '/p?session=1', '/x', '/xy', '/fish', '/fishy/z', '/a.php', '/a$b'];
    for (const rule of rules) {
      for (const p of paths) assert.equal(patternMatches(rule, p), oldRobots(rule, p), `${rule} vs ${p}`);
    }
  });

  it('percent-encoding is still normalised before matching (RFC 9309 2.2.2)', () => {
    assert.equal(patternMatches('/~foo', '/%7Efoo'), true);
    assert.equal(patternMatches('/%7efoo', '/~foo'), true);
    assert.equal(patternMatches('/é', '/%C3%A9'), true);
    assert.equal(patternMatches('/a%2fb', '/a%2Fb'), true);
    assert.equal(patternMatches('/a%2fb', '/a/b'), false);
  });

  it('an empty rule body is a prefix of everything (isAllowed skips the empty rule before calling)', () => {
    assert.equal(patternMatches('', '/anything'), oldRobots('', '/anything'));
  });

  it('INTENDED DECISION: `*` still does not cross a raw newline, as `.` did', () => {
    assert.equal(oldRobots('/a*b$', '/a\nb'), false);
    assert.equal(patternMatches('/a*b$', '/a\nb'), false);
    assert.equal(patternMatches('/a*b$', '/a/b'), true);
  });
});
