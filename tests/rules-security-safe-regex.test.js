'use strict';
// A scanned repository's regex is NEVER handed to the JavaScript regex engine:
// src/core/safe-regex-parse.js + safe-regex-match.js parse it strictly and run it
// as an NFA (linear, no backtracking). Correctness of that matcher is the risk,
// so it is proven differentially against the real engine on patterns OUR
// generator made (small enough that the real engine cannot hang).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { HANG_GUARD_MS } = require('./helpers/growth-guard');
const { compileRegex } = require('../src/core/safe-regex-match');
const { regexGuards, hasUnverifiableRegex, TRAVERSAL_PROBES, KEY_PROBES, KEY_PROBES_DEEP, ABSOLUTE_PROBES } = require('../src/core/guard-proofs');
const SecurityModule = require('../src/modules/security');
const hostile = require('./helpers/rules-security-cases/corpus/hostile-regexes');

const same = (source, flags, inputs) => {
  const ours = compileRegex(source, flags);
  assert.ok(ours, `should be supported: /${source}/${flags}`);
  const real = new RegExp(source, flags);
  for (const s of inputs) assert.strictEqual(ours.test(s), real.test(s), `/${source}/${flags} on ${JSON.stringify(s)}`);
};

/** Run `fn` with a RegExp that THROWS if any of `sources` is constructed: a mutation that hands a repo pattern to the engine fails here, at once. */
function withEngineGuard(sources, fn) {
  const Original = RegExp;
  const banned = new Set(sources);
  const spy = new Proxy(Original, {
    construct(target, args, newTarget) {
      if (banned.has(String(args[0]))) throw new Error(`the repo pattern reached the regex engine: ${String(args[0]).slice(0, 40)}`);
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      if (banned.has(String(args[0]))) throw new Error(`the repo pattern reached the regex engine: ${String(args[0]).slice(0, 40)}`);
      return target(...args);
    },
  });
  try {
    globalThis.RegExp = spy;
    return fn();
  } finally {
    globalThis.RegExp = Original;
  }
}

describe('the real regex engine never sees a repository pattern (sentinel, runs first and fast)', () => {
  it('judging a guard constructs no RegExp from the literal', () => {
    withEngineGuard(['^[\\w-]+$', '^(a+)+$', ...hostile], () => {
      assert.strictEqual(regexGuards('!/^[\\w-]+$/.test(x)', TRAVERSAL_PROBES), true);
      assert.strictEqual(regexGuards('!/^(a+)+$/.test(x)', TRAVERSAL_PROBES), true);
    });
  });
});

describe('fixed vectors: every class and flag edge case agrees with the real engine', () => {
  it('classes', () => {
    same('^[]$', '', ['', 'a']);
    same('^[^]$', '', ['', 'a', '\n', 'ab']);
    same('^[\\]]$', '', [']', 'a']);
    same('^[a\\-z]+$', '', ['a-z', 'b', 'a-', '-']);
    same('^[\\w-]+$', '', ['a-b_9', 'a.b', '-', '']);
    same('^[^\\s/]+$', '', ['abc', 'a b', 'a/b', '\t']);
    same('^[-a]+$', '', ['-a-', 'b']);
    same('^[a-]+$', '', ['a-a', 'b']);
    same('^[a-c0-9_]{2,4}$', '', ['ab', 'a9_c', 'abc1d', 'x']);
    same('^[\\d\\W]+$', '', ['1', '!', 'a', '1!']);
  });
  it('escapes, quantifiers and anchors', () => {
    same('^\\/\\.\\.$', '', ['/..', '/x.', 'a/..']);
    same('^a{0}b$', '', ['b', 'ab']);
    same('^a{2,}$', '', ['a', 'aa', 'aaaaa']);
    same('^a{2,3}$', '', ['a', 'aa', 'aaa', 'aaaa']);
    same('^a{2}$', '', ['a', 'aa', 'aaa']);
    same('^(?:ab|cd)+$', '', ['ab', 'abcd', 'abc', '']);
    same('^(a|b)*c?$', '', ['', 'abab', 'abc', 'abcc']);
    same('^\\x41\\u0042\\t$', '', ['AB\t', 'ab\t']);
    same('^a$|^b$', '', ['a', 'b', 'ab', '']);
    same('a$', '', ['ba', 'ab', 'a\n']);
    same('^a', '', ['ab', 'ba']);
    same('b', '', ['abc', 'ac']);
    same('^a*?b$', '', ['aab', 'b', 'aa']);
  });
  it('flags i and s; $ matches only at the very end; m is not supported', () => {
    same('^[a-c]+$', 'i', ['ABC', 'abC', 'abd']);
    same('^[^a-c]+$', 'i', ['ABC', 'xyz', 'XYZ']);
    same('^\\w+$', 'i', ['AbC_9']);
    same('^a.b$', '', ['a\nb', 'axb', 'a\rb']);
    same('^a.b$', 's', ['a\nb', 'axb', 'a\rb', 'a b']);
    same('^.$', 'u', ['\u{1F600}', 'a']);
    assert.strictEqual(compileRegex('^a$', 'm'), null);
    assert.strictEqual(compileRegex('^a$', 'd'), null);
    assert.ok(compileRegex('^a$', 'g'));
  });
  it('everything unsupported is "not verifiable" (null), never guessed', () => {
    for (const bad of ['^(a)\\1$', '^(?=a)a$', '^(?!a)a$', '^(?<=a)a$', '^(?<n>a)$', '^a\\b$', '^\\p{L}$', '^a{1,2$', '^a]$', '^a}$', '^{$',
      '^(a$', '^a)$', '^*a$', '^a**$', '^a{2}{3}$', '^[a-\\d]$', '^[b-a]$', '^\\q$', '^\\xZZ$', '^\\u12$', '', '^a\\']) {
      assert.strictEqual(compileRegex(bad), null, bad);
    }
    assert.strictEqual(compileRegex('^a$'.repeat(100)), null, 'over 200 characters');
    assert.strictEqual(compileRegex('^(?:a{1000}){1000}$'), null, 'over 2,000 states');
  });
  it('a long input is refused, not simulated', () => {
    assert.strictEqual(compileRegex('^a*$').test('a'.repeat(1001)), null);
  });
});

