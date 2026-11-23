'use strict';
/**
 * GT-D.1, adoption measurement. The proofs, each with its control:
 *
 *   - a planted event appears in the per-channel weekly counts, and a re-sent
 *     one is not counted twice;
 *   - an opted-out client sends nothing (the network stub sees zero calls) and
 *     creates no install id file; the same client with telemetry ON sends the
 *     id (the positive control that makes the zero meaningful);
 *   - `?ref=` is on each emitted link type, and every channel used anywhere in
 *     source is a member of the one list;
 *   - the public stats say "not checked" with a reason, never zeros, when the
 *     ledger cannot be read;
 *   - the first-run notice, --telemetry-status and the privacy page all say the
 *     install id exists.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

const attribution = require('../src/core/attribution');
const installId = require('../src/core/install-id');
const uploader = require('../src/core/telemetry-uploader');
const notice = require('../src/core/telemetry-notice');
const adoption = require('../website/app/lib/adoption-events');
const adoptionRef = require('../website/app/lib/adoption-ref');
const facts = require('../website/app/legal/_facts');
const ledger = require('./helpers/schema-ledger');

// The table is created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// ── a tiny in-memory stand-in for the tagged-template sql ─────────────────
// It implements exactly what adoption-events.js asks of Postgres: the unique
// (event, subject) index and the weekly GROUP BY. It tests our JavaScript,
// not Postgres; the SQL text itself is pinned below.
function fakeSql(opts = {}) {
  const rows = [];
  let id = 0;
  const sql = async (strings, ...values) => {
    if (opts.failWith) throw new Error(opts.failWith);
    const text = strings.join('?');
    if (/^\s*CREATE /i.test(text)) { sql.ddl += 1; return []; }
    if (/INSERT INTO adoption_events/i.test(text)) {
      const [event, channel, subject, occurredAt] = values;
      if (subject && rows.some((r) => r.event === event && r.subject === subject)) return [];
      rows.push({ id: ++id, occurred_at: new Date(occurredAt), event, channel, subject });
      return [{ id }];
    }
    if (/FROM adoption_events/i.test(text)) {
      const days = values[0];
      const since = Date.now() - days * 86400000;
      const groups = new Map();
      for (const r of rows) {
        if (r.occurred_at.getTime() <= since) continue;
        const d = new Date(Date.UTC(r.occurred_at.getUTCFullYear(), r.occurred_at.getUTCMonth(), r.occurred_at.getUTCDate()));
        d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday
        const week = d.toISOString().slice(0, 10);
        const key = `${week}|${r.channel}|${r.event}`;
        groups.set(key, (groups.get(key) || 0) + 1);
      }
      return [...groups.entries()].map(([k, n]) => {
        const [week, channel, event] = k.split('|');
        return { week, channel, event, n };
      });
    }
    throw new Error(`unexpected query: ${text.slice(0, 60)}`);
  };
  sql.rows = rows;
  sql.ddl = 0; // CREATE statements issued
  return sql;
}

describe('withRef — the one way a link gets its channel', () => {
  it('adds ?ref= to a bare origin, a path and a path with a query, keeping the fragment', () => {
    assert.strictEqual(attribution.withRef('https://example.test', 'badge'), 'https://example.test/?ref=badge');
    assert.strictEqual(attribution.withRef('https://example.test/playground', 'share'), 'https://example.test/playground?ref=share');
    assert.strictEqual(attribution.withRef('https://example.test/p?s=abc#top', 'share'), 'https://example.test/p?s=abc&ref=share#top');
  });

  it('replaces an existing ref instead of stacking a second one', () => {
    assert.strictEqual(attribution.withRef('https://example.test/p?ref=cli&x=1', 'badge'), 'https://example.test/p?x=1&ref=badge');
  });

  it('refuses a channel that is not on the list (a typo cannot ship a link with no attribution)', () => {
    assert.throws(() => attribution.withRef('https://example.test', 'made-up'), TypeError);
    assert.throws(() => attribution.withRef('https://example.test', undefined), TypeError);
  });

  it('the three copies (engine, website, shipped lib/) are byte-identical, so there is one definition', () => {
    const engine = read('src/core/attribution.js');
    assert.strictEqual(read('website/app/lib/attribution.js'), engine);
    assert.strictEqual(read('lib/attribution.js'), engine);
  });

  it('refOf is a closed list: hostile text is null, case is folded', () => {
    assert.strictEqual(attribution.refOf('BADGE'), 'badge');
    assert.strictEqual(attribution.refOf('<script>alert(1)</script>'), null);
    assert.strictEqual(attribution.refOf('badge&evil=1'), null);
    assert.strictEqual(attribution.refOf(42), null);
  });
});

describe('adoption events — a planted event shows up per channel', () => {
  it('a planted playground event is in the weekly counts under its channel (and not under another)', async () => {
    const sql = fakeSql();
    const out = await adoption.recordAdoptionEvent({ event: 'playground', channel: 'badge' }, { sql });
    assert.strictEqual(out.recorded, true);
    const weekly = await adoption.weeklyAdoption({}, { sql });
    assert.strictEqual(weekly.state, 'checked');
    assert.strictEqual(weekly.weeks.length, 1);
    const ch = weekly.weeks[0].channels;
    assert.strictEqual(ch.badge.playground, 1);
    assert.strictEqual(ch.share, undefined, 'control: nothing is booked under a channel nobody planted');
  });

  it('an unknown channel is booked as unattributed, never as free text', async () => {
    const sql = fakeSql();
    await adoption.recordAdoptionEvent({ event: 'claim', channel: 'evil <b>' }, { sql });
    const weekly = await adoption.weeklyAdoption({}, { sql });
    assert.deepStrictEqual(Object.keys(weekly.weeks[0].channels), ['unattributed']);
  });

  it('an event name outside the list is not booked', async () => {
    const sql = fakeSql();
    const out = await adoption.recordAdoptionEvent({ event: 'pageview', channel: 'badge' }, { sql });
    assert.deepStrictEqual(out, { recorded: false, reason: 'invalid-event' });
    assert.strictEqual(sql.rows.length, 0);
  });

  it('a local install books install + first_scan once per install id, under the surface of its first record', async () => {
    const sql = fakeSql();
    const id = '0d9f6a1e-5b3c-4e2a-9f10-6a7b8c9d0e1f';
    const first = await adoption.recordLocalInstall({ installId: id, records: [{ surface: 'mcp' }] }, { sql });
    assert.strictEqual(first.state, 'recorded');
    const again = await adoption.recordLocalInstall({ installId: id, records: [{ surface: 'mcp' }] }, { sql });
    assert.strictEqual(again.state, 'already_known', 'a re-sent upload counts nothing');
    const weekly = await adoption.weeklyAdoption({}, { sql });
    assert.deepStrictEqual(weekly.weeks[0].channels, { mcp: { install: 1, first_scan: 1 } });
  });

  it('two different install ids are two installs', async () => {
    const sql = fakeSql();
    await adoption.recordLocalInstall({ installId: '0d9f6a1e-5b3c-4e2a-9f10-6a7b8c9d0e1f', records: [{ surface: 'cli' }] }, { sql });
    await adoption.recordLocalInstall({ installId: '1d9f6a1e-5b3c-4e2a-9f10-6a7b8c9d0e1f', records: [{ surface: 'cli' }] }, { sql });
    const weekly = await adoption.weeklyAdoption({}, { sql });
    assert.strictEqual(weekly.weeks[0].channels.cli.install, 2);
  });

  it('an upload with no install id (an opted-out or older client) counts nothing', async () => {
    const sql = fakeSql();
    const out = await adoption.recordLocalInstall({ installId: undefined, records: [{ surface: 'cli' }] }, { sql });
    assert.strictEqual(out.state, 'no_install_id');
    assert.strictEqual((await adoption.recordLocalInstall({ installId: 'not-a-uuid', records: [] }, { sql })).state, 'no_install_id');
    assert.strictEqual(sql.rows.length, 0);
  });

  it('the stored subject is a hash: the raw id, scan id or session id never reaches the table', async () => {
    const sql = fakeSql();
    const raw = '0d9f6a1e-5b3c-4e2a-9f10-6a7b8c9d0e1f';
    await adoption.recordLocalInstall({ installId: raw, records: [{ surface: 'cli' }] }, { sql });
    await adoptionRef.trackFunnel(null, 'checkout', { kind: 'checkout', id: 'cs_test_secret' }, { sql });
    for (const r of sql.rows) {
      assert.match(r.subject, /^[0-9a-f]{64}$/);
      assert.ok(!JSON.stringify(r).includes(raw) && !JSON.stringify(r).includes('cs_test_secret'));
    }
  });

  it('funnel events carry the channel the page sent in x-gt-ref, else unattributed', async () => {
    const sql = fakeSql();
    const headers = (v) => ({ get: (n) => (n === attribution.REF_HEADER ? v : null) });
    await adoptionRef.trackFunnel(headers('pr-comment'), 'app_install', { kind: 'installation', id: 123 }, { sql });
    await adoptionRef.trackFunnel(headers('nonsense'), 'app_install', { kind: 'installation', id: 124 }, { sql });
    await adoptionRef.trackFunnel(headers(null), 'playground', undefined, { sql });
    const ch = (await adoption.weeklyAdoption({}, { sql })).weeks[0].channels;
    assert.strictEqual(ch['pr-comment'].app_install, 1);
    assert.strictEqual(ch.unattributed.app_install, 1);
    assert.strictEqual(ch.unattributed.playground, 1);
  });

  it('a replayed funnel event with the same subject (a re-run webhook, a second claim) is booked once', async () => {
    const sql = fakeSql();
    for (let i = 0; i < 3; i++) {
      await adoptionRef.trackFunnel(null, 'claim', { kind: 'scan', id: 'scn_abc' }, { sql });
    }
    assert.strictEqual(sql.rows.length, 1);
  });

  it('the store owns no DDL (the migration runner does); hash-only subject, unique (event, subject) lives in the baseline', () => {
    const src = read('website/app/lib/adoption-events.js');
    assert.doesNotMatch(src, /CREATE\s+TABLE/i);
    assert.doesNotMatch(src, /CREATE\s+(UNIQUE\s+)?INDEX/i);
    const baseline = read('website/migrations/schema/0001_baseline.sql');
    assert.match(baseline, /CREATE TABLE IF NOT EXISTS adoption_events/);
    assert.match(baseline, /CREATE UNIQUE INDEX IF NOT EXISTS idx_adoption_events_subject ON adoption_events \(event, subject\)/);
    assert.match(src, /ON CONFLICT DO NOTHING/);
  });
});

describe('the public numbers say "not checked", never zero, when the ledger cannot be read', () => {
  it('a failing database is not_checked with a reason and no weeks', async () => {
    const out = await adoption.weeklyAdoption({}, { sql: fakeSql({ failWith: 'connection refused' }) });
    assert.strictEqual(out.state, 'not_checked');
    assert.strictEqual(out.reason, 'read-failed');
    assert.strictEqual(out.weeks, undefined, 'no zeros');
    assert.ok(!JSON.stringify(out).includes('connection refused'), 'the error text is not exposed');
  });

  it('no database configured is not_checked', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const out = await adoption.weeklyAdoption({});
      assert.deepStrictEqual(out, { state: 'not_checked', reason: 'no-database' });
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  it('control: a readable ledger with nothing in it is "checked, none" (an empty list, a real answer)', async () => {
    const out = await adoption.weeklyAdoption({}, { sql: fakeSql() });
    assert.deepStrictEqual(out, { state: 'checked', window_weeks: adoption.DEFAULT_WEEKS, weeks: [] });
  });

  it('/api/stats/public returns adoption: null + adoption_state not_checked on the unreadable path, in both of its answers', () => {
    const src = read('website/app/api/stats/public/route.ts');
    assert.match(src, /weeklyAdoption\(\)/);
    assert.match(src, /dbLimiter\(\{ namespace: "stats-public", preset: "publicApi"/);
    assert.ok(src.indexOf('_statsLimiter.guard(req)') < src.indexOf('weeklyAdoption()'), 'the limit is checked before any database work');
    assert.match(src, /adoption: null, adoption_state: "not_checked", adoption_reason: adoption\.reason/);
    // Both the success and the legacy "stats unavailable" response carry the fields.
    assert.strictEqual((src.match(/\.\.\.adoptionFields/g) || []).length, 2);
  });

  it('shapeWeekly orders newest week first and sums repeated rows', () => {
    const weeks = adoption.shapeWeekly([
      { week: '2026-10-19', channel: 'cli', event: 'install', n: 2 },
      { week: '2026-10-26', channel: 'cli', event: 'install', n: 1 },
      { week: '2026-10-26', channel: 'cli', event: 'install', n: 4 },
      { week: '2026-10-26', channel: 'bogus', event: 'first_scan', n: 1 },
      { week: '2026-10-26', channel: 'cli', event: 'not-an-event', n: 9 },
    ]);
    assert.deepStrictEqual(weeks.map((w) => w.week_start), ['2026-10-26', '2026-10-19']);
    assert.strictEqual(weeks[0].channels.cli.install, 5);
    assert.strictEqual(weeks[0].channels.unattributed.first_scan, 1);
    assert.strictEqual(weeks[0].channels.cli['not-an-event'], undefined);
  });
});

describe('the install id and the one consent gate', () => {
  const saved = {};
  const KEYS = ['GATETEST_TELEMETRY', 'GATETEST_NO_TELEMETRY', 'GATETEST_OFFLINE', 'GATETEST_TELEMETRY_DIR', 'GATETEST_API_KEY'];
  function setEnv(env) {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    Object.assign(process.env, env);
  }
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  function buffer(dir) {
    const file = path.join(dir, 'scan-findings.jsonl');
    fs.writeFileSync(file, JSON.stringify({ eventId: 'e', source: 'cli', surface: 'cli', modules: [], rules: [] }) + '\n');
    return file;
  }

  it('telemetry ON: one upload carries a random UUID installId, and the file now exists', async () => {
    setEnv({ GATETEST_TELEMETRY: '1' });
    const dir = makeTempDir('gt-d1-on-');
    const idFile = path.join(dir, 'install-id');
    const calls = [];
    const r = await uploader.flush({ filePath: buffer(dir), installIdFile: idFile, _fetch: async (url, init) => { calls.push(JSON.parse(init.body)); return { status: 200 }; } });
    assert.strictEqual(r.uploaded, 1);
    assert.strictEqual(calls.length, 1);
    assert.match(calls[0].installId, UUID);
    assert.strictEqual(fs.readFileSync(idFile, 'utf-8').trim(), calls[0].installId);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(idFile).mode & 0o077, 0, 'owner-only file');
  });

  it('the id is stable across uploads, and a deleted file mints a different, unrelated one', async () => {
    setEnv({ GATETEST_TELEMETRY: '1' });
    const dir = makeTempDir('gt-d1-stable-');
    const idFile = path.join(dir, 'install-id');
    const a = installId.resolveInstallId({ file: idFile, env: process.env });
    const b = installId.resolveInstallId({ file: idFile, env: process.env });
    assert.strictEqual(a.id, b.id);
    fs.rmSync(idFile);
    const c = installId.resolveInstallId({ file: idFile, env: process.env });
    assert.notStrictEqual(c.id, a.id);
    assert.match(c.id, UUID);
  });

  for (const [label, env, withConfig] of [
    ['GATETEST_TELEMETRY=0', { GATETEST_TELEMETRY: '0' }, false],
    ['GATETEST_NO_TELEMETRY=1', { GATETEST_NO_TELEMETRY: '1' }, false],
    ['.gatetest.json telemetry:false', {}, true],
    ['GATETEST_OFFLINE=1 (offline can never be overridden upward)', { GATETEST_OFFLINE: '1', GATETEST_TELEMETRY: '1' }, false],
  ]) {
    it(`opted out via ${label}: the network stub sees zero calls and no install id file is created`, async () => {
      setEnv(env);
      const dir = makeTempDir('gt-d1-off-');
      const project = makeTempDir('gt-d1-proj-');
      if (withConfig) fs.writeFileSync(path.join(project, '.gatetest.json'), JSON.stringify({ telemetry: false }));
      const idFile = path.join(dir, 'install-id');
      let calls = 0;
      const r = await uploader.flush({ filePath: buffer(dir), installIdFile: idFile, projectRoot: project, _fetch: async () => { calls++; return { status: 200 }; } });
      assert.strictEqual(calls, 0);
      assert.strictEqual(r.uploaded, 0);
      assert.strictEqual(fs.existsSync(idFile), false, 'the id is created only while telemetry is on');
    });
  }

  it('an id left from an earlier consent is not sent once telemetry is off', async () => {
    setEnv({ GATETEST_TELEMETRY: '0' });
    const dir = makeTempDir('gt-d1-left-');
    const idFile = path.join(dir, 'install-id');
    fs.writeFileSync(idFile, '0d9f6a1e-5b3c-4e2a-9f10-6a7b8c9d0e1f\n');
    let calls = 0;
    await uploader.flush({ filePath: buffer(dir), installIdFile: idFile, _fetch: async () => { calls++; return { status: 200 }; } });
    assert.strictEqual(calls, 0);
    assert.deepStrictEqual(installId.resolveInstallId({ file: idFile, env: process.env }), { id: null, reason: 'opted-out' });
  });

  it('an empty buffer uploads nothing and creates no id (the id exists only for a machine that actually uploads)', async () => {
    setEnv({ GATETEST_TELEMETRY: '1' });
    const dir = makeTempDir('gt-d1-empty-');
    const idFile = path.join(dir, 'install-id');
    const r = await uploader.flush({ filePath: path.join(dir, 'nothing.jsonl'), installIdFile: idFile, _fetch: async () => { throw new Error('must not be called'); } });
    assert.strictEqual(r.reason, 'empty');
    assert.strictEqual(fs.existsSync(idFile), false);
  });

  it('the id lives at <home>/.gatetest/install-id in production and the privacy page names that exact path', () => {
    const { telemetryDir } = require('../src/core/telemetry-home');
    const prodEnv = {}; // no NODE_TEST_CONTEXT, no GATETEST_TELEMETRY_DIR
    assert.strictEqual(path.basename(installId.installIdFile(prodEnv)), 'install-id');
    assert.strictEqual(path.basename(telemetryDir(prodEnv)), '.gatetest');
    assert.strictEqual(facts.TELEMETRY_INSTALL_ID_PATH, '~/.gatetest/install-id');
  });

  it('nothing in the id derives from the machine: the module reads no hostname, user, path or network interface', () => {
    const src = read('src/core/install-id.js');
    for (const word of ['hostname', 'userInfo', 'networkInterfaces', 'machineId', 'cwd(', 'process.argv']) {
      assert.ok(!src.includes(word), `install-id.js must not touch ${word}`);
    }
    assert.match(src, /crypto\.randomUUID\(\)/);
  });
});

describe('the words: first-run notice, --telemetry-status, privacy page', () => {
  it('the first-run notice says the install id exists, what it is not, and how to reset it', () => {
    const text = notice.noticeLines({ host: 'gatetest.io', allowed: true }).join('\n');
    assert.ok(text.includes(notice.INSTALL_ID_SENTENCE));
    assert.match(notice.INSTALL_ID_SENTENCE, /random UUID/);
    assert.match(notice.INSTALL_ID_SENTENCE, /not derived from your machine/);
    assert.ok(notice.INSTALL_ID_SENTENCE.includes(facts.TELEMETRY_INSTALL_ID_PATH));
  });

  it('--telemetry-status mentions the install id whether telemetry is on or off', () => {
    const on = notice.telemetryStatusLines(undefined, { GATETEST_TELEMETRY: '1', GATETEST_TELEMETRY_DIR: makeTempDir('gt-d1-st-') }).join('\n');
    const off = notice.telemetryStatusLines(undefined, { GATETEST_TELEMETRY: '0' }).join('\n');
    assert.match(on, /Install ID: not created yet/);
    assert.match(off, /Install ID: not created and not sent while telemetry is off/);
    assert.ok(on.includes(notice.INSTALL_ID_SENTENCE) && off.includes(notice.INSTALL_ID_SENTENCE));
  });

  it('a machine that saw the older notice is told once about the id; the same machine is not told twice', () => {
    const dir = makeTempDir('gt-d1-notice-');
    const marker = path.join(dir, '.telemetry-notice-shown');
    fs.writeFileSync(marker, '2026-09-01T00:00:00.000Z'); // the version-1 marker: a bare timestamp
    const target = { host: 'gatetest.io', allowed: true, url: 'https://gatetest.io/api/telemetry/scan' };
    const out = [];
    assert.strictEqual(notice.maybeNoticeTelemetry({ write: (t) => out.push(t), marker, target }), true);
    assert.ok(out.join('').includes('Install ID'));
    assert.ok(fs.readFileSync(marker, 'utf-8').startsWith(`v${notice.NOTICE_VERSION} `));
    assert.strictEqual(notice.maybeNoticeTelemetry({ write: (t) => out.push(t), marker, target }), false);
  });

  it('the privacy page states the install id, the funnel counts, that no cookie carries the channel, and the opt-out', () => {
    const src = read('website/app/legal/privacy/privacy-content.ts');
    assert.match(src, /\*\*Install count\.\*\*/);
    assert.ok(src.includes('${F.TELEMETRY_INSTALL_ID_PATH}'));
    assert.match(src, /random UUID/);
    assert.match(src, /SHA-256 hash/);
    assert.match(src, /created and sent only while telemetry is on/);
    assert.match(src, /\*\*Website funnel counts\.\*\*/);
    assert.match(src, /no cookie and no browser storage/);
    assert.match(src, /\/api\/stats\/public/);
    assert.match(read('website/app/legal/privacy/privacy-content-2.ts'), /counting installs and funnel steps from anonymous telemetry/);
  });

  it('the cookie policy is untouched: attribution adds no cookie and no storage key', () => {
    for (const rel of ['website/app/lib/adoption-client.ts', 'website/app/lib/adoption-ref.js', 'website/app/lib/adoption-events.js', 'website/app/lib/adoption-track.ts']) {
      const src = read(rel).replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(src, /document\.cookie|localStorage|sessionStorage|Set-Cookie|cookies\(\)/, `${rel} must not store the channel`);
    }
  });
});

