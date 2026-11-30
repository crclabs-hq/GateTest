'use strict';

// GT-S.18: the patch SLA verdict and the floors generator. Control pairs: every
// "not checked" case sits beside the fresh case that must read ok.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const sla = require('../src/core/patch-sla');
const { generate, nodeFloorFromIndex, postgresFloorFromFeed } = require('../scripts/generate-patch-floors');
const { recordPatchSla } = require('../src/core/doctor');

const NOW = Date.parse('2026-11-21T12:00:00Z');
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function floors(over = {}) {
  return {
    generatedAt: new Date(NOW - 2 * HOUR).toISOString(),
    node: { major: 22, latest: { version: '22.23.5', date: '2026-11-11', security: true }, latestSecurity: { version: '22.23.5', date: '2026-11-11', security: true } },
    postgres: { major: 17, latest: { version: '17.12', date: '2026-11-12' } },
    ...over,
  };
}
const block = (o) => sla.computePatchBlock({ floorsResult: { floors: floors() }, nodeVersion: 'v22.23.5', postgresVersion: '17.12', now: NOW, ...o });

describe('patch block verdicts', () => {
  it('fresh floors and an up-to-date runtime give ok', () => {
    const b = block();
    assert.equal(b.state, 'ok');
    assert.equal(b.node.daysBehind, 0);
    assert.equal(b.postgres.state, 'ok');
    assert.equal(b.node.slaDays, 7);
    assert.equal(b.postgres.slaDays, 3);
  });

  it('a runtime behind a security floor past the clock is breach, with daysBehind', () => {
    const b = block({ nodeVersion: 'v22.23.4' });
    assert.equal(b.node.state, 'breach');
    assert.equal(b.node.daysBehind, 10);
    assert.equal(b.state, 'breach');
  });

  it('behind inside the clock is behind, not breach', () => {
    const now = Date.parse('2026-11-14T12:00:00Z');
    const f = floors({ generatedAt: new Date(now - HOUR).toISOString() });
    const b = block({ floorsResult: { floors: f }, nodeVersion: 'v22.23.4', now });
    assert.equal(b.node.state, 'behind');
    assert.equal(b.node.daysBehind, 3);
  });

  it('postgres minor behind past 72 h is breach', () => {
    const b = block({ postgresVersion: '17.11 (Debian 17.11-1)' });
    assert.equal(b.postgres.state, 'breach');
    assert.equal(b.postgres.daysBehind, 9);
  });

  it('a non-security newer Node release is behind, never breach', () => {
    const f = floors({ node: { major: 22, latest: { version: '22.24.0', date: '2026-10-01', security: false }, latestSecurity: { version: '22.23.5', date: '2026-11-11', security: true } } });
    const b = block({ floorsResult: { floors: f } });
    assert.equal(b.node.state, 'behind');
  });

  it('a stale floors file is not_checked, never ok', () => {
    const f = floors({ generatedAt: new Date(NOW - 49 * HOUR).toISOString() });
    const b = block({ floorsResult: { floors: f } });
    assert.equal(b.state, 'not_checked');
    assert.equal(b.reason, 'floors_stale');
    assert.equal(b.node.state, 'not_checked');
    assert.equal(b.postgres.state, 'not_checked');
  });

  it('a floors file just inside 48 h still counts', () => {
    const f = floors({ generatedAt: new Date(NOW - 47 * HOUR).toISOString() });
    assert.equal(block({ floorsResult: { floors: f } }).state, 'ok');
  });

  it('a missing floors file is not_checked', () => {
    const dir = makeTempDir('patch-sla-');
    const r = sla.readFloors({ candidates: [path.join(dir, 'nope.json')] });
    assert.equal(r.reason, 'floors_missing');
    const b = sla.computePatchBlock({ floorsResult: r, nodeVersion: 'v22.23.5', postgresVersion: '17.12', now: NOW });
    assert.equal(b.state, 'not_checked');
  });

  it('a malformed floors file is not_checked', () => {
    const dir = makeTempDir('patch-sla-');
    const file = path.join(dir, 'f.json');
    fs.writeFileSync(file, '{not json');
    assert.equal(sla.readFloors({ candidates: [file] }).reason, 'floors_unreadable');
  });

  it('an unreadable db version gives postgres not_checked while node is judged', () => {
    const b = block({ postgresVersion: null });
    assert.equal(b.node.state, 'ok');
    assert.equal(b.postgres.state, 'not_checked');
    assert.equal(b.postgres.reason, 'running_version_unreadable');
    assert.equal(b.state, 'not_checked');
  });

  it('readPatchBlock: a throwing query is postgres not_checked, a real one is ok', async () => {
    const boom = async () => { throw new Error('connection refused'); };
    const good = async () => [{ v: '17.12' }];
    const bad = await sla.readPatchBlock({ sql: boom, floorsResult: { floors: floors() }, nodeVersion: 'v22.23.5', now: NOW });
    assert.equal(bad.postgres.state, 'not_checked');
    const fine = await sla.readPatchBlock({ sql: good, floorsResult: { floors: floors() }, nodeVersion: 'v22.23.5', now: NOW });
    assert.equal(fine.state, 'ok');
  });

  it('a Postgres major that differs from the floor is not_checked', () => {
    assert.equal(block({ postgresVersion: '16.9' }).postgres.state, 'not_checked');
  });

  it('the committed floors file parses and has the shape the reader needs', () => {
    const r = sla.readFloors({ candidates: [path.join(__dirname, '..', 'data', 'patch-floors.json')] });
    assert.ok(r.floors, r.reason);
    assert.ok(sla.parseVersion(r.floors.node.latest.version));
    assert.ok(sla.parseVersion(r.floors.postgres.latest.version));
  });
});

