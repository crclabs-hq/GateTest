'use strict';
/**
 * Our own regexes the improved ReDoS rule (unbalanced alternation / nested quantifier analysis)
 * found ambiguous, rewritten so each character has ONE way to match. For each: the old pattern is
 * kept here as the reference, and the new one must give identical results on a corpus of real input
 * (this repository's own source lines, the known-good corpus, the plugin's PHP), and must run
 * linear on a 1 MB adversarial input (the old one is shown super-linear by the scratch harness, not
 * re-run here: it would take minutes).
 *
 * Documented, intended divergences (each asserted below so they stay deliberate):
 *   - accessibility: `${` with no closing `}` in a code-sample template is no longer taken as plain
 *     characters (it is invalid JS), and a hole is capped at 4000 chars.
 *   - rule-based-fixer: `a,\n b` (a newline straight after a comma, invalid Python) no longer joins lines.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
const fs = require('fs');
const path = require('path');
const { GUARD_OPERATOR_AFTER_CLOSERS_RE } = require('../src/modules/env-vars');
const { isSqlShaped, leadingTriviaEnd } = require('../src/core/sql-in-code');
const { CODE_SAMPLE_DECL_RE } = require('../src/modules/accessibility');
const { DATETIME_IMPORT_LIST_RE } = require('../website/app/lib/rule-based-fixer');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['src', 'bin', 'lib', 'scripts', 'website/app', 'tests', 'reliability-corpus/known-good', 'reliability-corpus/language-recall'];
const SKIP = new Set(['node_modules', '.git', '.next', 'coverage']);
const TEXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sql']);

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; } // error-ok: optional corpus dir
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (TEXT.has(path.extname(e.name))) out.push(p);
  }
  return out;
}

const FILES = DIRS.flatMap((d) => walk(path.join(ROOT, d), []));
const SOURCES = FILES.map((f) => ({ f, text: fs.readFileSync(f, 'utf8') }));
const LINES = SOURCES.flatMap((s) => s.text.split('\n'));

// Growth, not milliseconds (tests/helpers/growth-guard.js): build the adversarial input OUTSIDE the timed
// thunk per bounded-work.js's contract so MB/8 (128 KB nursery) vs MB (1 MB V8 Large Object Space) allocation
// cliffs do not swamp sub-millisecond O(N) regex work on loaded burst runners (CI #4284, #4328).
// No size climb (maxEscalation: 1): 1 MB is the contract, and a regex overflows its stack past it.
const grows = (build, work) => assertGrowsLinearly(
  assert,
  `${work.toString().slice(0, 45)} :: ${build.toString().slice(0, 45)}`,
  (n) => {
    const input = build(n);
    return () => work(input);
  },
  { sizes: [MB / 8, MB], maxEscalation: 1 },
);
const MB = 1024 * 1024;

test('corpus is real (not vacuous)', () => {
  assert.ok(FILES.length > 500, `files: ${FILES.length}`);
  assert.ok(LINES.length > 100000, `lines: ${LINES.length}`);
});

// ---------------------------------------------------------------- env-vars
const ENV_OLD = /^\s*(?:\)|\]|\))*\s*(?:\|\||\?\?|\?\.|\?\s|\|\|=)/;

test('env-vars guard tail: identical on every tail in the corpus', () => {
  let n = 0; let yes = 0;
  const tails = ['', ') || 1', ')) ?? x', '] || d', ']] ?? d', ') ) || x', ' ?. y', '?  1', '||= v', ')]||', ')]', ' x ||', '\n||', '}} ||', ')\t\n ?? 0'];
  for (const line of LINES) {
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (c === ')' || c === ']' || c === '|' || c === '?' || (c === ' ' && i % 5 === 0)) tails.push(line.slice(i, i + 60));
    }
    if (tails.length > 3000) {
      for (const t of tails) { n += 1; const a = ENV_OLD.test(t); if (a) yes += 1; assert.strictEqual(GUARD_OPERATOR_AFTER_CLOSERS_RE.test(t), a, JSON.stringify(t)); }
      tails.length = 0;
    }
  }
  for (const t of tails) { n += 1; const a = ENV_OLD.test(t); if (a) yes += 1; assert.strictEqual(GUARD_OPERATOR_AFTER_CLOSERS_RE.test(t), a, JSON.stringify(t)); }
  assert.ok(n > 100000 && yes > 500, `compared ${n} tails, ${yes} guarded`);
  // control pair: a real guard fires, a bare read stays quiet
  assert.ok(GUARD_OPERATOR_AFTER_CLOSERS_RE.test(') || "d"'));
  assert.ok(!GUARD_OPERATOR_AFTER_CLOSERS_RE.test(').trim()'));
});

test('env-vars guard tail: 1 MB of closers or blanks that fail is linear', async () => {
  const run = (build) => grows(build, (s) => GUARD_OPERATOR_AFTER_CLOSERS_RE.test(s));
  await run((n) => `${')'.repeat(n)}x`);
  await run((n) => `${') '.repeat(n / 2)}x`);
  await run((n) => `${' '.repeat(n)}x`);
});

// ------------------------------------------------------------- sql-in-code
const TRIVIA_OLD = /^(?:\s+|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$)|\/\/[^\n]*(?:\n|$))+/;
const SQL_START = /^(?:CREATE|ALTER|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|SELECT|SET|RESET|COMMENT|BEGIN)\b/i;

test('sql-in-code leading trivia: same stripped text and same verdict on corpus bodies and comment shapes', () => {
  const bodies = ['', ' ', '\n\n  select 1', '/* c */ select 1', '/* a */ /* b */\n-- x\n// y\nUPDATE t', '-- only a comment', '--', '//', '/*', '/* open', '/**/select', '/*/ select */ drop table x',
    '--no newline select', '-- a\r\n select 1', '  \t\r\n SELECT', '-x', '/x', '* select', 'a /* x */ select', '   select 1', '/* a */-- b\nselect', '--\n--\n--\nselect'];
  for (const line of LINES) {
    for (let i = 0; i < line.length; i += 1) if (line[i] === '"' || line[i] === "'" || line[i] === '`') bodies.push(line.slice(i + 1, i + 200));
    if (bodies.length > 4000) { check(bodies); bodies.length = 0; }
  }
  check(bodies);
  function check(list) {
    for (const b of list) {
      const oldStripped = b.replace(TRIVIA_OLD, '');
      assert.strictEqual(b.slice(leadingTriviaEnd(b)), oldStripped, JSON.stringify(b));
      assert.strictEqual(isSqlShaped(b), SQL_START.test(oldStripped), JSON.stringify(b));
    }
  }
  // control pair
  assert.ok(isSqlShaped('/* c */ -- x\n select 1'));
  assert.ok(!isSqlShaped('/* select */ hello'));
});

