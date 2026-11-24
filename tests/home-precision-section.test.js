'use strict';

// The homepage's precision section (2026-09-05, Craig: "make it a marketing
// machine — showcase"). Guards: it is rendered, it reaches /precision from
// the primary nav, and every number it shows comes from precision.json —
// the repos it names in prose must be in the corpus, so the copy cannot
// outlive the measurement (doctrine §7).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('homepage precision + honesty sections', () => {
  it('the glossy homepage (design/home-gloss, 2026-11-17) renders the numbers plate and the corpus, both read from generated files', () => {
    // The v2 homepage carried the numbers-are-public argument through Rail +
    // Numbers + PrecisionChart. The rail's stages belonged to that layout and
    // the bar chart is retired by DESIGN.md ("No block charts"); the argument
    // is now HomeNumbers + HomeCorpus, ruled rows on glass plates. What stays
    // pinned is the part that mattered: the page renders the precision
    // corpus, and one row per pinned repository comes from precision.json.
    const page = read('website/app/page.tsx');
    assert.match(page, /<HomeNumbers \/>/);
    assert.match(page, /<HomeCorpus \/>/);
    assert.match(page, /<HomeNumbers \/>[\s\S]*<HomeCorpus \/>/, 'the numbers plate comes before the corpus');
    const corpus = read('website/app/components/home/HomeCorpus.tsx');
    assert.match(corpus, /import precision from "\.\.\/\.\.\/data\/precision\.json"/);
    assert.match(corpus, /precision\.repos as Repo\[\]/);
    assert.match(corpus, /withCeiling\.map\(/, 'a row per pinned repository');
    // The corpus is not in the per-push gate (ci.yml has no corpus step); precision.yml runs it nightly.
    assert.match(corpus, /Measured on \{CORPUS_SIZE\} pinned commits/, 'the lede states what was measured, not a cadence the data file may not keep');
    assert.ok(!/nightly/i.test(corpus), 'no cadence word on the homepage: the date and engine come from precision.json (lib/data-freshness.js)');
    assert.ok(!/Every push runs/.test(corpus), 'the corpus is not run on every push');
    assert.match(corpus, /href="\/precision"/, 'the corpus reaches /precision');
  });

  it('Precision is a primary nav link', () => {
    // The nav moved out of Navbar.tsx into the one site shell's link table
    // (site-nav.ts, 2026-09-11); this test kept reading the old file and CI
    // on main went red for two days without anyone touching precision.
    const nav = read('website/app/components/site-nav.ts');
    assert.match(nav, /label:\s*"Precision",\s*href:\s*"\/precision"/);
  });

  it('every repository named in the section prose is in the corpus, and no count is typed by hand', () => {
    const src = read('website/app/components/HomePrecision.tsx');
    const corpus = JSON.parse(read('website/app/data/precision.json')).repos.map((r) => r.name.toLowerCase());
    for (const name of ['express', 'django']) {
      assert.ok(src.toLowerCase().includes(name), `${name} is named in the copy`);
      assert.ok(corpus.includes(name), `${name} must be in precision.json while the copy names it`);
    }
    // JSX text must not carry a typed count of repositories or findings:
    // "20 repositories", "twenty repos", "0 blocking" in prose all rot.
    const jsxText = src.replace(/\{[^}]*\}/g, '').replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(jsxText, /\b(\d{1,3}|twenty|sixteen|eleven)\s+(real\s+)?(repositor|repos\b|blocking)/i, 'counts come from precision.json, not prose');
  });
});

// Craig, 2026-09-05: "Yes let's do it" — the precision claim is public and its
// repository count is read from precision.json. The old hero line ("Fails on
// the diff, not the backlog") was the home page's h1 until the approved glossy
// draft replaced the hero (Craig, 2026-11-16: "Nothing ships unchecked."); the
// claim lives on in the corpus section's heading and in the site description.
describe('homepage — the precision thesis', () => {
  it('the corpus section makes the claim and reads the corpus size from precision.json', () => {
    const corpus = read('website/app/components/home/HomeCorpus.tsx');
    assert.match(corpus, /So the numbers are public\./);
    assert.match(corpus, /\{CORPUS_SIZE\} pinned commits/);
    const data = read('website/app/components/home/home-data.ts');
    assert.match(data, /import precision from "\.\.\/\.\.\/data\/precision\.json"/);
    assert.match(data, /CORPUS_SIZE = precision\.repos\.length/);
  });

  it('the site description still leads with the diff-not-the-backlog claim', () => {
    assert.match(read('website/app/layout.tsx'), /Fails on the diff, not the backlog\./);
  });
});
