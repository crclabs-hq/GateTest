'use strict';
/**
 * /changelog publishes an ALLOW-LIST of customer-facing changes, not the raw
 * merge log. Each positive rule has a control pair; the published OUTPUT is
 * linted over the real data; security hardening is counted, never itemised;
 * a version newer than the npm reading is "prepared", never released.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { buildReleaseNotes, classify, internalReason, releaseStatus, CUSTOMER_SCOPES } = require('../website/app/lib/release-notes.js');
const { namesAnAiVendor } = require('../website/app/lib/public-copy-filter.js');
const changelog = require('../website/app/data/changelog.json');
const released = require('../website/app/data/released.json');

const ctx = { moduleNames: changelog.moduleNames };
const published = buildReleaseNotes(changelog, released);
const texts = published.releases.flatMap((r) => r.sections.flatMap((s) => s.items));
const omitted = (t) => 'omitted' in classify(t, ctx);
const itemised = (t) => 'text' in classify(t, ctx);
const hardening = (t) => classify(t, ctx).hardening === true;

describe('published notes — lint over the real data', () => {
  it('there is something to publish, with dates and sections', () => {
    assert.ok(texts.length > 0);
    for (const r of published.releases) {
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(r.date));
      for (const s of r.sections) assert.ok(['new', 'improved', 'fixed'].includes(s.id));
    }
  });
  it('no note carries an internal reference, and every note passed a positive rule', () => {
    for (const t of texts) assert.strictEqual(internalReason(t), null, t);
  });
  it('independent checks: no sibling repo, PR ref, path, env var, KI number or vendor name', () => {
    const bad = [
      [/\b(sazvy|tallrig|vapron|zoobicon|alecrae|crontech|gluecron)\b/i, 'sibling'],
      [/#\d+/, 'pr ref'],
      [/\.local|auth\.ts|[\w-]+\/[\w-]+\.\w+/, 'path'],
      [/\b[A-Z]{2,}_[A-Z_]+\b/, 'env var'],
      [/\bKI\b\s*#?\d+|Known Issue/i, 'KI'],
    ];
    for (const t of texts) {
      for (const [re, why] of bad) assert.ok(!re.test(t), `${why}: ${t}`);
      assert.ok(!namesAnAiVendor(t), t);
    }
  });
  it('the owner-listed titles never publish, and the hardening ones are not itemised', () => {
    const lower = texts.map((t) => t.toLowerCase()).join('\n');
    for (const bad of ['hung-git', 'screenshots', 'stop hook', 'partial claim index', 'disconnect wait', 'streamed merjax archive',
      'modules load on first use', 'manifest rebuilds', 'worker thread', 'assertion-removed', 'bound and deadline', 'credential label',
      'one credential', 'git token', 'key is no longer sent', 'without payment', 'succeeded payment', 'limits before hashing',
      'replay window', 'fixed code, not internal error']) {
      assert.ok(!lower.includes(bad), bad);
    }
  });
  it('hardening is one line per version: a count, no description', () => {
    assert.ok(published.releases.some((r) => r.hardening > 0));
    for (const r of published.releases) assert.strictEqual(typeof r.hardening, 'number');
  });
  it('the not-itemised count is a real count', () => {
    assert.ok(published.notItemised > 0 && published.notItemised < published.total);
  });
});

describe('positive rules — control pairs', () => {
  it('R1: feat/fix with a customer scope publishes; the same sentence under an internal scope does not', () => {
    assert.ok(itemised('fix(mcp): a requested module that did not run is never a PASSED'));
    assert.ok(itemised('feat(cli): --offline prints what it skipped'));
    assert.ok(omitted('fix(queue): a requested module that did not run is never a PASSED'));
    assert.ok(omitted('fix(hosted engine): run the scan engine on a worker thread'));
    assert.ok(omitted('test(mcp): a requested module that did not run is never a PASSED'));
    assert.ok(CUSTOMER_SCOPES.has('mcp') && !CUSTOMER_SCOPES.has('queue'));
  });
  it('R2: a title led by an engine module name publishes (with its public label); a fix to that module does not', () => {
    const n = classify('[GT-F.219] webHeaders: a single-value response header set twice is a finding (live-duplicate-header-value)', ctx);
    assert.strictEqual(n.text, 'Web Headers: a single-value response header set twice is a finding');
    assert.ok(omitted('fix(fakeFixDetector): assertion-removed judges a removed test by the test it belongs to'));
    assert.ok(omitted('fix(secrets): a five- or six-word credential label is a label, not a password'));
  });
  it('R3: a named scanner-rule group publishes', () => {
    assert.ok(itemised('Security rules: a guard is credited on evidence, not on a nearby keyword'));
    assert.ok(omitted('Queue health: partial claim index'));
  });
  it('a new scanner rule about secrets is published; a fix to our own credential handling is not itemised', () => {
    assert.ok(itemised('Security rules: a hard-coded credential in an environment file is a finding'));
    assert.ok(hardening('A repository snapshot fetched with one credential is never served to another'));
    assert.ok(hardening('Password routes: limits before hashing, mail and writes'));
    assert.ok(hardening('fix(mcp): the key is no longer sent in a URL'));
  });
  it('tooling, tests, hooks, refactors and reverts never qualify', () => {
    for (const t of ['Stop hook: sweep findings go to stderr', 'refactor(scan): split the walker', 'Revert PR 8701: x', 'Engine boot: modules load on first use',
      'fix(tests): forensic-stub perf tests assert growth', 'chore: bump deps', 'docs: fix typo']) assert.ok(omitted(t), t);
  });
  it('an internal reference blocks an otherwise qualifying title (and a clean one beside it passes)', () => {
    assert.ok(omitted('fix(mcp): sazvy #7802 auth.ts:538 session check'));
    assert.ok(omitted('feat(cli): reads .local/state/gh/device-id'));
    assert.ok(omitted('fix(checkout): stop sending payment_method_types, which Stripe now refuses'));
    assert.ok(itemised('fix(mcp): a licensed module that did not run is never a PASSED (#19550)'));
    assert.strictEqual(classify('fix(mcp): a licensed module that did not run is never a PASSED (#19550)', ctx).text, 'MCP: a licensed module that did not run is never a PASSED');
  });
  it('test, docs and tooling-only merges never become notes', () => {
    const out = buildReleaseNotes({ currentVersion: '1.0.0', moduleNames: [], entries: [
      { title: 'fix(mcp): real fix', date: '2026-01-02', areas: { tests: 3 }, version: null },
      { title: 'fix(mcp): shipped fix', date: '2026-01-01', areas: { engine: 1 }, version: null },
    ] });
    assert.deepStrictEqual(out.releases[0].sections[0].items, ['MCP: shipped fix']);
    assert.strictEqual(out.notItemised, 1);
  });
});

describe('release status comes from the npm reading', () => {
  it('older or equal versions are released, newer are prepared, no reading is unknown (never released)', () => {
    assert.strictEqual(releaseStatus('1.63.0', { version: '1.63.0' }), 'released');
    assert.strictEqual(releaseStatus('1.62.0', { version: '1.63.0' }), 'released');
    assert.strictEqual(releaseStatus('1.64.0', { version: '1.63.0' }), 'prepared');
    assert.strictEqual(releaseStatus('1.64.0', null), 'unknown');
    assert.strictEqual(releaseStatus('1.64.0', { version: 'x' }), 'unknown');
  });
  it('the published page labels 1.64.0 prepared against the recorded npm version', () => {
    assert.match(released.version, /^\d+\.\d+\.\d+$/);
    const top = published.releases.find((r) => r.version === changelog.currentVersion);
    assert.ok(top);
    assert.strictEqual(top.status, releaseStatus(changelog.currentVersion, released));
  });
  it('an unreleased group (merged after the last bump) is labelled as such', () => {
    const out = buildReleaseNotes({ moduleNames: [], entries: [
      { title: 'fix(mcp): newest', date: '2026-02-02', areas: { engine: 1 }, version: null },
      { title: 'fix(mcp): bumped', date: '2026-02-01', areas: { engine: 1 }, version: '2.0.0' },
    ] }, { version: '1.9.0' });
    assert.deepStrictEqual(out.releases.map((r) => [r.version, r.status]), [[null, 'unreleased'], ['2.0.0', 'prepared']]);
  });
});

describe('the page', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/changelog/page.tsx'), 'utf8');
  it('renders derived notes with status, hardening and the not-itemised sentence; no raw titles', () => {
    assert.match(src, /buildReleaseNotes\(changelog, released\)/);
    assert.match(src, /<details/);
    assert.match(src, /Security hardening \(/);
    assert.match(src, /not itemised here; the full history is in the repository/);
    assert.ok(!/internal-only/.test(src));
    assert.ok(!/e\.title/.test(src));
  });
});
