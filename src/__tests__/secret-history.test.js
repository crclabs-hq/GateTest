'use strict';

const { describe, test, expect, beforeAll, afterAll } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const {
  secretBlastRadius,
  checkHistory,
  historyHits,
  readRemovedLines,
  parseRemovedLines,
} = require('../core/secret-history');

const MARK = String.fromCharCode(1);
// Assembled at runtime so no scanner mistakes this file for a leak.
const VALUE = ['FAKE', 'MARKER', 'zq81xv02'].join('_');
const SECRET_LINE = `const token = '${VALUE}';`;

const tmpDirs = [];

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-history-'));
  tmpDirs.push(dir);
  return dir;
}

function run(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).trim();
}

function commitFile(repo, rel, content, message) {
  fs.writeFileSync(path.join(repo, rel), content);
  run(repo, 'add', '--', rel);
  run(repo, 'commit', '-q', '-m', message);
  return run(repo, 'rev-parse', 'HEAD');
}

/** Two commits: the value is added, then removed. */
function leakedRepo() {
  const repo = tmpDir();
  run(repo, 'init', '-q');
  const added = commitFile(repo, 'app.js', `${SECRET_LINE}\nconst keep = 1;\n`, 'add');
  const removed = commitFile(repo, 'app.js', 'const keep = 1;\n', 'remove');
  return { repo, added, removed };
}

function shallowCloneOf(source) {
  const parent = tmpDir();
  run(parent, 'clone', '-q', '--depth', '1', pathToFileURL(source).href, 'clone');
  return path.join(parent, 'clone');
}

function fakeResult() {
  const checks = [];
  return { checks, addCheck(name, passed, details) { checks.push({ name, passed, ...details }); } };
}

function fakeMod({ live = false } = {}) {
  return {
    _findInContent(content) {
      const found = [];
      content.split('\n').forEach((line, i) => {
        if (line.includes('FAKE_MARKER')) {
          found.push({ line: i + 1, type: 'Fake Token', shape: 'FAKE_****', preview: 'FAKE_****', live });
        }
      });
      return { found };
    },
    _isTestPath: (rel) => rel.includes('.test.'),
  };
}

const deps = { sourceExtensions: ['.js'], wantsPath: () => true };

let fixture;
beforeAll(() => { fixture = leakedRepo(); });
afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseRemovedLines', () => {
  const diff = (...body) => [`${MARK}child parent`, 'diff --git a/a.js b/a.js', '--- a/a.js', '+++ b/a.js', ...body].join('\n');

  test('attributes removed lines to the parent commit at their old line numbers', () => {
    const { commits, files } = parseRemovedLines(diff('@@ -7,2 +7 @@', '-first\r', '-second', '+replacement'), () => true);
    expect(commits).toEqual(['child']);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ sha: 'parent', removedIn: 'child', path: 'a.js' });
    expect([...files[0].lines]).toEqual([[7, 'first'], [8, 'second']]);
  });

  test('treats a removed line starting with "-- " inside a hunk as content', () => {
    const { files } = parseRemovedLines(diff('@@ -1 +0,0 @@', '--- sql comment'), () => true);
    expect(files).toHaveLength(1);
    expect(files[0].lines.get(1)).toBe('-- sql comment');
  });

  test('skips over-long lines but keeps numbering aligned', () => {
    const { files } = parseRemovedLines(diff('@@ -1,2 +0,0 @@', `-${'x'.repeat(4001)}`, '-short'), () => true);
    expect([...files[0].lines]).toEqual([[2, 'short']]);
  });

  test('honours wantPath and ignores newly added files', () => {
    expect(parseRemovedLines(diff('@@ -1 +0,0 @@', '-x'), () => false).files).toEqual([]);
    const added = [`${MARK}root`, 'diff --git a/n.js b/n.js', '--- /dev/null', '+++ b/n.js', '@@ -0,0 +1 @@', '+x'].join('\n');
    expect(parseRemovedLines(added, () => true)).toEqual({ commits: ['root'], files: [] });
  });
});

describe('readRemovedLines', () => {
  test('is not_applicable in hosted mode', () => {
    expect(readRemovedLines(fixture.repo, { hosted: true }).state).toBe('not_applicable');
  });

  test('is not_checked without .git or without commits', () => {
    expect(readRemovedLines(tmpDir()).state).toBe('not_checked');
    const empty = tmpDir();
    run(empty, 'init', '-q');
    expect(readRemovedLines(empty).state).toBe('not_checked');
  });

  test('is not_checked for a shallow clone', () => {
    const out = readRemovedLines(shallowCloneOf(fixture.repo));
    expect(out.state).toBe('not_checked');
    expect(out.reason).toContain('shallow clone');
  });

  test('reads the full history', () => {
    const out = readRemovedLines(fixture.repo);
    expect(out).toMatchObject({ state: 'ok', commitsRead: 2, commitsTotal: 2 });
    expect(out.files).toHaveLength(1);
    expect(out.files[0]).toMatchObject({ sha: fixture.added, removedIn: fixture.removed, path: 'app.js' });
    expect(out.files[0].lines.get(1)).toBe(SECRET_LINE);
  });

  test('reports partial when the commit bound cuts history', () => {
    const out = readRemovedLines(fixture.repo, { maxCommits: 1 });
    expect(out).toMatchObject({ state: 'partial', commitsRead: 1, commitsTotal: 2, bound: 1 });
    expect(out.reason).toContain('1 of 2 commits read');
  });
});

