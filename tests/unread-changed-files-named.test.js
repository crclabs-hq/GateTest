'use strict';

/**
 * A changed file the hosted scan could not read is NAMED, not only counted (a sibling platform lost a day
 * to "3 files not read" with no names). One definition, gate-verdict.js `unreadChangedFilesOf`, behind the
 * Merjax payload `changedUnread`, the PR comment and the verdict sentence. Each case has its control:
 * nothing unread -> no list; over the per-file limit on BOTH sides -> not a changed file at all.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { computeGateVerdict, treeCoverageOf, CHANGED_READ_CLAUSE_UNDER_LIMIT, UNREAD_CHANGED_LISTED_MAX } = require(path.join(root, 'website/app/lib/gate-verdict.js'));
const { buildGluecronPayload } = require(path.join(root, 'website/app/lib/gluecron-callback.js'));
const { unreadChangedStatusText, pathCodeSpan } = require(path.join(root, 'website/app/lib/gate-verdict.js'));
const { buildMarkdownComment, buildDescription } = require(path.join(root, 'website/app/lib/github-callback.js'));
const { DEFAULT_MAX_FILE_BYTES } = require(path.join(root, 'website/app/lib/repo-snapshot.js'));

function scan(changedAllRead, changedUnread, extra = {}) {
  return {
    status: 'complete', modules: Array.from({ length: 49 }, (_, i) => ({ name: `m${i}`, status: 'passed', issues: 0 })),
    totalIssues: 0, findings: [], coverageTruncated: true, filesAnalysed: 4000, filesInRepo: 6767,
    findingSummary: { total: 0 }, changedFiles: 12, changedAllRead, baseRef: 'b'.repeat(40),
    engineMeta: { gateStatus: 'PASSED' }, ...(changedUnread ? { changedUnread } : {}), ...extra,
  };
}
const unreadable = (n) => Array.from({ length: n }, (_, i) => `assets/blob-${i}.bin`);
const NOT_READABLE = { 'not-readable': 1 };
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/pull/1/head', scanResult: r });
const comment = (r) => buildMarkdownComment('o/r', 'a'.repeat(40), r, null, 'strict');
const MIB = `${DEFAULT_MAX_FILE_BYTES / (1024 * 1024)} MiB`;

test('count 1: the path is named with its reason on the payload, the comment and the status text', () => {
  const r = scan(false, { count: 1, paths: unreadable(1), byReason: NOT_READABLE });
  const p = payload(r);
  assert.deepEqual(p.changedUnread, { count: 1, paths: [{ path: 'assets/blob-0.bin', reason: 'binary, or over the per-file limit', action: `text files over ${MIB} are not read (keep it under, or split it); binary files are never read` }], truncated: false });
  const c = comment(r);
  assert.match(c, /Not judged — this file changed in this PR was not read/);
  assert.ok(c.includes(`\`assets/blob-0.bin\` — binary, or over the per-file limit; text files over ${MIB} are not read (keep it under, or split it); binary files are never read`));
  assert.match(p.summary, /1 file changed in this PR was not read.*assets\/blob-0\.bin/);
  assert.equal(buildDescription(r, 'strict'), '◐ Not judged: 1 changed file not read: assets/blob-0.bin · not a pass');
});

test('count 25: 20 named, "and 5 more", truncated true on the payload', () => {
  const r = scan(false, { count: 25, paths: unreadable(25).slice(0, 20), byReason: NOT_READABLE });
  assert.equal(UNREAD_CHANGED_LISTED_MAX, 20);
  const p = payload(r);
  assert.equal(p.changedUnread.count, 25);
  assert.equal(p.changedUnread.paths.length, 20);
  assert.equal(p.changedUnread.truncated, true);
  const c = comment(r);
  assert.equal((c.match(/^> - `assets\/blob-/gm) || []).length, 20);
  assert.match(c, /^> - and 5 more$/m);
  assert.doesNotMatch(c, /blob-20\.bin/);
  const d = buildDescription(r, 'strict');
  assert.ok(d.length <= 140);
  assert.match(d, /Not judged: 25 changed files not read: assets\/blob-0\.bin.* \+\d+ more · not a pass$/);
});

test('a path beyond the file cap says so, with its own action', () => {
  const r = scan(false, { count: 1, paths: ['src/late.js'], byReason: { 'file-cap': 1 } });
  assert.equal(payload(r).changedUnread.paths[0].reason, 'the scan file cap');
  assert.match(comment(r), /`src\/late\.js` — the scan file cap; reduce how many files/);
});

test('control: changedAllRead true (or no unread list) carries no changedUnread and no list', () => {
  for (const r of [scan(true), scan(true, { count: 2, paths: unreadable(2), byReason: NOT_READABLE }), scan(null)]) {
    assert.equal('changedUnread' in payload(r), false);
    assert.doesNotMatch(comment(r), /changed in this PR (was|were) not read/);
  }
});

test('control: a result with no byReason still names the paths (cause defaults to the file cap, no crash)', () => {
  const r = scan(false, { count: 2, paths: ['a.js', 'b.js'] });
  assert.deepEqual(payload(r).changedUnread.paths.map((x) => x.path), ['a.js', 'b.js']);
  assert.match(comment(r), /`a\.js` — the scan file cap; reduce how many files/);
});

test('over the per-file limit on BOTH base and head: not in the changed set, changedAllRead true, the under-limit clause', () => {
  const r = scan(true, null, { unreadFiles: { binary: 0, oversize: 1, unspecified: 0 } });
  const v = computeGateVerdict(r, 'strict');
  assert.equal(v.state, 'success');
  assert.equal(v.unreadChanged, false);
  assert.ok(treeCoverageOf(r).sentence.includes(CHANGED_READ_CLAUSE_UNDER_LIMIT));
  assert.equal('changedUnread' in payload(r), false);
});

test('hostile path names are one inert code span each', () => {
  const hostile = ['a`b.js', 'x|y.js', '<img src=x onerror=alert(1)>.js', '@org/team/file.js', `${'d/'.repeat(150)}f.js`, 'line\nbreak.js', 'a b.js'];
  const r = scan(false, { count: hostile.length, paths: hostile, byReason: NOT_READABLE });
  const lines = comment(r).split('\n').filter((l) => l.startsWith('> - `'));
  assert.equal(lines.length, hostile.length);
  for (const l of lines) {
    const m = l.match(/^> - `([^`]*)` — /);
    assert.ok(m, `one code span, no stray backtick: ${l.slice(0, 60)}`);
    assert.ok(m[1].length <= 120);
  }
  assert.ok(lines[0].includes("`a'b.js`"));
  assert.ok(lines[3].includes('`@org/team/file.js`'), 'a mention only inside a code span');
  assert.ok(lines[5].includes('`line break.js`'));
  assert.ok(!comment(r).includes(' '));
  assert.equal(payload(r).changedUnread.paths[4].path.length <= 500, true);
});

const statusOf = (paths, count) => unreadChangedStatusText({ changedAllRead: false, changedUnread: { count: count || paths.length, paths, byReason: NOT_READABLE } });

test('the status always ends with "not a pass" and fits 140: long, very long, 25 paths, boundary lengths', () => {
  const cases = [['d/'.repeat(59) + 'f.js'], ['d/'.repeat(149) + 'f.js'], unreadable(25), ['a'.repeat(87)], ['a'.repeat(88)], ['a'.repeat(89)], ['😀'.repeat(200)]];
  for (const c of cases) {
    const t = statusOf(c, c.length);
    assert.ok(t.length <= 140, `${t.length}`);
    assert.ok(t.endsWith(' · not a pass'), t);
  }
  assert.ok(statusOf(['d/'.repeat(149) + 'f.js']).includes('f.js · not a pass'), 'the basename survives a middle cut');
  assert.ok(statusOf(['a'.repeat(87)]).includes('a'.repeat(87)), 'a path that fits is whole');
});

test('bidi and zero-width characters in a path never reach the code span or the status', () => {
  for (const ch of ['\u202a', '\u202e', '\u2066', '\u2069', '\u200b', '\u200f', '\ufeff']) {
    const bad = `a${ch}exe.js`;
    assert.equal(pathCodeSpan(bad), '`a exe.js`');
    assert.ok(!statusOf([bad]).includes(ch));
    assert.ok(!comment(scan(false, { count: 1, paths: [bad], byReason: NOT_READABLE })).includes(ch));
  }
});

test('an astral character at the cut is not split (no lone surrogate)', () => {
  const span = pathCodeSpan('a'.repeat(118) + '😀😀');
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(span));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(statusOf(['😀'.repeat(200)])));
});

test('non-string path entries are skipped and counted in "and N more", never printed', () => {
  const r = scan(false, { count: 4, paths: [null, { path: 5 }, {}, 'ok.js'] });
  const c = comment(r);
  assert.ok(c.includes('`ok.js`'));
  assert.doesNotMatch(c, /null|\[object Object\]|``/);
  assert.match(c, /^> - and 3 more$/m);
  assert.equal(payload(r).changedUnread.paths.length, 1);
  assert.equal(payload(r).changedUnread.truncated, true);
});

test('the payload action is the one the PR comment prints, on every entry (one source)', () => {
  for (const r of [scan(false, { count: 1, paths: unreadable(1), byReason: NOT_READABLE }), scan(false, { count: 1, paths: ['src/late.js'], byReason: { 'file-cap': 1 } })]) {
    const e = payload(r).changedUnread.paths[0];
    assert.ok(typeof e.action === 'string' && e.action.length > 0);
    assert.ok(comment(r).includes(`${e.reason}; ${e.action}`));
  }
});
