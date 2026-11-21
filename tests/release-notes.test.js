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
const { buildReleaseNotes, classify, internalReason, releaseStatus, CUSTOMER_SCOPES, RELEASED_MAX_AGE_DAYS } = require('../website/app/lib/release-notes.js');
const { namesAnAiVendor } = require('../website/app/lib/public-copy-filter.js');
const changelog = require('../website/app/data/changelog.json');
const released = require('../website/app/data/released.json');
const decisions = require('../website/app/data/changelog-approved.json');

const ctx = { moduleNames: changelog.moduleNames };
const published = buildReleaseNotes(changelog, released, decisions);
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
      { sha: 'b1', title: 'fix(mcp): real fix', date: '2026-01-02', areas: { tests: 3 }, version: null },
      { sha: 'b2', title: 'fix(mcp): shipped fix', date: '2026-01-01', areas: { engine: 1 }, version: null },
    ] }, null, { approved: [{ id: 'b2', text: 'MCP: shipped fix' }] });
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
      { sha: 'a1', title: 'fix(mcp): newest', date: '2026-02-02', areas: { engine: 1 }, version: null },
      { sha: 'a2', title: 'fix(mcp): bumped', date: '2026-02-01', areas: { engine: 1 }, version: '2.0.0' },
    ] }, { version: '1.9.0' }, { approved: [{ id: 'a1', text: 'MCP: newest' }, { id: 'a2', text: 'MCP: bumped' }] });
    assert.deepStrictEqual(out.releases.map((r) => [r.version, r.status]), [[null, 'unreleased'], ['2.0.0', 'prepared']]);
  });
});

describe('the page', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/changelog/page.tsx'), 'utf8');
  it('renders derived notes with status, hardening and the not-itemised sentence; no raw titles', () => {
    assert.match(src, /buildReleaseNotes\(changelog, released, decisions\)/);
    assert.ok(!/none describes a change that did not ship/.test(src));
    // The heading row wraps BETWEEN its unbreakable items (title, date, badge): a nowrap row overflowed 320px by 51px.
    const heading = /<h2 id=\{id\} className="([^"]+)">([\s\S]*?)<\/h2>/.exec(src);
    assert.ok(heading, 'ReleaseHeading h2');
    assert.match(heading[1], /\bflex\b/);
    assert.match(heading[1], /\bflex-wrap\b/);
    assert.ok(!/whitespace-nowrap/.test(heading[1]), 'the row itself must not be nowrap');
    assert.strictEqual((heading[2].match(/whitespace-nowrap/g) || []).length, 3, 'title, date and badge are each unbreakable');
    assert.match(src, /published version last checked/);
    assert.match(src, /<details/);
    assert.match(src, /Security hardening \(/);
    assert.match(src, /not itemised here; the full history is in the repository/);
    assert.ok(!/internal-only/.test(src));
    assert.ok(!/e\.title/.test(src));
  });
});

describe('every itemised line is individually approved', () => {
  const real = (changelog.entries || []);
  it('a selected line that is neither approved nor rejected is a missing decision (read it, then decide)', () => {
    assert.deepStrictEqual(published.undecided.map((u) => `${u.id.slice(0, 9)} ${u.text}`), [],
      'read it, then add it to approved or rejected in website/app/data/changelog-approved.json');
  });
  it('control: the same entry with no decision is not published, and is reported as undecided', () => {
    const one = { sha: 'c1', title: 'fix(mcp): a new change', date: '2026-03-01', areas: { engine: 1 }, version: null };
    const none = buildReleaseNotes({ moduleNames: [], entries: [one] }, null, { approved: [], rejected: [] });
    assert.deepStrictEqual(none.releases, []);
    assert.deepStrictEqual(none.undecided, [{ id: 'c1', text: 'MCP: a new change' }]);
    assert.strictEqual(none.notItemised, 1);
    const yes = buildReleaseNotes({ moduleNames: [], entries: [one] }, null, { approved: [{ id: 'c1', text: 'MCP: a new change' }] });
    assert.deepStrictEqual(yes.releases[0].sections[0].items, ['MCP: a new change']);
    assert.deepStrictEqual(yes.undecided, []);
  });
  it('approval is bound to the exact text and the merge: an edited title or another sha does not inherit it', () => {
    const one = { sha: 'c1', title: 'fix(mcp): a new change, edited', date: '2026-03-01', areas: { engine: 1 }, version: null };
    const out = buildReleaseNotes({ moduleNames: [], entries: [one] }, null, { approved: [{ id: 'c1', text: 'MCP: a new change' }, { id: 'zz', text: 'MCP: a new change, edited' }] });
    assert.deepStrictEqual(out.releases, []);
  });
  it('rejected lines stay off the page and are not undecided', () => {
    const one = { sha: 'd1', title: 'fix(mcp): odd one', date: '2026-03-01', areas: { engine: 1 }, version: null };
    const out = buildReleaseNotes({ moduleNames: [], entries: [one] }, null, { rejected: [{ id: 'd1', text: 'MCP: odd one', reason: 'x' }] });
    assert.deepStrictEqual([out.releases, out.undecided], [[], []]);
  });
  it('no decisions file means nothing is itemised (fail closed)', () => {
    assert.deepStrictEqual(buildReleaseNotes(changelog, released, null).releases.filter((r) => r.sections.length), []);
  });
  it('the decisions file is sorted, every approved line maps to a real merge, and every rejected one has a reason', () => {
    const key = (d) => `${d.id}|${d.text}`;
    for (const list of [decisions.approved, decisions.rejected]) assert.deepStrictEqual(list.map(key), list.map(key).slice().sort());
    const shas = new Set(real.map((e) => e.sha));
    for (const d of [...decisions.approved, ...decisions.rejected]) assert.ok(shas.has(d.id), `${d.id} is not in changelog.json`);
    for (const d of decisions.rejected) assert.ok(d.reason && d.reason.length > 10);
  });
  it('the published list is exactly the approved list (snapshot: a change is visible in review)', () => {
    const shown = published.releases.flatMap((r) => r.sections.flatMap((s) => s.items)).sort();
    assert.deepStrictEqual(shown, decisions.approved.map((d) => d.text).sort());
    assert.deepStrictEqual(shown, EXPECTED_PUBLISHED.slice().sort());
  });
  it('the rejected "Security rules" clause never publishes', () => {
    assert.ok(!texts.some((t) => /regex engine/.test(t)));
    assert.strictEqual(decisions.rejected.length, 1);
  });
});

