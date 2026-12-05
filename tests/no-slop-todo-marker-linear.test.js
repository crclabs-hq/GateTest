/**
 * noSlop `todo-marker`: the decision per marker candidate costs the size of the
 * run it looks at, not the length of the line before it, and answers exactly as
 * the original per-match prefix scans did.
 *
 * Part 1 keeps the ORIGINAL decision functions verbatim as the oracle and compares
 * them with the shipped ones at every position of a hand list and 20,000 seeded
 * random lines. Part 2 is the linearity control: one-megabyte single lines.
 * Fixture marker words are built by concatenation so this file never trips the
 * banned-line gate itself.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { HANG_GUARD_MS } = require('./helpers/growth-guard');
const { markerIn, endsWithOpener } = require('../src/modules/no-slop-code');
const { isSanctionedTodo } = require('../src/modules/no-slop-lex');

const TODO = 'TO' + 'DO';
const FIXME = 'FIX' + 'ME';
const HACK = 'HA' + 'CK';
const XXX = 'XX' + 'X';

// ── the oracle: the original code, verbatim ─────────────────────────
const WORD_RE = /(?<![\w\-/.'"`])(?:TODO|FIXME|XXX|HACK)(?![\w\-/'"`])/g;
const LATER_RE = /\b[Ii]mplement(?:ed)?\s+later\b/;
const OPENER_RE = /(?<![`'"\w])(?:\/\/+|\/\*+|#+)\s*$|^\s*\*+\s*$/;
const TAGGED_RE = /^(?::|\((?!["'`)]))/;
const WORD_LIST_RE = /^\s*[/|,]\s*(?:TODO|FIXME|XXX|HACK)\b/;
const OWNED_ELSEWHERE_RE = /^(?:TODO|FIXME):?\s*implement\b/i;
const inBacktickSpan = (line, index) => (line.slice(0, index).match(/`/g) || []).length % 2 === 1;
function oldMarkerIn(line) {
  const re = new RegExp(WORD_RE.source, 'g');
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (inBacktickSpan(line, m.index) || isSanctionedTodo(line, m.index, m[0].length)) continue;
    const rest = line.slice(m.index + m[0].length);
    if (OWNED_ELSEWHERE_RE.test(line.slice(m.index)) || WORD_LIST_RE.test(rest)) continue;
    if (OPENER_RE.test(line.slice(0, m.index)) || TAGGED_RE.test(rest)) return { word: m[0], index: m.index };
  }
  const later = LATER_RE.exec(line);
  return later ? { word: later[0], index: later.index } : null;
}

function compareLine(line) {
  const diffs = [];
  for (let i = 0; i <= line.length; i += 1) {
    if (OPENER_RE.test(line.slice(0, i)) !== endsWithOpener(line, i)) diffs.push(`opener@${i}`);
  }
  if (JSON.stringify(oldMarkerIn(line)) !== JSON.stringify(markerIn(line))) diffs.push('markerIn');
  return diffs.length ? { line, diffs } : null;
}

describe('noSlop todo-marker - identical decisions to the original prefix scans', () => {
  const hand = [
    `// ${TODO}`, `/* ${TODO} */`, `# ${TODO}`, `-- ${TODO}`, `<!-- ${TODO} -->`, `{/* ${FIXME} */}`,
    `  * ${HACK}: later`, `* ${TODO}`, `   *** ${XXX}`, `/** ${TODO}`, `//* ${TODO}`, `///${TODO}`, `a//${TODO}`, `a///${TODO}`,
    `a##${TODO}`, `a#${TODO}`, `"#${TODO}"`, `'//' ${TODO}`, `\`// \` ${TODO}`, `x = "a" ${TODO} y`,
    `http://x ${TODO}`, `see http://x.io/${TODO}`, `url("//cdn") ${TODO}: x`, `${TODO}`, `${TODO}:`, `${TODO}(bob): x`,
    `${TODO}(host-parity): reason`, `${TODO}(host-parity)`, `${TODO}("msg")`, `${TODO}()`, `x ${FIXME}`, `x ${TODO}`,
    `\`${TODO}\` // ${TODO}`, `\`a\` \`${TODO}`, `\\\`${TODO}`, `\`\`${TODO}`, `// \`a\\\` ${TODO}`, `// ${TODO} \`${TODO}\``,
    `// ${TODO}\r`, `//\t${TODO}\t`, `\t# ${TODO}\r`, `// café 中文 ${TODO}`, `\u{1F600}// ${TODO}`, `//  ${TODO}`, ` // ${TODO}`,
    '', ' ', '*', '//', '/*', '#', `${TODO} ${TODO}`, `// ${TODO}: implement`, `// ${FIXME} implement later`, `// ${TODO} / ${FIXME}`,
    `// ${TODO} | ${HACK}`, `${TODO}${TODO}`, `// ${TODO}-x`, `// _${TODO}`, `*/ ${TODO}`, `/* */ ${TODO}`, `/**/${TODO}`, `/**${TODO}`,
    'implemented  later', `// ${XXX}-${XXX}-1234`, `${HACK} ${HACK} ${HACK}`,
  ];
  it('hand list: every position, zero differences', () => {
    const bad = hand.map(compareLine).filter(Boolean);
    assert.deepStrictEqual(bad, []);
  });

  it('the hand list is a live control: it contains lines that fire and lines that stay quiet', () => {
    const fired = hand.filter((l) => oldMarkerIn(l)).length;
    assert.ok(fired >= 10 && fired < hand.length - 10, `fired ${fired} of ${hand.length}`);
    assert.ok(markerIn(`// ${TODO} fix`) && markerIn(`x = "a" ${TODO} y`) === null);
  });

  it('20,000 seeded random lines: zero differences', () => {
    const alphabet = ['/', '*', '#', '-', '<', '!', '{', '}', '`', '"', "'", ' ', ' ', TODO, FIXME, HACK, XXX, 'a', 'b', ':', '(', ')'];
    let seed = 20261123;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    let fired = 0;
    const bad = [];
    for (let n = 0; n < 20000; n += 1) {
      const len = 1 + Math.floor(rand() * 18);
      let line = '';
      for (let k = 0; k < len; k += 1) line += alphabet[Math.floor(rand() * alphabet.length)];
      if (oldMarkerIn(line)) fired += 1;
      const d = compareLine(line);
      if (d) bad.push(d);
      if (bad.length > 5) break;
    }
    assert.deepStrictEqual(bad, []);
    assert.ok(fired > 1000, `only ${fired} of 20000 lines fired the rule: the generator is not exercising it`);
  });
});