// A tiny seeded generator over the supported grammar. Small enough (<= 12 atoms,
// counts <= 4, at most 3 unbounded quantifiers, none inside a quantified group)
// that the REAL engine cannot hang on a string of this length.
describe('differential: 6,000 generated patterns, our matcher vs the real engine', () => {
  let seed = 0x1badb002;
  const rnd = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const pick = (a) => a[rnd(a.length)];
  const LITERALS = ['a', 'b', 'c', 'x', '_', '0', '1', 'A'];
  const ESCAPES = ['\\d', '\\w', '\\s', '\\D', '\\W', '\\S', '\\.', '\\/', '\\-', '\\t', '\\n'];
  const CLASS_ITEMS = ['a-c', '0-9', 'A-C', 'x-z', 'a', '_', '.', '/', '\\-', '\\d', '\\w', '\\s', '\\D', '\\W', '\\.', '\\]', '\\\\'];
  const EDGE_CLASSES = ['[]', '[^]', '[\\]]', '[\\w-]', '[-a]', '[a-]', '[^\\s/]', '[a\\-z]'];
  const state = { unbounded: 0, atoms: 0 };

  const cls = () => {
    if (rnd(8) === 0) return pick(EDGE_CLASSES);
    const items = Array.from({ length: 1 + rnd(3) }, () => pick(CLASS_ITEMS));
    return `[${rnd(4) === 0 ? '^' : ''}${items.join('')}]`;
  };
  const quant = (inLoop) => {
    const r = rnd(12);
    if (r < 6) return '';
    if (r === 6) return '?';
    if (r === 7 && state.unbounded < 3 && !inLoop) { state.unbounded++; return '*'; }
    if (r === 8 && state.unbounded < 3 && !inLoop) { state.unbounded++; return '+'; }
    if (r === 9) return `{${rnd(3)}}`;
    if (r === 10) return `{${rnd(2)},${2 + rnd(3)}}`;
    return rnd(2) ? '??' : '{1,2}';
  };
  const atom = (depth, inLoop) => {
    state.atoms++;
    const r = rnd(10);
    if (r < 3) return pick(LITERALS);
    if (r < 5) return pick(ESCAPES);
    if (r === 5) return '.';
    if (r < 8) return cls();
    if (depth < 2 && state.atoms < 10) {
      const q = quant(inLoop);
      const loops = q === '*' || q === '+';
      const alts = Array.from({ length: 1 + rnd(3) }, () => seq(depth + 1, inLoop || loops, 1 + rnd(3)));
      return `(${rnd(2) ? '?:' : ''}${alts.join('|')})${q}`;
    }
    return pick(LITERALS);
  };
  const seq = (depth, inLoop, n) => {
    let out = '';
    for (let i = 0; i < n && state.atoms < 12; i++) {
      const a = atom(depth, inLoop);
      out += a.endsWith(')') && /\)[*+?{]|\)$/.test(a) && a.startsWith('(') && /\)(?:[*+?]|\{[\d,]+\}|\?\?)?$/.test(a) ? a : a + quant(inLoop);
    }
    return out;
  };
  const pattern = () => {
    state.unbounded = 0; state.atoms = 0;
    const body = seq(0, false, 1 + rnd(6));
    const alt = rnd(6) === 0 ? `|${seq(0, false, 1 + rnd(2))}` : '';
    return `${rnd(3) ? '^' : ''}${body}${alt}${rnd(3) ? '$' : ''}`;
  };
  // Strings reach beyond ASCII (long s, Kelvin sign, e-acute, an astral character, NBSP); PATTERNS stay ASCII.
  const ALPHABET = ['a', 'b', 'c', 'x', 'A', 'B', '0', '1', '_', '-', '.', '/', ' ', '\n', '\t', 'z', '9', ']', '\\', 's', 'S', 'k', 'K', '\u017f', '\u212a', '\u00e9', '\u{1F600}', '\u00a0'];
  const str = () => Array.from({ length: rnd(15) }, () => pick(ALPHABET)).join('');

  it('agrees on every generated pattern x 20 random strings + the module probes', () => {
    const probes = [...TRAVERSAL_PROBES, ...KEY_PROBES_DEEP, ...ABSOLUTE_PROBES];
    let patterns = 0;
    let compared = 0;
    for (let tries = 0; patterns < 6000 && tries < 20000; tries++) {
      const source = pattern();
      const flags = pick(['', '', 'i', 's', 'is', 'u', 'su']);
      let real;
      try { real = new RegExp(source, flags); } catch { continue; } // the generator made something JS rejects: skip
      const ours = compileRegex(source, flags);
      assert.ok(ours, `generated /${source}/${flags} should be supported`);
      patterns++;
      for (const s of [...Array.from({ length: 20 }, str), ...probes]) {
        compared++;
        assert.strictEqual(ours.test(s), real.test(s), `/${source}/${flags} on ${JSON.stringify(s)}`);
      }
    }
    assert.ok(patterns >= 6000, `only ${patterns} patterns compared`);
    assert.ok(compared >= 6000 * 20);
  });
});