describe('historyHits', () => {
  const file = (rel, entries, sha = 'aaa') => ({ sha, removedIn: 'bbb', path: rel, lines: new Map(entries) });

  test('ignores a line still present in the working tree, even if re-indented', () => {
    const root = tmpDir();
    fs.writeFileSync(path.join(root, 'a.js'), `    ${SECRET_LINE}\n`);
    expect(historyHits(fakeMod(), root, [file('a.js', [[1, SECRET_LINE]])], fakeResult())).toEqual([]);
  });

  test('reports a repeated removed line once, at the first (newest) commit', () => {
    const files = [file('a.js', [[3, SECRET_LINE]], 'newer'), file('a.js', [[9, SECRET_LINE]], 'older')];
    const hits = historyHits(fakeMod(), tmpDir(), files, fakeResult());
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sha: 'newer', line: 3, type: 'Fake Token' });
  });

  test('drops non-live hits in test and prose files but keeps live ones', () => {
    const files = [file('a.test.js', [[1, SECRET_LINE]]), file('README.md', [[1, SECRET_LINE]])];
    expect(historyHits(fakeMod(), tmpDir(), files, fakeResult())).toEqual([]);
    expect(historyHits(fakeMod({ live: true }), tmpDir(), files, fakeResult())).toHaveLength(2);
  });

  test('maps packed sparse lines back to their original line numbers', () => {
    const entries = [[60000, SECRET_LINE], [60005, `${SECRET_LINE} // second`]];
    const hits = historyHits(fakeMod(), tmpDir(), [file('big.js', entries)], fakeResult());
    expect(hits.map((h) => h.line)).toEqual([60000, 60005]);
  });
});

describe('checkHistory', () => {
  const config = (history, runner = {}) => ({ _runnerOptions: runner, modules: { secrets: { history } } });
  const check = (root, cfg, treeSecrets = 0) => {
    const result = fakeResult();
    checkHistory(fakeMod(), root, result, cfg, treeSecrets, deps);
    return result.checks;
  };

  test('does nothing when disabled or by default in the quick suite', () => {
    expect(check(fixture.repo, config(false))).toEqual([]);
    expect(check(fixture.repo, config(undefined, { suite: 'quick' }))).toEqual([]);
  });

  test('says not applicable for hosted scans', () => {
    const checks = check(fixture.repo, config(true, { hosted: true }));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ name: 'secrets:history', notApplicable: true });
  });

  test('records not checked, noting the tree verdict only when the tree was clean', () => {
    const root = tmpDir();
    const [clean] = check(root, config(true));
    expect(clean).toMatchObject({ notChecked: true, partial: true });
    expect(clean.message.startsWith('working tree checked, no secrets; history not read:')).toBe(true);
    const [dirty] = check(root, config(true), 1);
    expect(dirty.message.startsWith('history not read:')).toBe(true);
  });

  test('raises a warning with rotation details for a removed credential', () => {
    const checks = check(fixture.repo, config(true, { suite: 'quick' }));
    const finding = checks.find((c) => c.passed === false);
    expect(finding.name).toBe(`secrets:history:${fixture.added.slice(0, 8)}:app.js`);
    expect(finding).toMatchObject({ severity: 'warning', file: 'app.js', line: 1 });
    expect(finding.message).toContain(`removed in ${fixture.removed.slice(0, 8)}`);
    expect(finding.details[0].rotation).toBeDefined();
    expect(JSON.stringify(checks)).not.toContain(VALUE);
  });

  test('is not a clean pass when the commit bound makes the read partial', () => {
    const summary = check(fixture.repo, config({ maxCommits: 1 })).find((c) => c.name === 'secrets:history');
    expect(summary).toMatchObject({ notChecked: true, partial: true });
    expect(summary.message).toContain('1 of 2 commits read');
  });
});

describe('secretBlastRadius', () => {
  const fingerprintOf = (v) => crypto.createHash('sha256').update(v).digest('hex').slice(0, 12);

  test('lists the commits that added and removed the value without echoing it', () => {
    const out = secretBlastRadius(fixture.repo, VALUE);
    expect(out.state).toBe('ok');
    expect(out.fingerprint).toBe(fingerprintOf(VALUE));
    expect(out.commits.map((c) => c.sha).sort()).toEqual([fixture.added, fixture.removed].sort());
    for (const c of out.commits) {
      expect(c.path).toBe('app.js');
      expect(c.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  test('searches branches other than the current one', () => {
    const { repo } = leakedRepo();
    const other = ['OTHER', 'BRANCH', 'value77'].join('_');
    run(repo, 'checkout', '-q', '-b', 'side');
    const sha = commitFile(repo, 'side.js', `${other}\n`, 'side');
    run(repo, 'checkout', '-q', '-');
    expect(secretBlastRadius(repo, other).commits).toMatchObject([{ sha, path: 'side.js' }]);
  });

  test('returns ok with no commits for a value never committed', () => {
    const out = secretBlastRadius(fixture.repo, 'never-committed-value');
    expect(out.state).toBe('ok');
    expect(out.commits).toEqual([]);
  });

  test('is not_checked when no value is supplied', () => {
    for (const value of ['', undefined, 42]) {
      expect(secretBlastRadius(fixture.repo, value)).toMatchObject({ state: 'not_checked', fingerprint: null, commits: [] });
    }
  });

  test('is not_checked without usable history, still giving fingerprint and rotation', () => {
    for (const root of [tmpDir(), shallowCloneOf(fixture.repo)]) {
      const out = secretBlastRadius(root, VALUE);
      expect(out).toMatchObject({ state: 'not_checked', fingerprint: fingerprintOf(VALUE), commits: [] });
      expect(out.rotation).toBeDefined();
    }
  });
});
