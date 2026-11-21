'use strict';
/**
 * A figure under a cadence label ("nightly", "live") must carry its measured
 * date from the data file, and the label drops by itself once the data is older
 * than its named threshold. The 2026-11-21 walkthrough found "Measured nightly"
 * above a 2026-10-31 figure measured on engine 1.62.0 (the corpus job writes an
 * artifact, not the site data file).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { freshness, cadenceWord, MAX_AGE_DAYS } = require('../website/app/lib/data-freshness.js');
const { compactCell, footnotes, summariseReason } = require('../website/app/lib/precision-cells.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const NOW = Date.parse('2026-11-21T12:00:00Z');
const ago = (d) => new Date(NOW - d * 86_400_000).toISOString();

describe('freshness', () => {
  it('thresholds are named and positive', () => {
    for (const k of ['precision', 'headToHead', 'languageRecall']) assert.ok(MAX_AGE_DAYS[k] > 0, k);
  });
  it('control: data inside its threshold is current and may wear the cadence word', () => {
    const f = freshness(ago(1), MAX_AGE_DAYS.precision, { engineVersion: '1.64.0', now: NOW });
    assert.strictEqual(f.current, true);
    assert.strictEqual(f.label, 'Last measured 2026-11-20 with engine 1.64.0');
    assert.strictEqual(cadenceWord(ago(1), MAX_AGE_DAYS.precision, 'nightly', NOW), 'nightly');
  });
  it('the 2026-10-31 figure is stale on 2026-11-21: no cadence word, the date still shown', () => {
    const f = freshness('2026-10-31T20:02:19.023Z', MAX_AGE_DAYS.precision, { engineVersion: '1.62.0', now: NOW });
    assert.strictEqual(f.stale, true);
    assert.strictEqual(f.ageDays, 20);
    assert.strictEqual(f.label, 'Last measured 2026-10-31 with engine 1.62.0');
    assert.strictEqual(cadenceWord('2026-10-31T20:02:19.023Z', MAX_AGE_DAYS.precision, 'nightly', NOW), '');
  });
  it('an unreadable date is never current', () => {
    for (const bad of [undefined, null, '', 'not a date']) {
      const f = freshness(bad, 30, { now: NOW });
      assert.strictEqual(f.current, false);
      assert.match(f.label, /unknown/);
    }
  });
});

describe('the pages never print a cadence the data has not earned', () => {
  const files = [
    'website/app/components/home/HomeCorpus.tsx',
    'website/app/precision/page.tsx',
    'website/app/precision/LanguageRecall.tsx',
  ];
  for (const f of files) {
    it(`${f} states the measured date from the data and has no unconditional "nightly" label`, () => {
      const src = read(f);
      assert.match(src, /data-freshness/);
      for (const line of src.split('\n')) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue; // comments
        if (/nightly/i.test(line)) assert.match(line, /current|ageDays|stale|corpus job runs nightly/i, `${f}: ${line.trim()}`);
      }
    });
  }
  it('the published precision data carries a parseable date and engine version', () => {
    for (const f of ['precision', 'language-recall', 'head-to-head']) {
      const d = JSON.parse(read(`website/app/data/${f}.json`));
      assert.ok(!Number.isNaN(Date.parse(d.generatedAt)), f);
      assert.match(String(d.engineVersion), /^\d+\.\d+\.\d+/, f);
    }
  });
});

describe('no claim of a schedule that does not run on the git host', () => {
  const forbidden = /scheduled every Monday|weekly run|runs weekly|regenerated nightly|nightly full-suite self-scan/i;
  for (const f of ['website/app/precision/page.tsx', 'website/app/precision/LanguageRecall.tsx', 'website/app/lib/head-to-head.js',
    'website/app/components/home/HomeCorpus.tsx', 'website/app/components/home/HomeNumbers.tsx', 'website/app/components/HomeModuleBreakdown.tsx']) {
    it(`${f} claims no weekly or nightly refresh`, () => assert.ok(!forbidden.test(read(f)), f));
  }
  it('control: a .gluecron workflow for the head-to-head table does not exist (so no schedule may be claimed)', () => {
    const wf = fs.readdirSync(path.join(ROOT, '.gluecron', 'workflows')).join('\n');
    assert.ok(!/head-to-head/i.test(wf));
  });
  it('the head-to-head staleness sentence is said once and names the real position', () => {
    const { stalenessSentence } = require('../website/app/lib/head-to-head.js');
    const s = stalenessSentence({ generatedAt: '2026-10-05T00:00:00Z' }, new Date('2026-11-20T00:00:00Z'));
    assert.match(s, /^That is 46 days ago/);
    assert.ok(!/Last measured/.test(s));
  });
});

describe('head-to-head cells are compact', () => {
  const reason = 'needs a running server and a scanner token';
  it('"not measured — reason" prints "not measured" once with the reason as a footnote', () => {
    const c = compactCell({ text: `not measured — ${reason}`, kind: 'not-measured' });
    assert.deepStrictEqual(c, { text: 'not measured', reason });
  });
  it('control: a measured cell is untouched and gets no footnote', () => {
    assert.deepStrictEqual(compactCell({ text: '0 blocking / 132 findings', kind: 'clean' }), { text: '0 blocking / 132 findings', reason: null });
  });
  it('identical reasons across rows share one footnote', () => {
    const cell = { text: `not measured — ${reason}`, kind: 'not-measured' };
    const n = footnotes([{ cells: [cell] }, { cells: [cell, { text: 'not run — other', kind: 'not-run' }] }]);
    assert.deepStrictEqual(n.notes, [reason, 'other']);
    assert.strictEqual(n.numberOf(reason), 1);
  });
  it('a raw tool log never reaches the page: the cause is named, paths and progress lines are dropped', () => {
    const oom = 'codeql database analyze failed (exit 99): [98/105] Loaded /home/runner/work/_temp/codeql-home/x.qlx.\n[1/105 eval 23.3s] Query failed (Java heap space)';
    assert.strictEqual(summariseReason(oom), 'the analysis ran out of memory on the CI runner');
    assert.strictEqual(summariseReason('create failed: No space left on device'), 'the CI runner ran out of disk space');
    const pathy = summariseReason('database create failed (exit 2): Initializing database at /tmp/gt-h2h-2ce061/nest.codeql-db.\nmore');
    assert.ok(!/\/tmp\/|gt-h2h/.test(pathy) && !/\n/.test(pathy), pathy);
    assert.ok(summariseReason('x'.repeat(500)).length <= 160);
  });
  it('control: a short plain reason is kept as written', () => {
    assert.strictEqual(summariseReason('codeql database analyze timed out after 650.7 s'), 'codeql database analyze timed out after 650.7 s');
  });
  it('every reason from the published head-to-head data prints clean', () => {
    const { buildTable } = require('../website/app/lib/head-to-head.js');
    const t = buildTable(JSON.parse(read('website/app/data/head-to-head.json')));
    const n = footnotes(t.rows).notes;
    assert.ok(n.length > 0);
    for (const x of n) assert.ok(!/\n|\/tmp\/|\/home\/runner/.test(x) && x.length <= 160, x);
  });
  it('the page stacks rows below 640px and no longer forces a 240-unit table', () => {
    const src = read('website/app/precision/page.tsx');
    assert.match(src, /sm:hidden/);
    assert.match(src, /hidden sm:block overflow-x-auto/);
    assert.ok(!/min-w-240/.test(src));
  });
});