// ── linearity ───────────────────────────────────────────────────────
// Each shape is one line. CHILD builds it at `size` bytes in a temp tree, runs the
// whole noSlop module on it and prints its CPU milliseconds and finding count.
const SHAPES = {
  'quoted marker repeat': () => `x = "a" ${TODO} `,
  'comment marker repeat': () => `// ${TODO} ${TODO} `,
  'backtick heavy': () => `\`a\` ${TODO} \`b `,
  'string list': () => '"xxx",',
  'block comment repeat': () => `/* ${HACK} */ `,
};
const CHILD = `
const fs = require('fs'); const path = require('path');
const [root, modRoot, unit, size] = process.argv.slice(1);
const NoSlop = require(path.join(modRoot, 'src/modules/no-slop'));
let line = ''; const u = unit; while (line.length < Number(size)) line += u;
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src/a.js'), line + '\\n');
const checks = [];
const before = process.cpuUsage();
new NoSlop().run({ addCheck(n, p, d) { checks.push(n); } }, { projectRoot: root }).then(() => {
  const c = process.cpuUsage(before);
  console.log(JSON.stringify({ ms: (c.user + c.system) / 1000, n: checks.length }));
});`;
const MOD_ROOT = process.env.NSC_MODULE_ROOT || path.join(__dirname, '..');
const FULL = Number(process.env.NSC_SIZE || 1000000);

function cpuMs(unit, size) {
  const best = [];
  for (let i = 0; i < 3; i += 1) {
    const root = makeTempDir('nsc-linear-');
    try {
      const r = spawnSync(process.execPath, ['-e', CHILD, root, MOD_ROOT, unit, String(size)], { encoding: 'utf8', timeout: 120000 });
      if (r.status !== 0) throw new Error(`child failed or timed out (${r.status}, ${r.signal}): ${r.stderr}`);
      best.push(JSON.parse(r.stdout.trim().split('\n').pop()).ms);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  return Math.min(...best);
}

describe('noSlop todo-marker - linear in the line length (CPU time, best of three)', () => {
  for (const [name, unitOf] of Object.entries(SHAPES)) {
    it(`${name}: one ${FULL / 1e6} MB line runs the whole module (hang guard; growth is the next test)`, () => {
      const ms = cpuMs(unitOf(), FULL);
      assert.ok(ms < HANG_GUARD_MS, `${name}: ${ms.toFixed(0)} ms CPU (hang guard ${HANG_GUARD_MS} ms)`);
    });
    it(`${name}: 8x the length costs under 20x the CPU`, () => {
      const small = Math.max(cpuMs(unitOf(), FULL / 8), 50); // 50 ms floor: below it the ratio is timer noise
      const big = cpuMs(unitOf(), FULL);
      assert.ok(big / small < 20, `${name}: ${small.toFixed(0)} ms -> ${big.toFixed(0)} ms (x${(big / small).toFixed(1)})`);
    });
  }
});