describe('?ref= is on every emitted link type', () => {
  it('PR comment: the report link and the footer carry ref=pr-comment', () => {
    const { buildMarkdownComment } = require('../website/app/lib/github-callback');
    const body = buildMarkdownComment('o/r', 'a'.repeat(40), { totalIssues: 0, modules: [] }, 'https://example.test/scan/status', 'advisory');
    assert.match(body, /\[View full report\]\(https:\/\/example\.test\/scan\/status\?ref=pr-comment\)/);
    assert.match(body, /Posted by \[GateTest\]\(https?:\/\/[^)\s]+\?ref=pr-comment\)/);
  });

  it('fix PR body footer carries ref=pr-comment', () => {
    const { composePrBody } = require('../website/app/lib/pr-composer');
    const body = composePrBody({
      fixes: [{ file: 'src/a.js', original: 'a', fixed: 'b', issues: ['x'] }],
      errors: [], syntaxGate: { summary: 'ok' }, scannerGate: { summary: 'ok' }, testGen: { summary: 'none' },
    });
    assert.match(body, /<a href="https?:\/\/[^"]+\?ref=pr-comment">GateTest<\/a>/);
  });

  it('share page: the report URL carries ref=share after the share data, so `?s=` readers still work', () => {
    const { buildReportUrl } = require('../website/app/lib/web-scan-share');
    const url = buildReportUrl({ a: 1 }, 'https://example.test');
    assert.match(url, /^https:\/\/example\.test\/web\?s=[A-Za-z0-9_-]+&ref=share$/);
  });

  // The badge, playground, preview, score, MCP, usage and SARIF call sites are
  // TypeScript, a .mjs server or a CLI entry that cannot be required in a plain
  // test, so each is pinned at its source: the emitting line names its channel.
  const SITES = [
    ['README badge embeds (the badge page and the playground print these)', 'website/app/lib/badge-embed.js', /withRef\(siteUrl\(`\$\{BADGE_LINK_PATH\}\/\$\{ownerRepo\}`\), 'badge'\)/],
    ['playground badge snippet', 'website/app/playground/page.tsx', /badgeMarkdown\(/],
    ['playground share link', 'website/app/playground/page.tsx', /withRef\(shareUrl, "share"\)/],
<<<<<<< Updated upstream
    ['scan preview badge', 'website/app/scan/preview/PreviewResults.tsx', /withRef\(siteUrl\(`\/score\/\$\{repoSlug\}`\), "badge"\)/],
    ['score API readme snippet', 'website/app/lib/public-score.ts', /withRef\(badgeUrl\(`\/score\/\$\{owner\}\/\$\{repo\}`\), "badge"\)/],
=======
    ['scan preview badge', 'website/app/scan/preview/PreviewResults.tsx', /badgeEmbedMarkdown\(repoSlug\)/],
    ['score API readme snippet', 'website/app/api/score/route.ts', /withRef\(badgeUrl\(`\/score\/\$\{owner\}\/\$\{repo\}`\), "badge"\)/],
>>>>>>> Stashed changes
    ['MCP badge snippet', 'bin/gatetest-mcp.mjs', /withRef\(API_BASE_URL, 'badge'\)/],
    ['MCP subscribe link', 'bin/gatetest-mcp.mjs', /withRef\(siteUrl\('\/mcp'\), 'mcp'\)/],
    ['SARIF tool URL', 'src/reporters/sarif-reporter.js', /informationUri: withRef\(siteUrl\(\), 'sarif'\)/],
    ['CLI usage links', 'bin/gatetest-usage.js', /withRef\(siteUrl\('\/docs\/api'\), 'cli'\)/],
    ['hosted PR comment (app server)', 'src/app-server.js', /\[GateTest\]\(\$\{withRef\(siteUrl\(\), 'pr-comment'\)\}\)/],
    ['commit status target', 'website/app/lib/github-callback.js', /withRef\(`\$\{baseUrl\}\/scan\/status`, 'report'\)/],
  ];
  for (const [label, rel, re] of SITES) {
    it(`${label} (${rel}) names its channel`, () => {
      assert.match(read(rel), re);
    });
  }

  it('every channel passed to withRef anywhere in source is on the one list', () => {
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = path.posix.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.next') walk(rel); }
        else if (/\.(js|mjs|ts|tsx)$/.test(e.name)) files.push(rel);
      }
    };
    for (const d of ['src', 'bin', 'website/app']) walk(d);
    let seen = 0;
    for (const rel of files) {
      const src = read(rel);
      for (const m of src.matchAll(/withRef\([^;\n]*?,\s*['"]([^'"]+)['"]\)/g)) {
        seen++;
        assert.ok(attribution.REF_CHANNELS.includes(m[1]), `${rel}: withRef channel "${m[1]}" is not in REF_CHANNELS`);
      }
    }
    assert.ok(seen >= 15, `anti-vacuity: expected to find the emitting call sites, found ${seen}`);
  });

  it('no gatetest.io literal was written to add attribution (the domain stays in siteUrl())', () => {
    for (const rel of ['src/core/attribution.js', 'website/app/lib/adoption-events.js', 'website/app/lib/adoption-ref.js', 'website/app/lib/adoption-client.ts']) {
      assert.doesNotMatch(read(rel), /gatetest\.(io|ai)/, rel);
    }
  });
});