test('sql-in-code leading trivia: 1 MB of blanks and comments is linear', async () => {
  const run = (build) => grows(build, (s) => isSqlShaped(s));
  await run((n) => `${' '.repeat(n)}x`);
  await run((n) => '/**/ '.repeat(n / 5));
  await run((n) => '-- a\n'.repeat(n / 5));
  await run((n) => '-- '.repeat(n / 3));
  await run((n) => '/*'.repeat(n / 2));
  await run((n) => `${'\n'.repeat(n)}select`);
});

// ----------------------------------------------------------- accessibility
// redos-ok: the OLD pattern is the 'before' side of the equivalence proof; it only ever runs on repo source files and short shapes
const A11Y_OLD = /^(?:export\s+)?const\s+[\w$]+\s*=\s*`(?:\\[\s\S]|\$\{[^}]*\}|[^`\\])*`\s*;/gm;

test('accessibility code-sample declarations: identical blanking on every corpus file and on shapes', () => {
  const shapes = [
    'const A = `x`;', 'export const A = `<input>`;', 'const A = `a ${b} c`;', 'const A = `a \\` ${b}`;', 'const A = `$`;', 'const A = `$$ ${x} $`;',
    'const A = `\\${not a hole}`;', 'const A = `${a}${b}`  ;', 'const A = `x`', 'const A = `x` ; const B = `y`;', 'const A = `\n<input>\n${f(`n`)}\n`;',
    'const A = `${ {a:1}.a }`;', 'const A = `a$`;\nconst B = `${x}`;', '  const A = `x`;', 'let A = `x`;', 'const A = `${}`;', 'const A=`$ {x}`;', 'const A = `x\\',
  ];
  let matched = 0;
  const blank = (re, s) => s.replace(re, (m) => { matched += 1; return m.replace(/[^\n]/g, ' '); });
  for (const s of shapes) assert.strictEqual(blank(CODE_SAMPLE_DECL_RE, s), blank(A11Y_OLD, s), JSON.stringify(s));
  for (const { f, text } of SOURCES) assert.strictEqual(blank(CODE_SAMPLE_DECL_RE, text), blank(A11Y_OLD, text), f);
  assert.ok(matched > 50, `blanked ${matched} declarations`);
});

