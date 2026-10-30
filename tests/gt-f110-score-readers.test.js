// GT-F.110: scan_history readers agree with the writer (status vocabulary, host).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const store = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-history-store.js'));
const { normaliseModuleStatus, countModuleStatuses, getLatestScanForRepo, hashRepoUrl } = store;

// Fake sql that holds rows keyed by repo_hash and honours ANY(hashes).
function fakeSql(rows) {
  return (strings, ...values) => {
    const hashes = values.find(Array.isArray) || [];
    const hit = rows.filter((r) => hashes.includes(r.repo_hash));
    hit.sort((a, b) => new Date(b.scannedAt) - new Date(a.scannedAt));
    return Promise.resolve(hit.slice(0, 1));
  };
}

describe('GT-F.110 status normaliser', () => {
  it('counts the executor vocabulary: passed counts, failed does not', () => {
    const c = countModuleStatuses([
      { status: 'passed' }, { status: 'passed' }, { status: 'failed' }, { status: 'skipped' },
    ]);
    assert.deepStrictEqual(c, { passed: 2, failed: 1, skipped: 1, unknown: 0 });
    assert.strictEqual(normaliseModuleStatus('pass'), 'passed');
  });
  it('an unknown status is unknown, not passed, not dropped; never throws', () => {
    const c = countModuleStatuses([{ status: 'weird' }, { status: 7 }, null, {}, { status: 'passed' }]);
    assert.strictEqual(c.passed, 1);
    assert.strictEqual(c.unknown, 4);
    assert.deepStrictEqual(countModuleStatuses(null), { passed: 0, failed: 0, skipped: 0, unknown: 0 });
  });
});

describe('GT-F.110 host-aware score lookup', () => {
  const when = '2026-10-29T00:00:00Z';
  it('finds a Gluecron-hosted row; a different repo is not found', async () => {
    const rows = [{ repo_hash: hashRepoUrl('https://gluecron.com/acme/api'), tier: 'quick', scannedAt: when }];
    const hit = await getLatestScanForRepo(fakeSql(rows), 'acme', 'api');
    assert.strictEqual(hit.host, 'gluecron.com');
    assert.strictEqual(await getLatestScanForRepo(fakeSql(rows), 'acme', 'other'), null);
  });
  it('a GitHub row is still found, and the newest of two hosts wins', async () => {
    const rows = [
      { repo_hash: hashRepoUrl('https://github.com/acme/api'), scannedAt: '2026-10-01T00:00:00Z' },
      { repo_hash: hashRepoUrl('https://gluecron.com/acme/api'), scannedAt: when },
    ];
    assert.strictEqual((await getLatestScanForRepo(fakeSql(rows), 'acme', 'api')).host, 'gluecron.com');
    assert.strictEqual((await getLatestScanForRepo(fakeSql(rows.slice(0, 1)), 'acme', 'api')).host, 'github.com');
  });
});

describe('GT-F.110 route uses the shared helpers', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'api', 'score', 'route.ts'), 'utf8');
  it('imports them and holds no private status or host copy', () => {
    assert.match(src, /countModuleStatuses/);
    assert.match(src, /getLatestScanForRepo/);
    assert.doesNotMatch(src, /status === 'pass'/);
    assert.doesNotMatch(src, /https:\/\/github\.com\//);
  });
});
