'use strict';

// A module that could not look at part of its job never wears the pass mark on the scan page (Doctrine 1, 6).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { loadComponent, render, React } = require('./helpers/render-tsx');

const state = loadTsRoute('app/scan/status/scan-state.ts');
const panels = loadComponent('app/scan/status/ScanStatusPanels.tsx');
const MOD = (name, status = 'passed', extra = {}) => ({ name, status, checks: 1, issues: 0, duration: 1, ...extra });
const row = (m) => render(React.createElement(panels.ModuleRows, { modules: [m] })).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const NC = 'reached its work limit before finishing; could not read part of its input';

describe('a partly checked module on the scan page', () => {
  it('a passed row says partly checked and why', () => {
    const html = row(MOD('ssrf', 'passed', { notChecked: NC }));
    assert.match(html, /partly checked/);
    assert.ok(html.includes(`Not checked: ${NC}`), html);
    assert.doesNotMatch(html, /\bpassed\b/);
  });
  it('a failed row keeps its findings and says why', () => {
    const html = row(MOD('ssrf', 'failed', { issues: 1, details: ['a.js:1 x'], notChecked: NC }));
    assert.match(html, /1 issue/);
    assert.ok(html.includes(`Not checked: ${NC}`), html);
  });
  it('raw engine text never reaches the page', () => assert.doesNotMatch(row(MOD('ssrf', 'passed', { notChecked: 'ENOENT /opt/gatetest/x' })), /ENOENT|opt/));
  it('control: a fully checked row is passed', () => {
    assert.match(row(MOD('ssrf')), /\bpassed\b/);
    assert.doesNotMatch(row(MOD('ssrf')), /Not checked|partly/);
  });
  it('a run holding one is not a run where everything finished', () => {
    assert.deepEqual(state.notRunNames({ modules: [MOD('ssrf', 'passed', { notChecked: NC }), MOD('lint')] }), ['ssrf']);
  });
});