test('accessibility code-sample declarations: documented divergences stay deliberate', () => {
  const clone = (re) => new RegExp(re.source, re.flags);
  assert.ok(clone(A11Y_OLD).test('const A = `x ${ y`;'), 'reference: the old pattern took an unclosed ${ as plain text');
  assert.ok(!clone(CODE_SAMPLE_DECL_RE).test('const A = `x ${ y`;'), 'an unclosed ${ is invalid JS and is no longer a declaration');
  assert.ok(clone(CODE_SAMPLE_DECL_RE).test(`const A = \`\${${'x'.repeat(3999)}}\`;`), 'a 3999-char hole is blanked');
  assert.ok(!clone(CODE_SAMPLE_DECL_RE).test(`const A = \`\${${'x'.repeat(4001)}}\`;`), 'a hole past the 4000-char cap is not');
});

test('accessibility code-sample declarations: 1 MB adversarial input is linear', async () => {
  const run = (build) => grows(build, (s) => s.replace(CODE_SAMPLE_DECL_RE, ' '));
  await run((n) => `const a = \`${'$'.repeat(n)}`);
  await run((n) => `const a = \`${'${}'.repeat(n / 3)}x`);
  await run((n) => `const a = \`${'${'.repeat(n / 2)}`);
  await run((n) => `const a = \`${'$\\'.repeat(n / 2)}`);
  await run((n) => `const a = \`${'x'.repeat(n)}`);
  // every line a fresh unclosed head: each head used to rescan to the end of the file (28 s at 1 MB).
  // Judged by growth, not a wall-clock budget: a fixed 2 s budget measured 0.66 s on a workstation and
  // 2.03 to 2.08 s on loaded merge-gate runners (CI #1643, #1669), while the old quadratic shape is 28 s.
  // Control: the old pattern on these sizes is x59 time for x8 input, against the x22.6 limit.
  await assertNotSuperlinear(assert, 'unclosed template heads, one per line', (lines) => {
    const text = 'const a=`${\n'.repeat(lines);
    return () => text.replace(CODE_SAMPLE_DECL_RE, ' ');
  }, { sizes: [500, 4000] });
});

// -------------------------------------------------------- rule-based-fixer
// redos-ok: the OLD pattern is the 'before' side of the equivalence proof; it only ever runs on short fixtures
const FIX_OLD = /^(from\s+datetime\s+import\s+)([^,\n]+(?:,\s*[^,\n]+)*)(\s*)$/m;
const fixer = (re) => (src) => src.replace(re, (match, prefix, names, suffix) => {
  if (/\btimezone\b/.test(names)) return match;
  return `${prefix}${names.trimEnd()}, timezone${suffix}`;
});

test('rule-based-fixer datetime import list: identical rewrite on corpus sources and import shapes', () => {
  const imports = ['from datetime import datetime', 'from datetime import datetime, date', 'from datetime import datetime,date,timedelta', 'from datetime import datetime  ', 'from datetime import datetime \t',
    'from datetime import datetime as dt', 'from datetime import datetime, timezone', 'from datetime import  datetime ,  date', 'from datetime import (datetime, date)', 'from datetime import datetime, \\',
    'from  datetime   import   datetime', 'from datetime import *', 'from datetime import datetime  # c', 'from datetime import datetime, date  # c, d', 'from datetime import', 'from datetime import ,', 'from datetime import a, ,b'];
  const sources = [];
  for (const imp of imports) {
    for (const eol of ['', '\n', '\r\n', '\n\n\n', '  \n']) {
      sources.push(imp + eol, `import os\n${imp}${eol}import sys\n`, `x = 1${eol}${imp}${eol}y = datetime.utcnow()${eol}`, `${imp}${eol}${imp}${eol}`);
    }
  }
  for (const { f, text } of SOURCES) if (f.endsWith('.py') || /from\s+datetime\s+import/.test(text)) sources.push(text);
  let changed = 0;
  for (const src of sources) {
    const want = fixer(FIX_OLD)(src);
    if (want !== src) changed += 1;
    assert.strictEqual(fixer(DATETIME_IMPORT_LIST_RE)(src), want, JSON.stringify(src.slice(0, 120)));
  }
  assert.ok(changed > 40 && sources.length > 300, `rewrote ${changed} of ${sources.length}`);
  // control pair
  assert.strictEqual(fixer(DATETIME_IMPORT_LIST_RE)('from datetime import datetime, date\n'), 'from datetime import datetime, date, timezone\n');
  assert.strictEqual(fixer(DATETIME_IMPORT_LIST_RE)('from datetime import datetime, timezone\n'), 'from datetime import datetime, timezone\n');
});

