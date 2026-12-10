'use strict';

const { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PLAN_PATH } = require('../src/core/build-plan');
const { RECEIPTS_DIR } = require('../src/core/build-plan-live');
const {
  parseArgs, readGitLog, formatBuildPlan, compactReceipts, formatText, launchView, formatLaunch, main,
} = require('../scripts/ops/build-plan-status');

const LAUNCH_PATH = 'docs/plans/launch-path.json';
const makeTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'build-plan-status-'));
const removeTmp = (dir) => fs.rmSync(dir, { recursive: true, force: true });

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function runMain(argv) {
  let stdout = '';
  let stderr = '';
  const out = spyOn(process.stdout, 'write').mockImplementation((s) => { stdout += s; return true; });
  const err = spyOn(process.stderr, 'write').mockImplementation((s) => { stderr += s; return true; });
  try {
    return { code: main(argv), stdout, stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

describe('parseArgs', () => {
  test('returns defaults for an empty argv', () => {
    expect(parseArgs([])).toEqual({
      json: false, drift: false, compact: false, launch: false, limit: 200, since: null, cwd: process.cwd(),
    });
  });

  test('sets every boolean flag', () => {
    expect(parseArgs(['--json', '--drift', '--compact', '--launch'])).toMatchObject({
      json: true, drift: true, compact: true, launch: true,
    });
  });

  test('accepts both space and equals forms for valued options', () => {
    const spaced = parseArgs(['--limit', '5', '--since', 'HEAD~3', '--cwd', 'some/dir']);
    const joined = parseArgs(['--limit=5', '--since=HEAD~3', '--cwd=some/dir']);
    expect(spaced).toEqual(joined);
    expect(spaced).toMatchObject({ limit: 5, since: 'HEAD~3', cwd: path.resolve('some/dir') });
  });

  test('does not consume the following flag after an equals form', () => {
    expect(parseArgs(['--limit=7', '--json'])).toMatchObject({ limit: 7, json: true });
  });

  test('accepts the limit boundaries', () => {
    expect(parseArgs(['--limit', '1']).limit).toBe(1);
    expect(parseArgs(['--limit', '10000']).limit).toBe(10000);
  });

  test.each(['0', '10001', '-1', '1.5', 'abc', ''])('rejects --limit=%s', (raw) => {
    expect(() => parseArgs([`--limit=${raw}`])).toThrow('--limit must be an integer');
  });

  test.each(['main', 'v1.0.0', 'origin/main..HEAD', 'HEAD^'])('accepts --since %s', (ref) => {
    expect(parseArgs(['--since', ref]).since).toBe(ref);
  });

  test.each([
    '-n1', '--output=/tmp/x', 'a...b', 'a..b..c', '..HEAD', 'HEAD..', 'a..-b', 'HEAD@{1}', 'a b', 'a;ls', '', 'x'.repeat(129),
  ])('rejects unsafe --since value %s', (ref) => {
    expect(() => parseArgs([`--since=${ref}`])).toThrow('unsafe git ref/range');
  });

  test('rejects valued options with a missing value', () => {
    expect(() => parseArgs(['--limit'])).toThrow('--limit must be an integer');
    expect(() => parseArgs(['--since'])).toThrow('unsafe git ref/range');
    expect(() => parseArgs(['--cwd'])).toThrow('--cwd requires a directory path');
    expect(() => parseArgs(['--cwd', '--json'])).toThrow('--cwd requires a directory path');
  });

  test('rejects unknown arguments', () => {
    expect(() => parseArgs(['--nope'])).toThrow('unknown argument: --nope');
  });
});

describe('formatBuildPlan', () => {
  test('writes one compact line per array row with 2-space top-level keys', () => {
    const plan = { version: 1, items: [{ id: 'A', status: 'done' }, { id: 'B', status: 'open' }], decisions: [] };
    expect(formatBuildPlan(plan)).toBe([
      '{',
      '  "version": 1,',
      '  "items": [',
      '    {"id":"A","status":"done"},',
      '    {"id":"B","status":"open"}',
      '  ],',
      '  "decisions": []',
      '}',
      '',
    ].join('\n'));
  });

  test('round-trips through JSON.parse', () => {
    const plan = { meta: { note: 'line1\nline2' }, items: [{ id: 'A', deps: ['B'] }], flag: null };
    expect(JSON.parse(formatBuildPlan(plan))).toEqual(plan);
  });
});

describe('compactReceipts', () => {
  let dir;
  beforeEach(() => { dir = makeTmp(); });
  afterEach(() => { removeTmp(dir); });

  test('is a no-op when there are no receipts', () => {
    const planFile = writeFile(dir, PLAN_PATH, 'original');
    expect(compactReceipts(dir, { items: [] }, [])).toEqual([]);
    expect(fs.readFileSync(planFile, 'utf8')).toBe('original');
  });

  test('rewrites the plan and removes only the listed receipts', () => {
    const planFile = writeFile(dir, PLAN_PATH, 'original');
    const used = writeFile(dir, path.join(RECEIPTS_DIR, 'used.json'), '{}');
    const kept = writeFile(dir, path.join(RECEIPTS_DIR, 'kept.json'), '{}');
    const plan = { items: [{ id: 'A', status: 'done' }] };

    expect(compactReceipts(dir, plan, ['used.json'])).toEqual(['used.json']);
    expect(fs.readFileSync(planFile, 'utf8')).toBe(formatBuildPlan(plan));
    expect(fs.existsSync(used)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.readdirSync(path.dirname(planFile)).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  test('keeps receipts and cleans up the temp file when the plan cannot be replaced', () => {
    const planDir = path.join(dir, PLAN_PATH);
    fs.mkdirSync(planDir, { recursive: true });
    writeFile(planDir, 'occupied', 'x');
    const receipt = writeFile(dir, path.join(RECEIPTS_DIR, 'r.json'), '{}');

    expect(() => compactReceipts(dir, { items: [] }, ['r.json'])).toThrow();
    expect(fs.existsSync(receipt)).toBe(true);
    expect(fs.readdirSync(path.dirname(planDir)).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
});

describe('launchView and formatLaunch', () => {
  let dir;
  beforeEach(() => { dir = makeTmp(); });
  afterEach(() => { removeTmp(dir); });

  test('counts statuses per wave and marks unknown ids as missing', () => {
    writeFile(dir, LAUNCH_PATH, JSON.stringify({
      waves: [
        { id: 'W1', title: 'First', decisions: ['D1', 'D2'], items: ['A', 'B', 'C', 'D', 'Z'] },
        { id: 'W2', title: 'Second', items: ['A'] },
      ],
    }));
    const plan = {
      items: [
        { id: 'A', status: 'done' }, { id: 'B', status: 'in_progress' },
        { id: 'C', status: 'open' }, { id: 'D', status: 'blocked' },
      ],
    };

    const waves = launchView(dir, plan);

    expect(waves[0]).toMatchObject({ id: 'W1', done: 1, in_progress: 1, open: 1, blocked: 1, missing: 1 });
    expect(waves[0].items[4]).toEqual({ id: 'Z', status: 'missing' });
    expect(waves[1]).toMatchObject({ id: 'W2', decisions: [], done: 1, missing: 0 });
    expect(formatLaunch(waves)).toBe([
      'launch path (docs/plans/launch-path.json):',
      '  W1 First: done 1, in_progress 1, open 1, blocked 1, MISSING 1 | decisions: D1, D2',
      '      A=done B=in_progress C=open D=blocked Z=missing',
      '  W2 Second: done 1, in_progress 0, open 0, blocked 0',
      '      A=done',
      '',
    ].join('\n'));
  });

  test('throws when the launch path file is absent', () => {
    expect(() => launchView(dir, { items: [] })).toThrow();
  });
});

describe('formatText', () => {
  const base = () => ({
    status: 'PASSED',
    durationMs: 3,
    gitRange: 'HEAD (last 200)',
    summary: { counts: { total: 2, byStatus: { done: 2 } }, next: {}, waitingOnCraig: [] },
    appliedReceiptIds: [],
    problems: [],
    drift: [],
    compactedFiles: [],
  });

  test('prints only the headline when there is nothing else to report', () => {
    expect(formatText(base())).toBe(
      'build-plan status: PASSED (3ms) | total 2 (done 2, in_progress 0, open 0, blocked 0) | receipts: 0 | drift: 0 item(s) [HEAD (last 200)]\n',
    );
  });

  test('includes every optional section', () => {
    const out = base();
    out.appliedReceiptIds = ['A'];
    out.compactedFiles = ['a.json'];
    out.problems = ['bad receipt'];
    out.drift = [{
      id: 'B',
      status: 'open',
      unrecordedCommits: [
        { pr: 12, shortSha: 'abc1234', date: '2026-01-02' },
        { pr: null, shortSha: 'def5678', date: '2026-01-03' },
      ],
    }];
    out.summary.next = { 1: [{ id: 'C' }, { id: 'D' }] };
    out.summary.waitingOnCraig = [{ id: 'DEC-1' }];

    const text = formatText(out);

    expect(text).toContain('applied receipts: A\n');
    expect(text).toContain('compacted receipts: a.json\n');
    expect(text).toContain('problems:\n  - bad receipt\n');
    expect(text).toContain('  - B [open]: #12 abc1234 (2026-01-02), def5678 (2026-01-03)\n');
    expect(text).toContain('  phase 1: C, D\n');
    expect(text).toContain('waiting on Craig (1): DEC-1\n');
  });
});

describe.skipIf(Boolean(process.env.GIT_DIR))('readGitLog', () => {
  let dir;
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: dir, stdio: 'ignore' });

  beforeAll(() => {
    dir = makeTmp();
    git('init');
    for (const subject of ['first', 'second', 'third']) git('commit', '--allow-empty', '-m', subject);
  });
  afterAll(() => { removeTmp(dir); });

  const subjects = (text) => text.trim().split('\n').map((line) => line.split('\t')[2]);

  test('returns tab-separated sha, date and subject, newest first', () => {
    const res = readGitLog(dir);
    expect(res.range).toBe('HEAD (last 200)');
    expect(subjects(res.text)).toEqual(['third', 'second', 'first']);
    expect(res.text.split('\n')[0]).toMatch(/^[0-9a-f]{40,64}\t\d{4}-\d{2}-\d{2}\tthird$/);
  });

  test('honours the limit', () => {
    expect(subjects(readGitLog(dir, { limit: 1 }).text)).toEqual(['third']);
  });

  test('expands a single ref to ref..HEAD', () => {
    const res = readGitLog(dir, { since: 'HEAD~2' });
    expect(res.range).toBe('HEAD~2..HEAD');
    expect(subjects(res.text)).toEqual(['third', 'second']);
  });

  test('uses an explicit range as given', () => {
    const res = readGitLog(dir, { since: 'HEAD~2..HEAD~1' });
    expect(res.range).toBe('HEAD~2..HEAD~1');
    expect(subjects(res.text)).toEqual(['second']);
  });

  test('validates options even when called directly', () => {
    expect(() => readGitLog(dir, { limit: 0 })).toThrow('--limit must be an integer');
    expect(() => readGitLog(dir, { since: '--all' })).toThrow('unsafe git ref/range');
  });
});

describe('main failure paths', () => {
  let dir;
  beforeEach(() => { dir = makeTmp(); });
  afterEach(() => { removeTmp(dir); });

  test('exits 2 and reports a bad argument on stderr', () => {
    const res = runMain(['--bogus']);
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('NOT CHECKED: unknown argument: --bogus\n');
  });

  test('reports a bad argument as JSON when --json is present', () => {
    const res = runMain(['--json', '--bogus']);
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'NOT CHECKED', reason: 'unknown argument: --bogus' });
  });

  test('exits 2 when the plan file is missing', () => {
    const res = runMain(['--cwd', dir]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`NOT CHECKED: ${PLAN_PATH} unreadable`);
  });

  test('exits 2 when git log fails', () => {
    writeFile(dir, PLAN_PATH, JSON.stringify({ items: [] }));
    const res = runMain(['--json', '--cwd', dir, '--since', 'no-such-ref-for-test']);
    expect(res.code).toBe(2);
    const body = JSON.parse(res.stdout);
    expect(body.status).toBe('NOT CHECKED');
    expect(body.reason).toStartWith('git log failed:');
  });
});
