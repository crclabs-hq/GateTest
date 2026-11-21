'use strict';

// GT-S.16 telemetry-poisoning guards (ADR-015 3.2.3, Doctrine 16).
// Control pair: 1,000 silences from one org demote nothing; the same
// silence rate spread over MIN_DISTINCT_ORGS orgs does. Protected families
// keep their floor; telemetry never promotes.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildDemotions } = require('../scripts/generate-rule-demotions.js');
const { applyDemotion } = require('../src/core/rule-demotion.js');
const {
  MAX_SILENCES_PER_ORG, MIN_DISTINCT_ORGS, MIN_SCANS,
} = require('../website/app/lib/rule-noise');

const SCANS = Math.max(MIN_SCANS, MIN_DISTINCT_ORGS);
const rowsFor = (id, org, silenced, fired) => Array.from({ length: SCANS }, () => ({
  ts: '2026-11-20T00:00:00Z', org, rules: [{ id, fired: fired / SCANS, silenced: silenced / SCANS }],
}));

test('one org, 1,000 silences: nothing is demoted', () => {
  const built = buildDemotions(rowsFor('noisy:rule', 'org-a', 1000, 50));
  assert.deepEqual(built.demotions, {});
  // the cap alone already holds the counted rate under the 20% line
});

test('control: the same rule silenced by MIN_DISTINCT_ORGS orgs is demoted', () => {
  const rows = [];
  for (let i = 0; i < MIN_DISTINCT_ORGS; i++) rows.push(...rowsFor('noisy:rule', `org-${i}`, MAX_SILENCES_PER_ORG, 10));
  const built = buildDemotions(rows);
  assert.ok(built.demotions['noisy:rule'], JSON.stringify(built));
  assert.equal(built.demotions['noisy:rule'].to, 'warning');
  assert.equal(built.demotions['noisy:rule'].orgs, MIN_DISTINCT_ORGS);
});

test('one fewer org than the floor, with the same volume: not demoted', () => {
  const rows = [];
  for (let i = 0; i < MIN_DISTINCT_ORGS - 1; i++) rows.push(...rowsFor('noisy:rule', `org-${i}`, 500, 10));
  assert.deepEqual(buildDemotions(rows).demotions, {});
});

test('no org identity on any row: not checked, never demoted', () => {
  const rows = rowsFor('noisy:rule', undefined, 1000, 10);
  const built = buildDemotions(rows);
  assert.equal(built.status, 'not-checked');
  assert.match(built.reason, /org identity unavailable/);
  assert.deepEqual(built.demotions, {});
});

test('protected family, heavy multi-org silences: stays at warning or above', () => {
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push(...rowsFor('secrets:hardcoded-key', `org-${i}`, MAX_SILENCES_PER_ORG, 10));
  const d = buildDemotions(rows).demotions['secrets:hardcoded-key'];
  assert.ok(d);
  assert.equal(d.to, 'warning');
  assert.equal(d.protectedFamily, 'secrets');
  assert.equal(applyDemotion('secrets:hardcoded-key', 'error', { demotions: { 'secrets:hardcoded-key': d } }).severity, 'warning');
  // a hand-edited table asking for info is ignored: the floor holds
  const bad = { 'secrets:hardcoded-key': { from: 'error', to: 'info' } };
  assert.equal(applyDemotion('secrets:hardcoded-key', 'error', { demotions: bad }).severity, 'error');
});

test('telemetry never promotes: warning and info are untouched, no entry ever raises', () => {
  const table = { 'x:y': { from: 'warning', to: 'error' }, 'a:b': { from: 'error', to: 'warning' } };
  assert.equal(applyDemotion('x:y', 'warning', { demotions: table }).severity, 'warning');
  assert.equal(applyDemotion('x:y', 'info', { demotions: table }).severity, 'info');
  assert.equal(applyDemotion('a:b', 'info', { demotions: table }).severity, 'info');
  const rows = [];
  for (let i = 0; i < MIN_DISTINCT_ORGS; i++) rows.push(...rowsFor('n:r', `o${i}`, 10, 10));
  for (const d of Object.values(buildDemotions(rows).demotions)) assert.equal(d.to, 'warning');
});