test('rule-based-fixer datetime import list: a newline right after a comma no longer joins lines (deliberate)', () => {
  const src = 'from datetime import a,\n b\n';
  assert.ok(FIX_OLD.test(src), 'reference: the old pattern spanned the newline');
  assert.ok(!DATETIME_IMPORT_LIST_RE.test(src));
  // The old pattern also reached across the line into the NEXT statement and corrupted it.
  const next = 'import os\nfrom datetime import a,\nimport sys\n';
  assert.strictEqual(fixer(FIX_OLD)(next), 'import os\nfrom datetime import a,\nimport sys, timezone\n');
  assert.strictEqual(fixer(DATETIME_IMPORT_LIST_RE)(next), next);
});

test('rule-based-fixer datetime import list: 1 MB adversarial lines are linear', async () => {
  const run = (build) => grows(build, (s) => DATETIME_IMPORT_LIST_RE.test(s));
  await run((n) => `from datetime import a${', a'.repeat(n / 3)},\n\n`);
  await run((n) => `from datetime import a,${' '.repeat(n)},x\n`);
  await run((n) => `from datetime import ${'a'.repeat(n)}`);
  await run((n) => `from datetime import${' '.repeat(n)}`);
  await run((n) => `${'from datetime import a,\n'.repeat(n / 24)}`);
});

// ------------------------------------------------------ test-file regexes
// redos-ok: the OLD pattern is the 'before' side of the equivalence proof; it only ever runs on repo test sources and a short probe
const SKIP_OLD = /if\s*\(\s*(\/(?:\\.|\[(?:\\.|[^\]])*\]|[^/\\])+\/[a-z]*)\s*\.test\(\s*(?:line|trimmed|raw|l)\s*\)\s*\)\s*continue\s*;/g;
const SKIP_NEW = /if\s*\(\s*(\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[a-z]*)\s*\.test\(\s*(?:line|trimmed|raw|l)\s*\)\s*\)\s*continue\s*;/g;
// redos-ok: the OLD pattern is the 'before' side of the equivalence proof; it only ever runs on repo test sources and a short probe
const I18N_OLD = /\b(?:__|_e|esc_html__|esc_html_e|esc_attr__|esc_attr_e)\(\s*'[^']*(?:\\'[^']*)*'\s*,\s*([^)]+?)\)/g;
const I18N_NEW = /\b(?:__|_e|esc_html__|esc_html_e|esc_attr__|esc_attr_e)\(\s*'(?:[^'\\]|\\[\s\S])*'\s*,\s*([^)]+?)\)/g;

test('suppression-controls skip regex: same matches on the whole corpus', () => {
  let n = 0;
  for (const { f, text } of SOURCES) {
    const a = text.match(SKIP_OLD) || [];
    n += a.length;
    assert.deepStrictEqual(text.match(SKIP_NEW) || [], a, f);
  }
  assert.ok(n >= 3, `matches: ${n}`);
  const probe = 'if (/[a-z/]+\\/x/i.test(line)) continue;';
  assert.deepStrictEqual(probe.match(SKIP_NEW), probe.match(SKIP_OLD));
  assert.ok(probe.match(SKIP_NEW), 'control: a class holding a slash is one token');
});

test('wp-plugin i18n regex: same matches on every PHP file of the plugin', () => {
  const php = walkAll(path.join(ROOT, 'wp-plugin'), []);
  const all = php.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const a = all.match(I18N_OLD) || [];
  assert.ok(a.length > 20, `i18n calls: ${a.length}`);
  assert.deepStrictEqual(all.match(I18N_NEW) || [], a);
  const esc = "__( 'it\\'s fine', 'text-domain' )";
  assert.deepStrictEqual(esc.match(I18N_NEW), esc.match(I18N_OLD));
  function walkAll(dir, out) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkAll(p, out); else if (e.name.endsWith('.php')) out.push(p);
    }
    return out;
  }
});

test('test-file regexes: 1 MB adversarial input is linear', async () => {
  const runSkip = (build) => grows(build, (s) => s.match(SKIP_NEW));
  const runI18n = (build) => grows(build, (s) => s.match(I18N_NEW));
  await runSkip((n) => `if (/${'[a'.repeat(n / 2)}`);
  await runSkip((n) => `if (/${'\\'.repeat(n)}`);
  await runI18n((n) => `__( '${'\\'.repeat(n)}`);
  await runI18n((n) => `__( '${"a\\'".repeat(n / 3)}`);
});
