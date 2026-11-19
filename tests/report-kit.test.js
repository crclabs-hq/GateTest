'use strict';

// The glossy scan report kit (design/report-r1): the pure decisions behind it. Every rule has its control pair: the
// real input that fires it, and the idiom beside it that must stay quiet.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installTsRequire } = require('./helpers/route-harness');

const WEB = path.join(__dirname, '..', 'website', 'app');
let logic;
let table;

before(() => {
  installTsRequire();
  logic = require(path.join(WEB, 'components', 'report', 'report-logic.ts'));
  table = require(path.join(WEB, 'components', 'report', 'CheckTable.tsx'));
});

describe('the tablist keyboard contract', () => {
  it('ArrowRight and ArrowLeft move and wrap; Home and End jump', () => {
    assert.equal(logic.nextTabIndex('ArrowRight', 0, 4), 1);
    assert.equal(logic.nextTabIndex('ArrowRight', 3, 4), 0, 'wraps forward');
    assert.equal(logic.nextTabIndex('ArrowLeft', 0, 4), 3, 'wraps back');
    assert.equal(logic.nextTabIndex('Home', 2, 4), 0);
    assert.equal(logic.nextTabIndex('End', 1, 4), 3);
  });
  it('CONTROL: any other key is not a tab key, and an empty tablist moves nowhere', () => {
    for (const k of ['Enter', ' ', 'a', 'ArrowDown', 'Tab']) assert.equal(logic.nextTabIndex(k, 1, 4), null, k);
    assert.equal(logic.nextTabIndex('ArrowRight', 0, 0), null);
  });
});

describe('the verdict mark is a shape, and an unread result is a ring', () => {
  it('found is the amber square, passed is the orb, running is the arc', () => {
    assert.equal(logic.markShape('found'), 'found');
    assert.equal(logic.markShape('passed'), 'passed');
    assert.equal(logic.markShape('running'), 'running');
  });
  it('CONTROL: not checked, failed to run and missing are never the pass orb', () => {
    for (const k of ['notChecked', 'failed', 'missing']) assert.equal(logic.markShape(k), 'ring', k);
  });
});

describe('what the tally counts', () => {
  const modules = [
    { name: 'syntax', status: 'passed' },
    { name: 'lint', status: 'failed' },
    { name: 'secrets', status: 'failed' },
    { name: 'seo', status: 'skipped' },
  ];
  it('a skipped module is not checked, never a pass', () => {
    assert.deepEqual(logic.moduleTally(modules), { passed: 1, failed: 2, notChecked: 1 });
  });
  it('names the checks that found problems, in reported order', () => {
    assert.deepEqual(logic.failingModules(modules), ['lint', 'secrets']);
  });
  it('CONTROL: a run with nothing failed names nothing', () => {
    assert.deepEqual(logic.failingModules([{ name: 'syntax', status: 'passed' }]), []);
  });
  it('formats a duration with its unit, and says "not recorded" for nonsense', () => {
    assert.equal(logic.formatMs(340), '340 ms');
    assert.equal(logic.formatMs(4210), '4.2 s');
    assert.equal(logic.formatMs(NaN), 'not recorded');
    assert.equal(logic.formatMs(-1), 'not recorded');
  });
});

describe('a check row: shape and word, and a skipped check is not a pass', () => {
  it('passed, failed, skipped, running and queued each get a distinct glyph', () => {
    const glyphs = ['passed', 'failed', 'skipped', 'running', 'pending'].map((status) => table.checkMark({ status, issues: 2 }).glyph);
    assert.deepEqual(glyphs, ['pass', 'blocking', 'notChecked', 'running', 'queued']);
    assert.equal(table.checkMark({ status: 'failed', issues: 1 }).word, '1 issue');
    assert.equal(table.checkMark({ status: 'failed', issues: 3 }).word, '3 issues');
  });
  it('CONTROL: a skipped check never reads as passed', () => {
    assert.notEqual(table.checkMark({ status: 'skipped', issues: 0 }).glyph, 'pass');
    assert.equal(table.checkMark({ status: 'skipped', issues: 0 }).word, 'not checked');
  });
});

describe('the kit uses tokens only', () => {
  const css = ['components/report/report.css', 'components/report/report-rows.css', 'components/state-glyph.css']
    .map((rel) => fs.readFileSync(path.join(WEB, rel), 'utf8')).join('\n');
  it('no colour literal in the report stylesheets (the token file holds every value)', () => {
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/);
  });
  it('no green anywhere in the kit, and amber only through the found tokens', () => {
    assert.doesNotMatch(css, /green|emerald|--success/i);
    assert.match(css, /var\(--found/);
  });
  it('motion is removed under prefers-reduced-motion', () => {
    assert.match(css, /prefers-reduced-motion: reduce/);
  });
  it('the findings tablist is a real tablist with roving tabindex', () => {
    const tabs = fs.readFileSync(path.join(WEB, 'components', 'report', 'ReportTabs.tsx'), 'utf8');
    for (const must of ['role="tablist"', 'role="tab"', 'role="tabpanel"', 'aria-selected', 'aria-controls', 'aria-labelledby', 'tabIndex={i === active ? 0 : -1}', 'nextTabIndex']) {
      assert.ok(tabs.includes(must), must);
    }
  });
});