describe('hostile titles (our own weaknesses) are never itemised, with or without a decision', () => {
  const hostile = [
    'secrets: webhook signing key was readable',
    'fix(website): stored XSS in the scan page',
    'fix(scan): another tenant could read results',
    'fix(cli): a path traversal in --init',
    'Security rules: unauthenticated users could bypass the check',
    'feat(mcp): spoofed requests are rejected',
    'fix(scan): results exposed to other accounts',
    'WordPress probes: a hijacked session could escalate privileges',
  ];
  for (const t of hostile) {
    it(`${t}`, () => {
      assert.strictEqual(classify(t, ctx).hardening, true);
      const e = { sha: 'h1', title: t, date: '2026-03-01', areas: { engine: 1 }, version: null };
      const out = buildReleaseNotes({ moduleNames: changelog.moduleNames, entries: [e] }, null, { approved: [] });
      assert.deepStrictEqual(out.releases.map((r) => r.sections.length), [0]);
      assert.strictEqual(out.releases[0].hardening, 1);
    });
  }
  it('controls: detection rules about the same subjects, with no past weakness, are still selected', () => {
    assert.ok('text' in classify('Security rules: a hard-coded credential in an environment file is a finding', ctx));
    assert.ok('text' in classify('Security rules: stored XSS through an unescaped template is a finding', ctx) || classify('Security rules: stored XSS through an unescaped template is a finding', ctx).hardening);
  });
});

describe('the npm reading carries its age', () => {
  it('older than the threshold is stale and says how old; within it is not', () => {
    assert.strictEqual(RELEASED_MAX_AGE_DAYS, 14);
    const base = { entries: [], moduleNames: [] };
    const at = (d) => Date.parse(`2026-11-21T00:00:00Z`) + d * 86_400_000;
    const r = { version: '1.63.0', checkedAt: '2026-11-21T00:00:00Z' };
    assert.strictEqual(buildReleaseNotes(base, r, null, at(14)).releasedStale, false);
    const old = buildReleaseNotes(base, r, null, at(15));
    assert.strictEqual(old.releasedStale, true);
    assert.strictEqual(old.releasedAgeDays, 15);
    assert.strictEqual(buildReleaseNotes(base, null, null, at(0)).releasedStale, true);
  });
});

const EXPECTED_PUBLISHED = [
  'CI Security: cache and artifact poisoning, OIDC in untrusted context, known-compromised actions, any-repo OIDC trust',
  'Flaky Tests: a test that collects evidence from a stub and never reads it',
  'Forensic Stub: a stop or delete command whose result is discarded, and a success claim made before a deferred effect has run',
  'Hosted: an "X is absent" check on a partial tree says NOT CHECKED when the tree lists X (cap, excluded lockfile, refused read)',
  'Language rules: strings and comments masked for PHP, Ruby, C#, Kotlin, Swift; PHP output rule follows the value; info rules reported',
  'Live and browser modules: no URL, no browser or a refused scanner is not checked; a site that is down stays a finding',
  'MCP: a requested licensed module that did not run is never a PASSED',
  'Scan: a read-partial scan because the git host timed out is retried once and reported as pending, not as a terminal error',
  'Scan-status: a paid redirect no longer lands on "No scan found"',
  'Web Headers: a single-value response header set twice is a finding',
  'Webhook and retry rules: verification must gate the handler; retry storms caught, stream loops and collision retries left alone',
  'WordPress modules: unverified vulnerability data removed, PHP support derived from dates, unknown means not checked',
  'WordPress probes: exposure judged by content against a soft-404 baseline; blocked, redirected or absent means not checked',
];
