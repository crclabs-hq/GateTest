// GT-F.110: scan_history readers agree with the writer (status vocabulary, host).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const store = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-history-store.js'));
const { hostDomainOf, repoUrlFor, SCAN_HOSTS, normaliseModuleStatus, countModuleStatuses, getLatestScanForRepo, hashRepoUrl } = store;
const ledger = require('./helpers/schema-ledger');

// The table is created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(8));
afterEach(() => ledger.reset());

// Fake sql that holds rows keyed by repo_hash and matches the repo_hash value.
function fakeSql(rows) {
  return (strings, ...values) => {
    const hit = rows.filter((r) => values.includes(r.repo_hash));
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

describe('GT-F.110 host-explicit score lookup', () => {
  const when = '2026-10-29T00:00:00Z';
  const gl = { repo_hash: hashRepoUrl('https://gluecron.com/acme/api'), tier: 'quick', scannedAt: when, visibility: 'public' };
  const gh = { repo_hash: hashRepoUrl('https://github.com/acme/api'), tier: 'full', scannedAt: '2026-10-01T00:00:00Z', visibility: 'public' };
  it('no host means github only: a newer same-name gluecron row is NOT returned (spoof control)', async () => {
    assert.strictEqual((await getLatestScanForRepo(fakeSql([gl, gh]), 'acme', 'api')).host, 'github.com');
    assert.strictEqual(await getLatestScanForRepo(fakeSql([gl]), 'acme', 'api'), null);
  });
  it('host=gluecron.com returns the gluecron row; a different repo is not found', async () => {
    const hit = await getLatestScanForRepo(fakeSql([gl, gh]), 'acme', 'api', 'gluecron.com');
    assert.strictEqual(hit.host, 'gluecron.com');
    assert.strictEqual(await getLatestScanForRepo(fakeSql([gl]), 'acme', 'other', 'gluecron.com'), null);
  });
  it('an unknown host throws', async () => {
    await assert.rejects(getLatestScanForRepo(fakeSql([gl]), 'acme', 'api', 'evil.example'), /unknown host/);
  });
});

describe('GT-F.110 route uses the shared helpers', () => {
  const route = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'api', 'score', 'route.ts'), 'utf8');
  const lib = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'public-score.ts'), 'utf8');
  const src = route + '\n' + lib;
  it('imports them and holds no private status or host copy', () => {
    assert.match(src, /countModuleStatuses/);
    assert.match(src, /getLatestScanForRepo/);
    assert.doesNotMatch(src, /status === 'pass'/);
    assert.doesNotMatch(src, /https:\/\/github\.com\//);
  });
  it('an unknown host is refused with 400 by checking SCAN_HOSTS', () => {
    assert.match(src, /SCAN_HOSTS/);
    assert.match(route, /canonicalScanHost\(host\)[^\n]*\n\s*return refuse\(format, [^\n]*, 400\);\s*\}[\s\S]*await publicScoreFor\(owner, repo, host\)/);
  });
});

describe('GT-F.110 writer/reader round trip per host', () => {
  for (const jobHost of ['github', 'gluecron']) {
    it(`the writer's URL for a ${jobHost} job is found by the reader for that host only`, async () => {
      const domain = hostDomainOf(jobHost);
      const row = { repo_hash: hashRepoUrl(repoUrlFor(domain, 'acme/api')), tier: 'quick', scannedAt: '2026-10-29T00:00:00Z', visibility: 'public' };
      const hit = await getLatestScanForRepo(fakeSql([row]), 'acme', 'api', domain);
      assert.strictEqual(hit.host, domain);
      const other = SCAN_HOSTS.find((h) => h !== domain);
      assert.strictEqual(await getLatestScanForRepo(fakeSql([row]), 'acme', 'api', other), null);
    });
  }
  it('scan-worker builds its URL through the store, with no host literal of its own', () => {
    const w = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-worker.js'), 'utf8');
    assert.match(w, /repoUrlFor\(hostDomain, repository\)/);
    assert.doesNotMatch(w, /'github\.com'|'gluecron\.com'|`https:\/\/\$\{hostDomain\}/);
  });
});
