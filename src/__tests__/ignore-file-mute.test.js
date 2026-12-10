'use strict';

const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse, load, formatWarning, IGNORE_FILENAME } = require('../core/ignore-file');

const BEFORE = Date.UTC(2027, 0, 15);
const LAST_MS = Date.UTC(2027, 1, 1) - 1;
const AFTER = Date.UTC(2027, 1, 1);

const finding = { module: 'secrets', name: 'secrets:apikey', file: 'src/config.js' };

describe('.gatetestignore until= expiry', () => {
  test('suppresses through the last millisecond of the until day (UTC)', () => {
    const line = 'secrets until=2027-01-31';
    expect(parse(line, { now: BEFORE }).matches(finding)).toBe(true);
    expect(parse(line, { now: LAST_MS }).matches(finding)).toBe(true);
  });

  test('stops suppressing once the day has passed', () => {
    const matcher = parse('secrets until=2027-01-31', { now: AFTER });
    expect(matcher.matches(finding)).toBe(false);
    expect(matcher.matchKind(finding)).toBeNull();
  });

  test('accepts a Date as the now option', () => {
    expect(parse('secrets until=2027-01-31', { now: new Date(LAST_MS) }).matches(finding)).toBe(true);
    expect(parse('secrets until=2027-01-31', { now: new Date(AFTER) }).matches(finding)).toBe(false);
  });

  test('a line without until never expires', () => {
    const matcher = parse('secrets reason="permanent"', { now: Date.UTC(2999, 0, 1) });
    expect(matcher.matches(finding)).toBe(true);
  });

  test('accepts a real leap day', () => {
    const matcher = parse('secrets until=2028-02-29', { now: Date.UTC(2028, 1, 29, 23) });
    expect(matcher.warnings).toEqual([]);
    expect(matcher.matches(finding)).toBe(true);
  });

  test.each(['2027-02-30', '2027-02-29', '2027-13-01', '2027-1-5', 'tomorrow', ''])(
    'unreadable date "%s" matches nothing and is warned about',
    (date) => {
      const line = `secrets until=${date}`;
      const matcher = parse(line, { now: BEFORE });
      expect(matcher.matches(finding)).toBe(false);
      expect(matcher.isEmpty).toBe(true);
      expect(matcher.warnings).toEqual([
        {
          file: IGNORE_FILENAME,
          line: 1,
          text: line,
          reason: `unreadable mute expiry "until=${date}" (expected YYYY-MM-DD)`,
        },
      ]);
      expect(formatWarning(matcher.warnings[0])).toContain('it suppresses nothing');
    }
  );

  test('applies to path globs', () => {
    const line = 'vendor/** until=2027-01-31';
    const vendored = { module: 'secrets', file: 'vendor/lib/a.js' };
    expect(parse(line, { now: BEFORE }).matchKind(vendored)).toBe('path');
    expect(parse(line, { now: AFTER }).matchKind(vendored)).toBeNull();
  });

  test('keeps the @glob file scope intact when options follow it', () => {
    const matcher = parse('secrets@src/** until=2027-01-31 reason="scoped"', { now: BEFORE });
    expect(matcher.matches(finding)).toBe(true);
    expect(matcher.matches({ ...finding, file: 'lib/config.js' })).toBe(false);
  });

  test('an active line still suppresses when an overlapping line has expired', () => {
    const matcher = parse('secrets until=2027-01-31\nsrc/**', { now: AFTER });
    expect(matcher.matchKind(finding)).toBe('path');
  });
});

