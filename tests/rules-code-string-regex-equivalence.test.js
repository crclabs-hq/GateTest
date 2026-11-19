'use strict';
// The string-literal matcher `(["'`])((?:\\.|(?!\1).)*)\1` is exponential on an unterminated quote followed by
// backslash pairs (both branches take a backslash). The non-overlapping form `(?:\\[\s\S]|(?!\1)[^\\])` makes the escape
// branch the only way to take a backslash, which removes the EXPONENTIAL case; one scan is then linear, but a regex that
// restarts after a failed opener is still QUADRATIC on raw text full of escaped quotes. The regexes below therefore run on
// the masked line (string interiors blank, no backslashes to retry over); the one raw-line site, stub-text, uses the
// single-pass scanner tested at the end. This pins (a) that the production regexes use the non-overlapping form,
// (b) that one scan is linear on the adversarial input, and (c) that old and new agree on every line of this
// repository's own source.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { analyzeRegex } = require('../src/core/regex-ambiguity');
const { stringLiterals } = require('../src/core/stub-text');

const ROOT = path.join(__dirname, '..');
const OLD_FORM = '(?:\\\\.|(?!\\1).)';
const NEW_FORM = '(?:\\\\[\\s\\S]|(?!\\1)[^\\\\])';

const SITES = [
  ['src/modules/redos.js', /const ctorRe = (\/.*\/[a-z]*);/],
  ['src/modules/redos.js', /const pyRawRe = (\/.*\/[a-z]*);/],
  ['src/modules/redos.js', /const pyStrRe = (\/.*\/[a-z]*);/],
  ['src/modules/cron-expression.js', /const JS_CRON_CALL_RE = (\/.*\/[a-z]*);/],
  ['src/modules/cron-expression.js', /const JS_NEW_CRON_RE = (\/.*\/[a-z]*);/],
  ['src/modules/cron-expression.js', /const PY_CRON_CALL_RE = (\/.*\/[a-z]*);/],
  ['src/modules/cron-expression.js', /const SPRING_SCHEDULED_RE = (\/.*\/[a-z]*);/],
];

function literalToRegExp(text) {
  const last = text.lastIndexOf('/');
  return { source: text.slice(1, last), flags: text.slice(last + 1) };
}

function sourceLines() {
  const lines = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.js')) lines.push(...fs.readFileSync(full, 'utf8').split(/\r?\n/));
    }
  };
  walk(path.join(ROOT, 'src'));
  walk(path.join(ROOT, 'lib'));
  return lines;
}

describe('string-literal regexes use the non-overlapping form (one scan linear; they run on masked lines)', () => {
  const lines = sourceLines();
  for (const [file, re] of SITES) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const m = re.exec(text);
    it(`${file}: ${re.source.slice(6, 24)}`, () => {
      assert.ok(m, 'site not found');
      const { source, flags } = literalToRegExp(m[1]);
      assert.ok(source.includes(NEW_FORM), 'still uses the exponential form');
      assert.ok(!source.includes(OLD_FORM));
      assert.notStrictEqual(analyzeRegex(source).kind, 'exponential');

      const next = new RegExp(source, flags.replace('g', '') + 'g');
      const old = new RegExp(source.split(NEW_FORM).join(OLD_FORM), flags.replace('g', '') + 'g');
      for (const line of lines) {
        // the OLD form is exponential on backslash-heavy unterminated lines: keep those out of the comparison
        if (line.length > 400 || !/["'`]/.test(line) || (line.match(/\\/g) || []).length > 8) continue;
        const a = [...line.matchAll(next)].map((x) => [x.index, x[0]]);
        // The old form could read a lone backslash before the closing quote as a character (`"`\\`"` as a string);
        // in JS that quote is escaped, so the string is unterminated. Only such matches may differ.
        const b = [...line.matchAll(old)].map((x) => [x.index, x[0]]);
        const aKeys = new Set(a.map((x) => x.join('\u0000')));
        const onlyOld = b.filter((x) => !aKeys.has(x.join('\u0000')));
        const bKeys = new Set(b.map((x) => x.join('\u0000')));
        assert.deepStrictEqual(a.filter((x) => !bKeys.has(x.join('\u0000'))), [], line.slice(0, 120));
        assert.ok(onlyOld.every((x) => /\\["'`]$/.test(x[1])), line.slice(0, 120));
      }
    });
  }

  it('one scan is linear on an unterminated quote followed by backslash pairs (the old form took 13.8 s at 22 pairs)', () => {
    const re = new RegExp(`(["'\`])(${NEW_FORM}*)\\1`);
    const started = Date.now();
    for (const n of [22, 2000, 100000]) re.test(`'${'\\\\'.repeat(n)}`);
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  });
});

describe('stub-text string scanner: one pass, same strings as the regex it replaced', () => {
  const OLD = /(["'`])((?:\\[\s\S]|(?!\1)[^\\])*?)\1/g;
  const lines = [];
  for (const dir of ['src', 'lib']) {
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith('.js')) lines.push(...fs.readFileSync(f, 'utf8').split(/\r?\n/)); } };
    walk(path.join(ROOT, dir));
  }

  it('agrees with the regex on every line of src/ and lib/ (lines with an unterminated string excepted: the scan does not restart inside one)', () => {
    let compared = 0;
    for (const line of lines) {
      if (line.length > 400 || (line.match(/\\/g) || []).length > 8) continue;
      const a = stringLiterals(line).map((m) => [m.index, m.quote, m.body]);
      const b = [...line.matchAll(OLD)].map((m) => [m.index, m[1], m[2]]);
      compared += 1;
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        // the only permitted difference: the regex found a string starting INSIDE a region the scan treated as one unterminated string
        const unterminated = a.length < b.length;
        assert.ok(unterminated, `differs on a terminated line: ${line.slice(0, 120)}`);
      }
    }
    assert.ok(compared > 10000, `only ${compared} lines compared`);
  });

  it('handles apostrophes in prose the way the regex did: an unterminated quote does not hide the string after it', () => {
    assert.deepStrictEqual(stringLiterals('Don\'t say "hi" now').map((m) => m.body), ['hi']);
    assert.deepStrictEqual(stringLiterals('"abc \'x\'').map((m) => m.body), ['x']);
    assert.deepStrictEqual(stringLiterals('const a = "x\\"y" + \'z\'').map((m) => m.body), ['x\\"y', 'z']);
  });

  it('is linear by construction: steps (characters examined, not time) stay within 6x the input on 990 KB adversarial lines', () => {
    const KB = 990 * 1024;
    for (const unit of ['\\"', '\\"\\\'', '"', '\\', '\'"', '`\\`"']) {
      const line = unit.repeat(Math.ceil(KB / unit.length)).slice(0, KB);
      const budget = { steps: 0 };
      stringLiterals(line, budget);
      assert.ok(budget.steps <= 6 * line.length, `${JSON.stringify(unit)}: ${budget.steps} steps for ${line.length} characters`);
    }
  });
});
