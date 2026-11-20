'use strict';
/**
 * /changelog publishes curated release notes, not the raw merge log. This
 * lints what is PUBLISHED (the notes built from the real data) and holds a
 * control pair for each internal shape: the internal title is omitted, the
 * clean one beside it is kept.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { buildReleaseNotes, noteFromTitle, internalReason } = require('../website/app/lib/release-notes.js');
const { namesAnAiVendor } = require('../website/app/lib/public-copy-filter.js');
const changelog = require('../website/app/data/changelog.json');

const published = buildReleaseNotes(changelog);
const texts = published.releases.flatMap((r) => r.sections.flatMap((s) => s.items));

describe('published release notes — lint over the real data', () => {
  it('there is something to publish, grouped by version with a date', () => {
    assert.ok(texts.length > 0);
    for (const r of published.releases) {
      assert.ok(r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date));
      for (const s of r.sections) assert.ok(['new', 'improved', 'fixed'].includes(s.id));
    }
  });
  it('no note carries an internal reference', () => {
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
  it('notes are unique and the omitted count is stated', () => {
    assert.strictEqual(new Set(texts.map((t) => t.toLowerCase())).size, texts.length);
    assert.ok(published.omitted > 0 && published.omitted < published.total);
  });
});

describe('control pairs', () => {
  const pairs = [
    ['fix(auth): sazvy #7802 auth.ts:538 session check', 'fix(auth): a session is checked before the page renders'],
    ['feat: Tallrig #9522 token path', 'feat: a repository can be scanned from its archive'],
    ['fix: write .local/state/gh/device-id on start', 'fix: the sign-in code is shown once'],
    ['fix(cron): CRON_SECRET is compared in constant time', 'fix(cron): the scheduled endpoint rejects a wrong secret'],
  ];
  for (const [internal, clean] of pairs) {
    it(`omits: ${internal}`, () => {
      assert.ok('omitted' in noteFromTitle(internal));
      assert.ok(!('omitted' in noteFromTitle(clean)), clean);
    });
  }
  it('a plan tag and a Known Issue parenthetical are stripped, leaving the customer sentence', () => {
    const n = noteFromTitle('[GT-F.233] fix(verdict): unread files are counted (KI 182)');
    assert.strictEqual(n.text, 'Verdict: unread files are counted');
    assert.strictEqual(n.section, 'fixed');
  });
  it('sections follow the commit type and trailing PR numbers are stripped', () => {
    assert.strictEqual(noteFromTitle('feat: x works (#123)').section, 'new');
    assert.strictEqual(noteFromTitle('feat: x works (#123)').text, 'X works');
    assert.strictEqual(noteFromTitle('fix: y no longer fails').section, 'fixed');
    assert.strictEqual(noteFromTitle('Rules get faster').section, 'improved');
  });
  it('test, docs and tooling-only merges never become notes', () => {
    const out = buildReleaseNotes({ currentVersion: '1.0.0', entries: [
      { title: 'fix: real fix', date: '2026-01-02', areas: { tests: 3 }, version: null },
      { title: 'fix: shipped fix', date: '2026-01-01', areas: { engine: 1 }, version: null },
    ] });
    assert.deepStrictEqual(out.releases[0].sections[0].items, ['Shipped fix']);
    assert.strictEqual(out.omitted, 1);
  });
});

describe('the page', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/changelog/page.tsx'), 'utf8');
  it('renders the derived notes, collapses older releases, and no longer prints raw titles', () => {
    assert.match(src, /buildReleaseNotes/);
    assert.match(src, /<details/);
    assert.ok(!/e\.title/.test(src));
  });
});