describe('funnel hooks are wired where the step happens', () => {
  const HOOKS = [
    ['playground scan', 'website/app/api/playground/scan/route.ts', /trackFunnel\(req, "playground"/],
    ['playground stream', 'website/app/api/playground/scan/stream/route.ts', /trackFunnel\(req, "playground"/],
    ['claim', 'website/app/api/scans/claim/route.ts', /trackFunnel\(req, "claim"/],
    ['checkout', 'website/app/api/checkout/route.ts', /trackFunnel\(req, "checkout", \{ kind: "checkout", id: session\.id \}\)/],
    ['App install', 'website/app/api/github/callback/route.ts', /trackInstallation\(req, "app_install", installationId, verify\)/],
    ['App first scan', 'website/app/api/github/callback/route.ts', /trackInstallation\(req, "app_first_scan", installationId, verify\)/],
    ['telemetry ingest', 'website/app/api/telemetry/scan/route.ts', /recordLocalInstall\(/],
  ];
  for (const [label, rel, re] of HOOKS) {
    it(`${label} books its event`, () => assert.match(read(rel), re));
  }

  it('the client repeats the channel on the calls that book a step', () => {
    for (const rel of ['website/app/components/Pricing.tsx', 'website/app/checkout/page.tsx', 'website/app/scan/status/page.tsx', 'website/app/components/SaveScan.tsx', 'website/app/playground/page.tsx']) {
      assert.match(read(rel), /\.\.\.refHeaders\(\)/, rel);
    }
  });

  it('the telemetry ingest books the install only after the telemetry itself persisted', () => {
    const src = read('website/app/api/telemetry/scan/route.ts');
    assert.ok(src.indexOf('recordScanBatch(records)') < src.indexOf('_recordInstall(body.installId'));
  });
});

// ── review fixes (PR 7285) ────────────────────────────────────────────────

/** Capture console.warn for the duration of fn (so refusals are asserted, not printed). */
async function withWarnings(fn) {
  const saved = console.warn;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try { await fn(lines); } finally { console.warn = saved; }
}

/** A stand-in for GitHub's `GET /app/installations/{id}`: only the `real` ids exist. */
function fakeGithub(real, calls = []) {
  return {
    createAppJwt: () => 'app.jwt.stub',
    githubApi: async (method, p, token) => {
      calls.push({ method, p, token });
      const id = Number(p.split('/').pop());
      return real.includes(id) ? { status: 200, data: { id } } : { status: 404, data: { message: 'Not Found' } };
    },
  };
}

describe('an App install is booked only for an installation GitHub confirms', () => {
  it('the verifier asks GitHub with the App JWT, and maps 200 / 404 / unreachable to verified / not_verified / not_checked', async () => {
    const calls = [];
    const verify = adoptionRef.makeInstallationVerifier(fakeGithub([777], calls));
    assert.strictEqual(await verify('777'), 'verified');
    assert.deepStrictEqual(calls[0], { method: 'GET', p: '/app/installations/777', token: 'app.jwt.stub' });
    assert.strictEqual(await verify('778'), 'not_verified');
    const noKey = adoptionRef.makeInstallationVerifier({ createAppJwt: () => { throw new Error('GATETEST_APP_ID is not set'); }, githubApi: async () => ({ status: 200, data: { id: 777 } }) });
    assert.strictEqual(await noKey('777'), 'not_checked', 'no App credentials: cannot verify, so not "verified"');
    const badJwt = adoptionRef.makeInstallationVerifier({ createAppJwt: () => 'x', githubApi: async () => ({ status: 401, data: {} }) });
    assert.strictEqual(await badJwt('777'), 'not_checked', 'our own credential rejected is not evidence the installation is fake');
    const mismatch = adoptionRef.makeInstallationVerifier({ createAppJwt: () => 'x', githubApi: async () => ({ status: 200, data: { id: 5 } }) });
    assert.strictEqual(await mismatch('777'), 'not_checked', 'a 200 that does not echo the id is not a confirmation');
  });

  it('a random id books nothing (and says it was not counted); a verified one books once', async () => {
    const sql = fakeSql();
    const verify = adoptionRef.makeInstallationVerifier(fakeGithub([777]));
    const headers = { get: (n) => (n === attribution.REF_HEADER ? 'pr-comment' : null) };
    await withWarnings(async (warns) => {
      for (const forged of ['1', '42', '999999', '123456789']) {
        const out = await adoptionRef.trackInstallation(headers, 'app_install', forged, verify, { sql });
        assert.deepStrictEqual(out, { recorded: false, reason: 'not-verified' });
      }
      assert.strictEqual(sql.rows.length, 0, 'unlimited forged ids book nothing');
      assert.ok(warns.length === 4 && warns.every((w) => /app_install not counted: not-verified/.test(w)), 'each refusal is logged as not counted');
      // control: the same call with a real installation id books, and only once
      const first = await adoptionRef.trackInstallation(headers, 'app_install', '777', verify, { sql });
      const replay = await adoptionRef.trackInstallation(headers, 'app_install', '777', verify, { sql });
      assert.deepStrictEqual(first, { recorded: true });
      assert.deepStrictEqual(replay, { recorded: false, duplicate: true });
    });
    assert.strictEqual(sql.rows.length, 1);
    assert.strictEqual(sql.rows[0].subject, adoption.subjectOf('installation', '777'), 'the dedupe key is the verified installation id');
    assert.strictEqual(sql.rows[0].channel, 'pr-comment');
  });

  it('the first-scan event takes the same gate, with its own dedupe row per installation, unattributed without a channel header', async () => {
    const sql = fakeSql();
    const verify = adoptionRef.makeInstallationVerifier(fakeGithub([777]));
    await withWarnings(async () => {
      assert.strictEqual((await adoptionRef.trackInstallation(null, 'app_first_scan', '31337', verify, { sql })).recorded, false);
      assert.strictEqual((await adoptionRef.trackInstallation(null, 'app_first_scan', '777', verify, { sql })).recorded, true);
      assert.strictEqual((await adoptionRef.trackInstallation(null, 'app_install', '777', verify, { sql })).recorded, true);
    });
    assert.deepStrictEqual(sql.rows.map((r) => r.event).sort(), ['app_first_scan', 'app_install']);
    assert.ok(sql.rows.every((r) => r.channel === 'unattributed'), 'GitHub\'s redirect carries no channel, so these are unattributed');
  });

  it('a malformed id never reaches GitHub or the table; non-canonical spellings of a real id cannot dodge the dedupe', async () => {
    const sql = fakeSql();
    const calls = [];
    const verify = adoptionRef.makeInstallationVerifier(fakeGithub([777], calls));
    await withWarnings(async () => {
      for (const bad of ['', 'abc', '0777', '777.0', '7e2', ' 777', '777 ', '-777', '0', '1234567890123456', '777\n', null, undefined, 777]) {
        const out = await adoptionRef.trackInstallation(null, 'app_install', bad, verify, { sql });
        assert.deepStrictEqual(out, { recorded: false, reason: 'invalid-installation-id' }, JSON.stringify(bad));
      }
    });
    assert.strictEqual(calls.length, 0, 'no GitHub call for a malformed id');
    assert.strictEqual(sql.rows.length, 0);
    assert.strictEqual(adoptionRef.installationIdOf('777'), '777', 'control: the canonical form passes');
    assert.strictEqual(adoptionRef.installationIdOf('123456789012345'), '123456789012345');
  });

  it('an installation that cannot be verified (no App credentials) books nothing and says "not checked"', async () => {
    const sql = fakeSql();
    const verify = adoptionRef.makeInstallationVerifier({ createAppJwt: () => { throw new Error('no key'); }, githubApi: async () => ({ status: 200, data: { id: 777 } }) });
    await withWarnings(async (warns) => {
      const out = await adoptionRef.trackInstallation(null, 'app_install', '777', verify, { sql });
      assert.deepStrictEqual(out, { recorded: false, reason: 'not-checked' });
      assert.match(warns[0], /not counted: not-checked/);
    });
    assert.strictEqual(sql.rows.length, 0);
  });

  it('the callback books through the gate only (never trackFunnel), and asks GitHub once per callback', () => {
    const src = read('website/app/api/github/callback/route.ts');
    assert.doesNotMatch(src, /trackFunnel/);
    assert.strictEqual((src.match(/makeInstallationInspector\(/g) || []).length, 1, 'one GitHub round trip, shared by both bookings');
    assert.ok(src.indexOf('memoVerify(installationId)') < src.indexOf('trackInstallation(req, "app_install"'));
  });
});

describe('/api/stats/public: no DDL from the store, and the route is rate limited', () => {
  it('schema current: reads and writes proceed and no CREATE is ever issued', async () => {
    const sql = fakeSql();
    const first = await adoption.weeklyAdoption({}, { sql });
    assert.strictEqual(first.state, 'checked');
    // The three statements the store's first read used to issue now live in the baseline, and only there.
    const baselineDdl = read('website/migrations/schema/0001_baseline.sql').match(/CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS (?:adoption_events\b|idx_adoption_events_\w+ ON adoption_events)/g) || [];
    assert.strictEqual(sql.ddl, 0, 'the store issued none of them');
    assert.strictEqual(sql.ddl + baselineDdl.length, 3, 'first read: the table and its two indexes, all from the baseline');
    await adoption.weeklyAdoption({}, { sql });
    assert.strictEqual((await adoption.recordAdoptionEvent({ event: 'playground' }, { sql })).recorded, true);
    assert.strictEqual(sql.ddl, 0, 'the store issues no CREATE');
  });

  it('control: schema at 0 is not_checked / not booked, with zero statements issued', async () => {
    ledger.at(0);
    const sql = fakeSql();
    assert.deepStrictEqual(await adoption.weeklyAdoption({}, { sql }), { state: 'not_checked', reason: 'schema-not-checked' });
    assert.deepStrictEqual(await adoption.recordAdoptionEvent({ event: 'playground' }, { sql }), { recorded: false, reason: 'schema-not-checked' });
    assert.strictEqual(sql.rows.length, 0);
    assert.strictEqual(sql.ddl, 0);
  });

  it('control: a failed schema check is not remembered, so the next call asks again and succeeds', async () => {
    // The old shape (a failed CREATE retried on the next call) is now the ledger catching up:
    // a database behind the schema, then migrated, must be answered again, not stuck not_checked.
    const base = fakeSql();
    const sql = base;
    ledger.at(0);
    assert.strictEqual((await adoption.weeklyAdoption({}, { sql })).state, 'not_checked');
    ledger.at(1);
    assert.strictEqual((await adoption.weeklyAdoption({}, { sql })).state, 'checked');
    assert.strictEqual(base.ddl, 0, 'the recovery came from the ledger, the store created nothing (was 3 when the store built its own table)');
  });

  it('control: an unreadable ledger is not_checked too, never a pass', async () => {
    ledger.unreadable();
    const out = await adoption.weeklyAdoption({}, { sql: fakeSql() });
    assert.strictEqual(out.state, 'not_checked');
    assert.strictEqual(out.weeks, undefined);
  });

  it('the route uses the repo limiter preset for public reads, and that preset refuses the request after its limit', async () => {
    const { RateLimiter, PRESETS } = require('../lib/rate-limit');
    const routeSrc = read('website/app/api/stats/public/route.ts');
    assert.match(routeSrc, /dbLimiter\(\{ namespace: "stats-public", preset: "publicApi"/);
    // Forbidden #2: the count is shared through the database, not a per-process Map,
    // and a store failure is logged rather than swallowed. Both live in the one
    // helper every route takes its limiter from (tests/limiter-db-backed.test.js).
    const helperSrc = read('website/app/lib/db-rate-limit.js');
    assert.match(helperSrc, /dbBackedFn:\s*createFixedWindowCounter\(/, 'the limiter counts through the shared store');
    assert.match(helperSrc, /onDbError:/, 'a store failure is reported, not silent');
    assert.ok(typeof require('../lib/rate-limit').createFixedWindowCounter === 'function', 'the import the helper makes resolves');
    const limiter = new RateLimiter({ ...PRESETS.publicApi, now: () => 1000 });
    for (let i = 0; i < PRESETS.publicApi.maxRequests; i++) {
      assert.strictEqual((await limiter.check('203.0.113.9')).allowed, true, `request ${i + 1} is inside the limit`);
    }
    assert.strictEqual((await limiter.check('203.0.113.9')).allowed, false, 'the next one is refused');
    assert.strictEqual((await limiter.check('203.0.113.10')).allowed, true, 'control: another client is unaffected');
  });
});

describe('the table keeps the week, never the moment (the privacy copy says "the week")', () => {
  it('weekStartOf is Monday 00:00:00.000 UTC for any moment in that week, including the edges', () => {
    const monday = '2026-10-26T00:00:00.000Z';
    for (const t of ['2026-10-26T00:00:00.000Z', '2026-10-28T15:42:11.123Z', '2026-11-01T23:59:59.999Z']) {
      assert.strictEqual(adoption.weekStartOf(new Date(t)), monday, t);
    }
    assert.strictEqual(adoption.weekStartOf(new Date('2026-11-02T00:00:00.000Z')), '2026-11-02T00:00:00.000Z', 'control: the next Monday starts the next week');
  });

  it('a stored row has no time of day, whatever time it was booked, and still counts in its week', async () => {
    const sql = fakeSql();
    for (const t of ['2026-10-26T00:00:01.000Z', '2026-10-27T09:15:42.500Z', '2026-10-31T23:59:59.999Z']) {
      await adoption.recordAdoptionEvent({ event: 'playground', channel: 'badge' }, { sql, now: new Date(t) });
    }
    assert.strictEqual(sql.rows.length, 3);
    for (const r of sql.rows) {
      assert.strictEqual(r.occurred_at.toISOString(), '2026-10-26T00:00:00.000Z');
    }
    const weeks = adoption.shapeWeekly([{ week: '2026-10-26', channel: 'badge', event: 'playground', n: sql.rows.length }]);
    assert.strictEqual(weeks[0].channels.badge.playground, 3);
  });

  it('the SQL cannot store a moment: the INSERT passes the truncated week, and the column default is truncated too', () => {
    const src = read('website/app/lib/adoption-events.js');
    assert.match(src, /VALUES \(\$\{row\.event\}, \$\{row\.channel\}, \$\{row\.subject\}, \$\{weekStartOf\(opts\.now\)\}::timestamptz\)/);
    const table = read('website/migrations/schema/0001_baseline.sql').match(/CREATE TABLE IF NOT EXISTS adoption_events \([\s\S]*?\n\)/)[0];
    assert.match(table, /occurred_at TIMESTAMPTZ NOT NULL DEFAULT \(date_trunc\('week'/);
    assert.doesNotMatch(table, /DEFAULT NOW\(\)/);
  });
});

describe('the funnel copy says what the code does', () => {
  const funnel = () => read('website/app/legal/privacy/privacy-content.ts').split('\n').find((l) => l.includes('**Website funnel counts.**'));

  it('says the week, not the day or the time of day (pinned to weekStartOf above)', () => {
    assert.match(funnel(), /the start date of the week the event happened in \(not the day or the time of day\)/);
  });

  it('says a scan counts as saved when the save is requested, and the claim route books before sign-in (pending)', () => {
    assert.match(funnel(), /counted as saved when the save is requested, including when you have not yet signed in/);
    const src = read('website/app/api/scans/claim/route.ts');
    const anon = src.slice(src.indexOf('const signed = claimLib.signClaim'));
    const booked = anon.indexOf('trackFunnel(req, "claim"');
    assert.ok(booked > -1 && booked < anon.indexOf('state: "pending"'), 'booked on the pending path, before the account exists');
  });

  it('says App installs are GitHub-verified and unattributed, and claims no channel for them', () => {
    assert.match(funnel(), /only after GitHub confirms the installation exists/);
    assert.match(funnel(), /counted as \\`unattributed\\` rather than against a channel/);
    assert.doesNotMatch(funnel(), /installation is counted the same way/);
  });

  it('the paragraph itself states no window: the window is the Data Retention row (decided in D-AQ, tests/adoption-retention.test.js)', () => {
    assert.doesNotMatch(funnel(), /retain|retention|deleted after|for \d+ (days|months|years)/i);
    // The facts file holds the window by IMPORTING it (one definition), never a typed number or a funnel claim.
    const facts = read('website/app/legal/_facts.js');
    assert.doesNotMatch(facts, /funnel/i);
    assert.doesNotMatch(facts, /ADOPTION_RETENTION_MONTHS\s*=\s*\d/);
  });
});

// ADR-003 stage 3b: the DDL these assertions pinned moved from the store to the schema's one home.
// Each shape the store used to promise is asserted again, on the same operand name, against
// website/migrations/schema/0001_baseline.sql.
{
  const nodeTest = require('node:test');
  const baselineSql = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'website', 'migrations', 'schema', '0001_baseline.sql'), 'utf8');
  nodeTest.test('the schema home keeps the shape this store relied on', () => {
    const src = baselineSql;
    assert.match(src, /CREATE TABLE IF NOT EXISTS adoption_events/);
    assert.match(src, /CREATE UNIQUE INDEX IF NOT EXISTS idx_adoption_events_subject[\s\S]*?\(event, subject\)/);
    assert.match(src, /occurred_at TIMESTAMPTZ NOT NULL DEFAULT \(date_trunc\('week'/);
  });
}
