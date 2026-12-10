'use strict';

const { describe, test, expect, beforeEach } = require('bun:test');

// The collaborators are stubbed through require.cache only while the subject loads,
// then restored, so the stubs cannot leak into other test files.
const calls = { withheld: [], isPublic: [] };
let withheld = null;
let publicImpl = async () => true;
const FREE_TIER = 'free-tier-stub';

function loadSubject() {
  const stubs = {
    '../website/app/lib/gate-verdict': {
      storedGradeWithheldOf: (row) => {
        calls.withheld.push(row);
        return withheld;
      },
    },
    '../website/app/lib/scan-history-store.js': {
      isPublicRepo: (sql, owner, repo) => {
        calls.isPublic.push([owner, repo]);
        return publicImpl();
      },
      repoUrlIsRepo: (url, owner, repo) => url === `https://github.com/${owner}/${repo}`,
    },
    '../website/app/lib/scan-claim': { FREE_TIER },
  };
  const subjectPath = require.resolve('../website/app/lib/badge-verdict');
  const saved = new Map();
  for (const [request, exports] of Object.entries(stubs)) {
    const id = require.resolve(request);
    saved.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }
  saved.set(subjectPath, require.cache[subjectPath]);
  delete require.cache[subjectPath];
  try {
    return require(subjectPath);
  } finally {
    for (const [id, original] of saved) {
      if (original) require.cache[id] = original;
      else delete require.cache[id];
    }
  }
}

const {
  LABEL_BG,
  BADGE_STALE_DAYS,
  BADGE_STALE_MS,
  STATES,
  verdictOfRow,
  notPublicVerdict,
  loadBadgeVerdict,
} = loadSubject();

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const RECENT = '2026-06-14T12:00:00.000Z';

function row(overrides = {}) {
  return {
    repo_url: 'https://github.com/acme/widget',
    score: 100,
    results: [{ status: 'passed', issues: 0 }],
    completed_at: RECENT,
    created_at: RECENT,
    ...overrides,
  };
}

function fakeSql(rows) {
  const queries = [];
  const sql = async (strings, ...values) => {
    queries.push({ text: strings.join('?'), values });
    return rows;
  };
  sql.queries = queries;
  return sql;
}

beforeEach(() => {
  calls.withheld.length = 0;
  calls.isPublic.length = 0;
  withheld = null;
  publicImpl = async () => true;
});

