'use strict';

// The judge is handed at most a bounded slice a match: the characters it handles double when the line doubles.
// `work` counts every character handed to a helper, so the number is the same on every machine.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const JUDGE = path.join(__dirname, '..', 'src', 'core', 'live-format-line.js');
const { anyLineLive, work } = require(JUDGE);
const { buildSecretPatterns, VENDOR_SHAPED_TYPES } = require('../src/modules/secrets');
const { CREDENTIAL_PATTERNS, EXTRA_PROVIDER_FORMATS } = require('../src/core/credential-formats');
const { VENDOR_SECRET_PATTERNS } = require('../src/core/ast-dockerfile');

const A = (n) => 'A'.repeat(n);
const DB = `postgres${'://'}`;
const HEAD = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
const END = ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ');
// One synthetic value (so no match ends the line early) that each pattern of each list matches.
const UNITS = {
  db: `${DB}a:b@localhost:5432/d`, 'db real password': `${DB}a:Hx7qPw2mZk9t@localhost:5432/d`, 'db joined': `"${DB}a:b@"+"localhost:5432/d"`,
  'db comma run': `${DB}a:b@localhost/d,${DB}a:b@localhost/d`, pem: HEAD, 'pem pair': `${HEAD}AAAABBBB${END}`,
  ghp: `gh${'p_'}${A(36)}`, gho: `gh${'o_'}${A(36)}`, ghs: `gh${'s_'}${A(36)}`, pat: ['github', 'pat', A(30)].join('_'),
  'sk-': `s${'k-'}${A(40)}`, 'sk-proj': ['sk', 'proj', A(60)].join('-'), 'sk-ant': ['sk', 'ant', `api03-${A(60)}`].join('-'),
  sk_live: ['sk', 'live', A(30)].join('_'), rk_live: ['rk', 'live', A(30)].join('_'), whsec: ['whsec', A(40)].join('_'),
  xoxb: ['xoxb', '1111111111', A(24)].join('-'), npm: ['npm', A(36)].join('_'), sg: ['SG', A(22), A(43)].join('.'),
  pypi: ['pypi', `AgEIcHlwaS5vcmc${A(60)}`].join('-'), akia: `AK${'IA'}${A(16)}`, aiza: `AI${'za'}${A(35)}`, hf: ['hf', A(40)].join('_'),
  groq: ['gsk', A(52)].join('_'), xai: ['xai', A(52)].join('-'), r8: ['r8', A(40)].join('_'), jwt: [`eyJ${A(40)}`, A(40), A(40)].join('.'),
  glpat: ['glpat', A(24)].join('-'), hook: `https://hooks.slack${'.com'}/services/${A(30)}`,
};
// Shapes that only start to match, the classic backtracking cases.
const NEAR = { 'jwt no dot': `eyJ${A(12)}-`, 'jwt dots': `eyJ${A(12)}.`, quotes: `"'+'`, 'open literal': '"   +', heredoc: '<<EOF ', dashes: 'a-', brackets: '{[(' };

function cost(unit, n, rel, sep) {
  work.chars = 0;
  anyLineLive(`const a = ${Array(n).fill(unit).join(sep)}\n`, rel, [1]);
  return work.chars;
}

describe('the live-format judge is linear', () => {
  it('every pattern of every list has a unit that matches it', () => {
    const all = [...buildSecretPatterns().filter((p) => p.type === 'Database URL' || VENDOR_SHAPED_TYPES.has(p.type)).map((p) => [p.type, p.regex]),
      ...[...CREDENTIAL_PATTERNS, ...EXTRA_PROVIDER_FORMATS].filter((p) => p.kind !== 'aws-secret').map((p) => [p.kind, p.re]),
      ...VENDOR_SECRET_PATTERNS.map((p) => [p.name, p.pattern])];
    const text = Object.values(UNITS).join(' \n');
    assert.deepEqual(all.filter(([, re]) => !new RegExp(re.source, re.flags.replace('g', '')).test(text)).map(([name]) => name), []);
  });
  for (const rel of ['src/a.js', 'config.yml', '.env.example']) {
    for (const [layout, sep] of Object.entries({ 'one long line': ' ', 'one a line': '\n' })) {
      it(`${rel}, ${layout}: n, 2n, 4n cost 1, 2, 4`, () => {
        for (const [name, unit] of Object.entries({ ...UNITS, ...NEAR })) {
          const [one, two, four] = [400, 800, 1600].map((n) => cost(unit, n, rel, sep));
          assert.ok(two <= one * 2.2 + 2000 && four <= one * 4.4 + 4000, `${name}: ${one}, ${two}, ${four}`);
          assert.ok(four <= (unit.length + 700) * 1600, `${name}: ${four} characters for 1600 values`);
        }
      });
    }
  }
  it('control: the counter moves, and a live value still answers on a long line', () => {
    assert.ok(cost(UNITS.sk_live, 400, 'src/a.js', ' ') > 400 * 30);
    const live = ['sk', 'live', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY'].join('_');
    assert.equal(anyLineLive(`const a = "${A(30)} ${Array(2000).fill(UNITS.sk_live).join(' ')} ${live}"\n`, 'src/a.js', [1]), true);
    assert.equal(anyLineLive(`const a = "${Array(2000).fill(UNITS.sk_live).join(' ')}"\n`, 'src/a.js', [1]), false);
  });
});