describe('.gatetestignore reason=', () => {
  test('carries a quoted reason with spaces on the rule', () => {
    const matcher = parse('secrets until=2027-01-31 reason="vendored, tracked in #42"', { now: BEFORE });
    expect(matcher.rules[0].mute.reason).toBe('vendored, tracked in #42');
    expect(matcher.rules[0].mute.until).toBe('2027-01-31');
  });

  test('accepts reason before until', () => {
    const matcher = parse('secrets reason="later" until=2027-01-31', { now: AFTER });
    expect(matcher.rules[0].mute.reason).toBe('later');
    expect(matcher.rules[0].mute.until).toBe('2027-01-31');
    expect(matcher.matches(finding)).toBe(false);
  });

  test('accepts an unquoted single-word reason', () => {
    const matcher = parse('secrets reason=legacy', { now: BEFORE });
    expect(matcher.rules[0].mute.reason).toBe('legacy');
    expect(matcher.matches(finding)).toBe(true);
  });

  test('does not read @ or until= inside a quoted reason as syntax', () => {
    const matcher = parse('secrets reason="ask @sam until=never"', { now: AFTER });
    expect(matcher.warnings).toEqual([]);
    expect(matcher.rules[0].mute.reason).toBe('ask @sam until=never');
    expect(matcher.rules[0].mute.until).toBeNull();
    expect(matcher.matches(finding)).toBe(true);
  });
});

describe('expiredNote()', () => {
  test('names the date, reason, file and line of the expired mute', () => {
    const matcher = parse('# header\nsecrets until=2027-01-31 reason="rotate key"', { now: AFTER });
    expect(matcher.expiredNote(finding)).toBe(
      `mute expired on 2027-01-31 (reason was: rotate key): ${IGNORE_FILENAME} line 2`
    );
  });

  test('omits the reason clause when none was given', () => {
    const matcher = parse('secrets until=2027-01-31', { now: AFTER });
    expect(matcher.expiredNote(finding)).toBe(`mute expired on 2027-01-31: ${IGNORE_FILENAME} line 1`);
  });

  test('is null while the mute is active or when the finding does not match', () => {
    expect(parse('secrets until=2027-01-31', { now: BEFORE }).expiredNote(finding)).toBeNull();
    const expired = parse('secrets until=2027-01-31', { now: AFTER });
    expect(expired.expiredNote({ module: 'lint', name: 'lint:semi' })).toBeNull();
    expect(expired.expiredNote(null)).toBeNull();
  });
});

describe('usage() with expired mutes', () => {
  const known = new Set(['secrets']);
  const ran = new Set(['secrets']);

  test('says findings are visible again when the expired line would have matched', () => {
    const matcher = parse('secrets until=2027-01-31', { now: AFTER });
    matcher.matches(finding);
    const report = matcher.usage(known, ran, null);
    expect(report.applied).toBe(0);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0].reason).toBe('mute expired on 2027-01-31 — its findings are visible again');
    expect(report.notApplied[0].effect).toBe('none');
  });

  test('says an expired line with no matching finding suppresses nothing', () => {
    const matcher = parse('secrets until=2027-01-31', { now: AFTER });
    const report = matcher.usage(known, ran, null);
    expect(report.warnings[0].reason).toBe('mute expired on 2027-01-31 — it suppresses nothing');
    expect(report.notJudged).toEqual([]);
  });

  test('counts an active mute that matched as applied', () => {
    const matcher = parse('secrets until=2027-01-31', { now: BEFORE });
    matcher.matches(finding);
    const report = matcher.usage(known, ran, null);
    expect(report.applied).toBe(1);
    expect(report.warnings).toEqual([]);
  });
});

describe('load() with mutes', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ignore-mute-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('honours opts.now for lines read from the file', () => {
    fs.writeFileSync(path.join(root, IGNORE_FILENAME), 'secrets until=2027-01-31\r\n');
    expect(load(root, undefined, { now: BEFORE }).matches(finding)).toBe(true);
    expect(load(root, undefined, { now: AFTER }).matches(finding)).toBe(false);
  });

  test('applies expiry to .gatetest.json lines and reports their origin', () => {
    const lines = ['secrets until=2027-01-31', 'secrets until=soon'];
    const matcher = load(root, lines, { now: AFTER });
    expect(matcher.matches(finding)).toBe(false);
    expect(matcher.expiredNote(finding)).toBe('mute expired on 2027-01-31: .gatetest.json line 1');
    expect(matcher.warnings).toHaveLength(1);
    expect(matcher.warnings[0].file).toBe('.gatetest.json');
    expect(matcher.warnings[0].line).toBe(2);
  });
});
