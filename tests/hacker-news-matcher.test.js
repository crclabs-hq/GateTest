'use strict';
/**
 * The HN monitor's competitor counts must be mentions, not search noise.
 *
 * Evidence: docs/trainer/2026-10-25-hacker-news.json reported Snyk 14,
 * CodeQL 2, Checkmarx 1 over 17 unique hits. Read one by one, none of the
 * 17 names a competitor: Algolia's typo-tolerant search matched "Skyking"
 * (5), the authors `dns_snek` (3) and `shykes` (4), a reply quoting
 * "dns_snek", "Snake" in a Show HN title (all as Snyk); "codeless" and
 * the author `codeulike` (as CodeQL); "checkmark" (as Checkmarx). Every one is
 * pinned below as a non-mention.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const HN = require('../website/app/lib/trainers/hacker-news-monitor.js');
const REPORT = require('../docs/trainer/2026-10-25-hacker-news.json');

// Rebuild the raw Algolia hits from the published report.
function rawHitsFor(competitor) {
  return REPORT.competitorMentions[competitor].map((h) => ({
    objectID: h.objectId,
    author: h.author,
    ...(h.type === 'comment' ? { comment_text: h.text } : { title: h.title }),
    url: h.type === 'story' ? h.url : undefined,
    created_at: h.createdAt,
    created_at_i: h.createdAtUnix,
  }));
}

function fetchReturning(byQuery, seen = []) {
  return async (url) => {
    seen.push(url);
    const q = new URL(url).searchParams.get('query');
    return { ok: true, status: 200, json: async () => ({ hits: byQuery[q] || [] }) };
  };
}

test('all 17 hits of 2026-10-25 are not competitor mentions', async () => {
  const byQuery = { Snyk: rawHitsFor('Snyk'), CodeQL: rawHitsFor('CodeQL'), Checkmarx: rawHitsFor('Checkmarx') };
  assert.equal(byQuery.Snyk.length + byQuery.CodeQL.length + byQuery.Checkmarx.length, 17);
  const report = await HN.monitor({
    queries: { gatetest: [], competitors: ['Snyk', 'CodeQL', 'Checkmarx'], painPoints: [] },
    _fetch: fetchReturning(byQuery),
  });
  assert.deepEqual(report.summary.competitorMentions, { Snyk: 0, CodeQL: 0, Checkmarx: 0 });
  assert.equal(report.summary.totalUniqueHits, 0);
  assert.equal(report.summary.searchHitsDiscarded, 17);
  assert.deepEqual(report.notChecked, []);
});

test('mentionsTerm: each 2026-10-25 false positive, by name', () => {
  const nonMentions = [
    ['Snyk', 'More on "Skyking" here'],
    ['Snyk', 'I never called you stupid.'], // matched on the author dns_snek
    ['Snyk', "dns_snek: it's called a bridge"],
    ['Snyk', 'Show HN: RetroBrag – remix Snake, Pong and Breakout'],
    ['CodeQL', 'outsourcing craze and codeless tools, and frankly, probably COBOL.'],
    ['CodeQL', 'What do they mean by "low frequency n-grams"'], // author codeulike
    ['Checkmarx', 'it let you disable the blue checkmark on Whatsapp'],
  ];
  for (const [term, text] of nonMentions) {
    assert.equal(HN.mentionsTerm({ text, title: null, url: null }, term), false, `${term} in: ${text}`);
  }
});

test('mentionsTerm: real mentions still count', () => {
  const mentions = [
    ['Snyk', 'We moved off Snyk last year'],
    ['Snyk', "snyk's lockfile parsing is flaky"],
    ['SonarQube', 'sonarqube flagged it'],
    ['CodeQL', 'uses github/codeql-action in CI'],
    ['Checkmarx', 'Checkmarx One pricing'],
    ['DeepSource', 'DeepSource autofix'],
  ];
  for (const [term, text] of mentions) {
    assert.equal(HN.mentionsTerm({ text, title: null, url: null }, term), true, `${term} in: ${text}`);
  }
  assert.equal(HN.mentionsTerm({ text: 'x', title: 'Snyk raises', url: null }, 'Snyk'), true, 'a story title counts');
  assert.equal(HN.mentionsTerm({ text: 'x', title: null, url: 'https://snyk.io/blog/x' }, 'Snyk'), true, 'a story url counts');
});

test('the search asks Algolia for exact words, not typo matches', async () => {
  const seen = [];
  await HN.searchHN({ query: 'Snyk', _fetch: fetchReturning({}, seen) });
  assert.equal(new URL(seen[0]).searchParams.get('typoTolerance'), 'false');
});

test('a failed search is NOT CHECKED, not "0 mentions"', async () => {
  const report = await HN.monitor({
    queries: { gatetest: ['gatetest'], competitors: ['Snyk'], painPoints: [] },
    _fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  assert.equal(report.notChecked.length, 2);
  assert.match(report.notChecked[0].reason, /503/);
  const md = HN.renderMarkdown(report);
  assert.match(md, /NOT CHECKED/);
  assert.doesNotMatch(md, /No GateTest bug/);
});

test('a search that throws (network down) is NOT CHECKED, and monitor still returns', async () => {
  const report = await HN.monitor({
    queries: { gatetest: ['gatetest'], competitors: [], painPoints: [] },
    _fetch: async () => { throw new Error('getaddrinfo ENOTFOUND hn.algolia.com'); },
  });
  assert.equal(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /ENOTFOUND/);
});
