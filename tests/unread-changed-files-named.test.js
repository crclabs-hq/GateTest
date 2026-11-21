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
const { computeGateVerdict, treeCoverageOf, CHANGED_READ_CLAUSE_UNDER_LIMIT, UNREAD_CHANGED_LISTED_MAX, UNREAD_REASON_UNREADABLE, UNREAD_REASON_BEYOND_CAP } = require(path.join(root, 'website/app/lib/gate-verdict.js'));
const { buildGluecronPayload } = require(path.join(root, 'website/app/lib/gluecron-callback.js'));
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
const unreadable = (n) => Array.from({ length: n }, (_, i) => ({ path: `assets/blob-${i}.bin`, reason: UNREAD_REASON_UNREADABLE }));
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/pull/1/head', scanResult: r });
const comment = (r) => buildMarkdownComment('o/r', 'a'.repeat(40), r, null, 'strict');
const MIB = `${DEFAULT_MAX_FILE_BYTES / (1024 * 1024)} MiB`;

test('count 1: the path is named with its reason on the payload, the comment and the status text', () => {
  const r = scan(false, { count: 1, paths: unreadable(1) });
  const p = payload(r);
  assert.deepEqual(p.changedUnread, { count: 1, paths: [{ path: 'assets/blob-0.bin', reason: `binary, or over the per-file read limit (${MIB})` }], truncated: false });
  const c = comment(r);
  assert.match(c, /Not judged — this file changed in this PR was not read/);
  assert.ok(c.includes(`\`assets/blob-0.bin\` — binary, or over the per-file read limit (${MIB}); split the file or keep it under ${MIB}`));
  assert.match(p.summary, /1 file changed in this PR was not read.*assets\/blob-0\.bin/);
  assert.equal(buildDescription(r, 'strict'), '◐ Not judged: 1 changed file not read: assets/blob-0.bin · not a pass');
});

test('count 25: 20 named, "and 5 more", truncated true on the payload', () => {
  const r = scan(false, { count: 25, paths: unreadable(25) });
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
  const r = scan(false, { count: 1, paths: [{ path: 'src/late.js', reason: UNREAD_REASON_BEYOND_CAP }] });
  assert.equal(payload(r).changedUnread.paths[0].reason, 'beyond the file cap');
  assert.match(comment(r), /`src\/late\.js` — beyond the file cap; reduce how many files/);
});

test('control: changedAllRead true (or no unread list) carries no changedUnread and no list', () => {
  for (const r of [scan(true), scan(true, { count: 2, paths: unreadable(2) }), scan(null)]) {
    assert.equal('changedUnread' in payload(r), false);
    assert.doesNotMatch(comment(r), /changed in this PR (was|were) not read/);
  }
});

test('control: an older result whose paths are bare strings still names them (reason generic, no crash)', () => {
  const r = scan(false, { count: 2, paths: ['a.js', 'b.js'] });
  assert.deepEqual(payload(r).changedUnread.paths.map((x) => x.path), ['a.js', 'b.js']);
  assert.match(comment(r), /`a\.js` — binary, or over the per-file read limit/);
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
  const r = scan(false, { count: hostile.length, paths: hostile.map((p) => ({ path: p, reason: UNREAD_REASON_UNREADABLE })) });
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