describe('hostile patterns: simulated or not verifiable, never executed, always fast', () => {
  const literal = (source) => `if (!/${source}/.test(req.body.key)) { return; }`;
  it('every one compiles or is refused at once, and judging it on every probe set never hangs (CPU time, hang guard not a ceiling)', () => withEngineGuard(hostile, () => {
    for (const source of hostile) {
      const t = process.cpuUsage();
      compileRegex(source);
      regexGuards(literal(source), [...TRAVERSAL_PROBES, ...KEY_PROBES_DEEP, ...ABSOLUTE_PROBES]);
      const used = process.cpuUsage(t);
      assert.ok((used.user + used.system) / 1000 < HANG_GUARD_MS, `${source.slice(0, 40)} took ${(used.user + used.system) / 1000} ms`);
    }
  }));
  it('the MODULE run on each (a path guard and a key guard) never hangs, fires or judges correctly, and never constructs the repo pattern', () => {
    const root = makeTempDir('gt-hostile-');
    try {
      withEngineGuard(hostile, () => {
      for (const source of hostile) {
        const body = `app.get('/f', (req, res) => {\n  if (!/${source}/.test(req.query.name)) { return; }\n  fs.readFile('/d/' + req.query.name, cb);\n});\n`;
        fs.writeFileSync(path.join(root, 'a.js'), body);
        const checks = [];
        const sink = { addCheck(n, p, m) { checks.push({ n, p, ...m }); } };
        const t = process.cpuUsage();
        new SecurityModule()._checkPathTraversal(root, sink);
        const used = process.cpuUsage(t);
        assert.ok((used.user + used.system) / 1000 < HANG_GUARD_MS, `${source.slice(0, 40)} used ${(used.user + used.system) / 1000} ms CPU`);
        const fired = checks.filter((c) => !c.p).length === 1;
        const matcher = compileRegex(source);
        const guard = regexGuards(`!/${source}/.test(x)`, TRAVERSAL_PROBES);
        if (matcher === null) {
          assert.ok(fired && checks.some((c) => /too complex to verify/.test(c.message || '')), `unverifiable must fire and say so: ${source.slice(0, 40)}`);
          assert.ok(hasUnverifiableRegex(`!/${source}/.test(x)`));
        } else {
          assert.strictEqual(!fired, guard, `judged on the probes like any guard: ${source.slice(0, 40)}`);
        }
      }
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('invariant: the only consumer of a repository pattern is the matcher', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  it('guard-proofs.js hands regex literals to compileRegex only', () => {
    const src = read('src/core/guard-proofs.js');
    assert.ok(/compileRegex\(/.test(src));
    assert.ok(!/new RegExp\(\s*(?:source|m\[1\]|literal)/.test(src), 'a literal is constructed as a RegExp');
    assert.ok(!/\brx\s*\.\s*(?:test|exec)\b/.test(src));
  });
  it('the matcher never constructs or calls a RegExp on the pattern text', () => {
    for (const rel of ['src/core/safe-regex-match.js', 'src/core/safe-regex-parse.js']) {
      const code = read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      assert.ok(!/new RegExp\(/.test(code), rel);
      assert.ok(!/\.(?:match|replace|search|split)\(\s*src/.test(code), rel);
    }
  });
});
