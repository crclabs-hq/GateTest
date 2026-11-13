'use strict';
// The string-literal matcher `(["'`])((?:\\.|(?!\1).)*)\1` is exponential on an unterminated quote followed by
// backslash pairs (both branches take a backslash). The linear form `(?:\\[\s\S]|(?!\1)[^\\])` makes the escape
// branch the only way to take a backslash. This pins (a) that the production regexes use the linear form,
// (b) that they are linear on the adversarial input, and (c) that old and new agree on every line of this
// repository's own source.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { analyzeRegex } = require('../src/core/regex-ambiguity');

const ROOT = path.join(__dirname, '..');
const OLD_FORM = '(?:\\\\.|(?!\\1).)';
const NEW_FORM = '(?:\\\\[\\s\\S]|(?!\\1)[^\\\\])';

const SITES = [
  ['src/core/stub-text.js', /const STRING_RE = (\/.*\/[a-z]*);/],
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

describe('string-literal regexes use the linear form', () => {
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

  it('is linear on an unterminated quote followed by backslash pairs (the old form took 13.8 s at 22 pairs)', () => {
    const re = new RegExp(`(["'\`])(${NEW_FORM}*)\\1`);
    const started = Date.now();
    for (const n of [22, 2000, 100000]) re.test(`'${'\\\\'.repeat(n)}`);
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  });
});