describe('doctor patch line', () => {
  it('reports ok at the floor and not checked (info) when the floors are stale', () => {
    const seen = [];
    const rec = (kind, line) => seen.push([kind, line]);
    recordPatchSla(rec, { floorsResult: { floors: floors() }, nodeVersion: 'v22.23.5', postgresVersion: '17.12', now: NOW });
    recordPatchSla(rec, { floorsResult: { floors: floors({ generatedAt: '2020-01-01T00:00:00Z' }) }, nodeVersion: 'v22.23.5', now: NOW });
    recordPatchSla(rec, { floorsResult: { floors: floors() }, nodeVersion: 'v22.23.4', now: NOW });
    assert.equal(seen[0][0], 'ok');
    assert.equal(seen[1][0], 'info');
    assert.match(seen[1][1], /not checked/);
    assert.equal(seen[2][0], 'warn');
    assert.match(seen[2][1], /breach/);
  });
});

describe('generate-patch-floors', () => {
  const nodeIndex = JSON.stringify([
    { version: 'v23.0.0', date: '2026-11-15', security: false },
    { version: 'v22.23.5', date: '2026-11-11', security: true },
    { version: 'v22.23.4', date: '2026-10-20', security: true },
  ]);
  const feed = '<rss><channel><item><title>19.0\n</title><pubDate>Thu, 19 Nov 2026 00:00:00 +0000</pubDate></item>'
    + '<item><title>17.12</title><pubDate>Thu, 12 Nov 2026 00:00:00 +0000</pubDate></item></channel></rss>';
  const okFetch = async (url) => ({ status: 200, headers: new globalThis.Headers(), text: async () => (url.includes('nodejs') ? nodeIndex : feed) });
  const opts = (fetchImpl) => ({ fetchOpts: { fetchImpl, validate: async () => ({ ok: true }) } });

  it('control: online, it writes the newest of the line and the major', async () => {
    const out = path.join(makeTempDir('patch-gen-'), 'f.json');
    const r = await generate({ out, now: NOW, ...opts(okFetch) });
    assert.equal(r.ok, true);
    const written = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(written.node.latest.version, '22.23.5');
    assert.equal(written.postgres.latest.version, '17.12');
    assert.equal(written.postgres.latest.date, '2026-11-12');
  });

  it('offline, it writes nothing and says not checked', async () => {
    const dir = makeTempDir('patch-gen-');
    const out = path.join(dir, 'f.json');
    const r = await generate({ out, now: NOW, ...opts(async () => { throw new Error('getaddrinfo ENOTFOUND'); }) });
    assert.equal(r.ok, false);
    assert.match(r.reason, /^not checked/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a source that answers 503, or a feed without the major, writes nothing', async () => {
    const dir = makeTempDir('patch-gen-');
    const out = path.join(dir, 'f.json');
    const r503 = await generate({ out, ...opts(async () => ({ status: 503, headers: new globalThis.Headers(), text: async () => '' })) });
    assert.equal(r503.ok, false);
    const rNo = await generate({ out, postgresMajor: 14, ...opts(okFetch) });
    assert.equal(rNo.ok, false);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('the CLI exits non-zero when offline', async () => {
    const { main } = require('../scripts/generate-patch-floors');
    const realFetch = globalThis.fetch;
    const realWrite = process.stderr.write;
    globalThis.fetch = async () => { throw new Error('offline'); };
    process.stderr.write = () => true;
    try {
      const dir = makeTempDir('patch-gen-');
      assert.equal(await main(['--out', path.join(dir, 'f.json')]), 1);
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      globalThis.fetch = realFetch;
      process.stderr.write = realWrite;
    }
  });

  it('parsers: node line filter and feed major filter', () => {
    assert.equal(nodeFloorFromIndex(JSON.parse(nodeIndex), 22).latest.version, '22.23.5');
    assert.throws(() => nodeFloorFromIndex(JSON.parse(nodeIndex), 18));
    assert.equal(postgresFloorFromFeed(feed, 17).latest.version, '17.12');
  });
});

describe('the box refreshes the floors by itself (audit A7, 2026-11-30)', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const svc = read('scripts/deploy/systemd/gatetest-patch-floors.service');
  const timer = read('scripts/deploy/systemd/gatetest-patch-floors.timer');
  const web = read('infra/systemd/gatetest-web.service');
  it('the timer is daily, persistent and starts the service; the service writes where the web unit reads', () => {
    assert.match(timer, /^OnCalendar=\*-\*-\* \d\d:\d\d:00$/m);
    assert.match(timer, /^Persistent=true$/m);
    assert.match(timer, /^Unit=gatetest-patch-floors\.service$/m);
    const out = /--out (\S+)/.exec(svc)[1];
    assert.equal(web.match(/^Environment=GATETEST_PATCH_FLOORS=(\S+)$/m)[1], out);
    assert.match(svc, new RegExp(`^ReadWritePaths=${path.dirname(out)}$`, 'm'));
  });
  it('CONTROL: the service is sandboxed, unprivileged and fails on not checked (no || true)', () => {
    assert.match(svc, /^User=gatetest$/m);
    assert.match(svc, /^ProtectSystem=strict$/m);
    assert.match(svc, /^NoNewPrivileges=yes$/m);
    assert.doesNotMatch(svc, /\|\|\s*true/);
  });
  it('the new-box bootstrap installs the pair', () => {
    assert.match(read('scripts/new-box/bootstrap.sh'), /for u in [^;]*patch-floors[^;]*; do/);
  });
});