describe('badge constants', () => {
  test('stale window is 30 days', () => {
    expect(BADGE_STALE_DAYS).toBe(30);
    expect(BADGE_STALE_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  test('each of the five states has its own words', () => {
    expect(Object.keys(STATES).sort()).toEqual(['advisory', 'blocked', 'not_checked', 'not_public', 'passed']);
    expect(new Set(Object.values(STATES).map((s) => s.text)).size).toBe(5);
    expect(STATES.not_checked.text).toBe('NOT CHECKED');
    expect(Object.isFrozen(STATES)).toBe(true);
    expect(LABEL_BG).toBe('darkslategray');
  });

  test('notPublicVerdict carries no score, findings or scan time', () => {
    expect(notPublicVerdict()).toEqual({
      state: 'not_public',
      text: 'not public',
      bg: 'gray',
      reason: 'no public verdict for this repository',
    });
  });
});

describe('verdictOfRow', () => {
  test('no row is not_checked', () => {
    const v = verdictOfRow(null, NOW);
    expect(v.state).toBe('not_checked');
    expect(v.reason).toBe('no completed scan on record');
  });

  test('a complete clean scan is passed with counts', () => {
    expect(verdictOfRow(row(), NOW)).toEqual({
      state: 'passed',
      text: 'passed',
      bg: 'seagreen',
      reason: 'latest scan complete, no findings',
      scannedAt: RECENT,
      score: 100,
      modules: 1,
      failedModules: 0,
      issues: 0,
    });
  });

  test('findings without a failed module are advisory', () => {
    const results = [{ status: 'passed', issues: 2 }, { status: 'warning', issues: '3' }];
    const v = verdictOfRow(row({ score: 80, results }), NOW);
    expect(v.state).toBe('advisory');
    expect(v.issues).toBe(5);
    expect(v.failedModules).toBe(0);
    expect(v.reason).toBe('5 finding(s), none blocking');
  });

  test('any failed module is blocked, whatever the status casing', () => {
    const results = [{ status: 'FAILED', issues: 1 }, { status: 'fail' }, { status: 'passed' }];
    const v = verdictOfRow(row({ score: 40, results }), NOW);
    expect(v.state).toBe('blocked');
    expect(v.failedModules).toBe(2);
    expect(v.modules).toBe(3);
    expect(v.reason).toBe('2 module(s) failed');
  });

  test('non-object module entries are ignored', () => {
    const v = verdictOfRow(row({ results: [null, 'junk', 7, { status: 'passed' }] }), NOW);
    expect(v.modules).toBe(1);
    expect(v.state).toBe('passed');
  });

  test('a score of zero is still a real score', () => {
    const v = verdictOfRow(row({ score: 0, results: [{ status: 'failed' }] }), NOW);
    expect(v.state).toBe('blocked');
    expect(v.score).toBe(0);
  });

  test('a scan exactly at the stale limit is still current', () => {
    const completed_at = new Date(NOW - BADGE_STALE_MS).toISOString();
    expect(verdictOfRow(row({ completed_at }), NOW).state).toBe('passed');
  });

  test('a stale pass is never shown as passed', () => {
    const completed_at = new Date(NOW - BADGE_STALE_MS - 1).toISOString();
    const v = verdictOfRow(row({ completed_at }), NOW);
    expect(v.state).toBe('not_checked');
    expect(v.reason).toBe('latest scan is older than 30 days');
    expect(v.scannedAt).toBe(completed_at);
    expect(v.score).toBeUndefined();
  });

  test('falls back to created_at when completed_at is missing', () => {
    const v = verdictOfRow(row({ completed_at: null }), NOW);
    expect(v.state).toBe('passed');
    expect(v.scannedAt).toBe(RECENT);
  });

  test('an unparseable or absent scan time is not_checked', () => {
    for (const times of [{ completed_at: 'garbage' }, { completed_at: null, created_at: null }]) {
      const v = verdictOfRow(row(times), NOW);
      expect(v.state).toBe('not_checked');
      expect(v.reason).toBe('scan time unknown');
      expect(v.scannedAt).toBeNull();
    }
  });

  test('non-array results are an unreadable record', () => {
    for (const results of [null, undefined, {}, '[]']) {
      const v = verdictOfRow(row({ results }), NOW);
      expect(v.state).toBe('not_checked');
      expect(v.reason).toBe('scan record unreadable');
    }
  });

  test('a missing score is not_checked', () => {
    for (const score of [null, undefined]) {
      const v = verdictOfRow(row({ score }), NOW);
      expect(v.state).toBe('not_checked');
      expect(v.reason).toBe('latest scan did not check everything');
    }
  });

  test('a withheld grade is not_checked and is evaluated as a completed scan', () => {
    withheld = 'scan was cut short';
    const v = verdictOfRow(row(), NOW);
    expect(v.state).toBe('not_checked');
    expect(v.score).toBeUndefined();
    expect(calls.withheld[0].status).toBe('completed');
  });
});

describe('loadBadgeVerdict', () => {
  test('invalid names are not_public without touching the store', async () => {
    const sql = fakeSql([row()]);
    const bad = [['', 'widget'], ['acme', ''], [undefined, 'widget'], ['ac/me', 'widget'], ['acme', 'wid%get']];
    for (const [owner, repo] of bad) {
      expect((await loadBadgeVerdict(sql, owner, repo, NOW)).state).toBe('not_public');
    }
    expect(calls.isPublic).toHaveLength(0);
    expect(sql.queries).toHaveLength(0);
  });

  test('a non-public repository never has its scans read', async () => {
    publicImpl = async () => false;
    const sql = fakeSql([row()]);
    expect(await loadBadgeVerdict(sql, 'acme', 'widget', NOW)).toEqual(notPublicVerdict());
    expect(sql.queries).toHaveLength(0);
  });

  test('queries completed, non-free scans for the repository', async () => {
    const sql = fakeSql([row()]);
    const v = await loadBadgeVerdict(sql, 'acme', 'widget', NOW);
    expect(v.state).toBe('passed');
    expect(sql.queries[0].text).toContain("status = 'completed'");
    expect(sql.queries[0].values).toEqual(['%acme/widget%', FREE_TIER]);
  });

  test('skips look-alike repositories returned by the broad match', async () => {
    const sql = fakeSql([
      row({ repo_url: 'https://github.com/acme/widget-fork' }),
      row({ score: 30, results: [{ status: 'failed' }] }),
    ]);
    const v = await loadBadgeVerdict(sql, 'acme', 'widget', NOW);
    expect(v.state).toBe('blocked');
    expect(v.score).toBe(30);
  });

  test('no exact match is not_checked', async () => {
    const sql = fakeSql([row({ repo_url: 'https://github.com/acme/widget-fork' })]);
    const v = await loadBadgeVerdict(sql, 'acme', 'widget', NOW);
    expect(v.state).toBe('not_checked');
    expect(v.reason).toBe('no completed scan on record');
  });

  test('a failing visibility check fails closed', async () => {
    publicImpl = async () => {
      throw new Error('store down');
    };
    expect(await loadBadgeVerdict(fakeSql([row()]), 'acme', 'widget', NOW)).toEqual(notPublicVerdict());
  });

  test('a failing scan query fails closed', async () => {
    const sql = async () => {
      throw new Error('query failed');
    };
    expect(await loadBadgeVerdict(sql, 'acme', 'widget', NOW)).toEqual(notPublicVerdict());
  });
});
