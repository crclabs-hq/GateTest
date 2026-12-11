'use strict';

/**
 * Five visible defects found in 2026-11-05 screenshots, pinned.
 * Each rule has its control: the shape that was broken and the one that stays.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^﻿/, '');
const { monogram } = require('../website/app/lib/monogram.js');

test('monogram derives from the name (control: the retired "Ct" is gone)', () => {
  assert.strictEqual(monogram('Tallrig'), 'Ta');
  assert.strictEqual(monogram('Gluecron'), 'Gl');
  assert.strictEqual(monogram('No Slop'), 'NS');
  assert.strictEqual(monogram(''), '?');
  assert.notStrictEqual(monogram('Tallrig'), 'Ct');
});

test('stack cards take the badge from the name and use no arbitrary hues', () => {
  for (const rel of ['website/app/components/StackBar.tsx']) {
    const src = read(rel);
    assert.ok(/monogram\(PLATFORM_NAME\)/.test(src), `${rel}: platform badge must derive from PLATFORM_NAME`);
    assert.ok(!/badge:\s*"(Ct|Gc)"/.test(src), `${rel}: typed badge letters`);
    assert.ok(!/indigo-|amber-|orange-|slate-\d/.test(src), `${rel}: off-token colour`);
  }
});

test('corpus size on the homepage counts every pinned repo, from data (control: filter on ceiling would drop NodeGoat)', () => {
  // The glossy home page keeps the count in home-data.ts (CORPUS_SIZE) and the
  // corpus section prints it; neither derives it by filtering on a ceiling.
  const data = read('website/app/components/home/home-data.ts');
  const corpusSection = read('website/app/components/home/HomeCorpus.tsx');
  assert.ok(/export const CORPUS_SIZE = precision\.repos\.length;/.test(data));
  assert.ok(!/CORPUS_SIZE[^;]*ceiling/.test(data), 'the count must not filter the corpus by ceiling');
  assert.ok(/\{CORPUS_SIZE\} pinned commits/.test(corpusSection), 'the section prints the count from data');
  assert.ok(!/\b(19|20) pinned/.test(read('website/app/page.tsx') + corpusSection), 'count typed by hand');
  // Every pinned repository is drawn: the ceiling rows plus the floor rows.
  assert.ok(/typeof r\.ceiling === "number"/.test(corpusSection) && /typeof r\.floor === "number"/.test(corpusSection), 'rows cover ceiling repos and floor repos');
  const corpus = JSON.parse(read('reliability-corpus/real-world.json')).repos;
  const published = JSON.parse(read('website/app/data/precision.json')).repos;
  assert.strictEqual(published.length, corpus.length, 'precision.json is stale against the corpus: rerun scripts/real-world-precision.js');
  assert.ok(corpus.some((r) => typeof r.ceiling !== 'number'), 'control: the floor repo has no ceiling');
});

test('pricing subtitle counts come from TIERS, not literals', () => {
  const src = read('website/app/pricing/page.tsx');
  // GT-C.9: the sentence no longer counts tiers; the plan cards render from the product catalog.
  assert.ok(/OrgLadder/.test(src) && /PackSuites/.test(src), 'the ladder renders from the catalog components');
  assert.ok(!/\bSix one-time\b/.test(src));
  assert.ok(/<OrgLadder\s*\/>/.test(src) && /<PackSuites\s*\/>/.test(src), 'the ladder renders from the catalog components');
  assert.ok(/from "..\/components\/v2\/CatalogPricing"/.test(src), 'the components are imported from the one catalog renderer');
  assert.ok(!/\$\d{2,}/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), 'no hand-typed dollar price in the page');
  assert.ok(!/\b(Six|Four|Five) one-time\b/.test(src), 'no hand-typed tier count');
});

test('wide tables stack on narrow screens: every cell is labelled', () => {
  for (const rel of ['website/app/components/v2/Pricing.tsx', 'website/app/components/v2/Runs.tsx']) {
    const src = read(rel);
    assert.ok(src.includes('v2-table v2-table-stack'), `${rel}: not stacked`);
    const tds = (src.match(/<td\b/g) || []).length;
    const labelled = (src.match(/<td data-label=/g) || []).length;
    assert.strictEqual(labelled, tds, `${rel}: ${tds - labelled} unlabelled cell(s)`);
  }
  assert.ok(/\.v2-table-stack td::before/.test(read('website/app/globals.css')));
});

test('/scan/url keeps Scan Now enabled and validates inline, accessibly', () => {
  const src = read('website/app/scan/url/page.tsx');
  assert.ok(!/disabled=\{scanning \|\| !url\.trim\(\)\}/.test(src), 'button greyed before input');
  assert.ok(/role=\{urlError \? "alert"/.test(src) && /aria-describedby=\{urlError/.test(src) && /id=\{urlError \? "scan-url-error"/.test(src));
});
