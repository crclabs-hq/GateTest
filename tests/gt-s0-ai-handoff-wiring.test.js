'use strict';

// [GT-S.0] AI Handoff wiring tests — verifies website/app/lib/ai-handoff.js is
// wired into hosted scan reports (/scan/status & /dashboard) via
// <AiHandoffExport />, with positive & negative controls.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadComponent, render, React } = require('./helpers/render-tsx');
const { FORBIDDEN } = require('./helpers/vendor-names');
const { SUPPORTED_FORMATS, FORMAT_FILENAMES, buildFindings, counts, formatHandoff } = require('../website/app/lib/ai-handoff.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const REALISTIC_MODULES = [
  { name: 'secrets', status: 'failed', checks: 8, issues: 1, duration: 42, details: ['error: src/config/env.ts:14 — hardcoded API key detected'] },
  {
    name: 'security',
    status: 'failed',
    checks: 12,
    issues: 2,
    duration: 95,
    details: [
      'src/api/query.ts:88:12 — SQL injection surface on unescaped parameter',
      'warning: src/http/headers.ts:5 — missing Content-Security-Policy header',
    ],
  },
  { name: 'syntax', status: 'passed', checks: 20, issues: 0, duration: 15, details: [] },
  { name: 'documentation', status: 'failed', checks: 2, issues: 1, duration: 8, details: ['info: repository missing SECURITY.md'] },
];

const CLEAN_MODULES = [
  { name: 'syntax', status: 'passed', checks: 14, issues: 0, duration: 12, details: [] },
  { name: 'secrets', status: 'passed', checks: 6, issues: 0, duration: 19 },
];

describe('GT-S.0 AI handoff formatter contract (positive & negative controls)', () => {
  it('POSITIVE: all 6 SUPPORTED_FORMATS produce non-empty valid payloads with accurate filenames & counts', () => {
    const findings = buildFindings(REALISTIC_MODULES);
    assert.deepEqual(counts(findings), { total: 4, error: 2, warning: 1, info: 1 });
    const opts = { repoUrl: 'https://github.com/acme/service', tier: 'full' };
    for (const fmt of SUPPORTED_FORMATS) {
      const res = formatHandoff(fmt, findings, opts);
      assert.ok(res.content.length > 40, `${fmt} produced unexpectedly short content`);
      assert.equal(res.filename, FORMAT_FILENAMES[fmt], `${fmt} filename mismatch`);
      assert.equal(res.mimeType, fmt === 'json' ? 'application/json' : 'text/markdown', `${fmt} mimeType mismatch`);
      assert.match(res.content, /https:\/\/github\.com\/acme\/service/, `${fmt} missing repoUrl`);
      assert.match(res.content, /SQL injection surface/, `${fmt} missing security finding`);
      if (fmt === 'json') {
        const parsed = JSON.parse(res.content);
        assert.equal(parsed.schema, 'gatetest-findings@1');
        assert.equal(parsed.repoUrl, opts.repoUrl);
        assert.equal(parsed.tier, opts.tier);
        assert.equal(parsed.counts.total, 4);
        assert.equal(parsed.findings.length, 4);
      }
    }
  });

  it('NEGATIVE: clean modules produce zero findings and zero counts', () => {
    const findings = buildFindings(CLEAN_MODULES);
    assert.equal(findings.length, 0);
    assert.deepEqual(counts(findings), { total: 0, error: 0, warning: 0, info: 0 });
  });
});

describe('GT-S.0 <AiHandoffExport /> rendered behaviour, vendor neutrality & fail-closed controls', () => {
  const mod = loadComponent('app/components/AiHandoffExport.tsx');
  const { default: AiHandoffExport, sanitizeFilename, websiteFormatLabel, buildWebsiteHandoff } = mod;
  const { nextTabIndex } = loadComponent('app/components/report/report-logic.ts');

  it('POSITIVE: renders vendor-neutral export panel with all 6 format tabs, count, copy & download actions', () => {
    const html = render(React.createElement(AiHandoffExport, { modules: REALISTIC_MODULES, repoUrl: 'https://github.com/acme/service', tier: 'full' }));
    for (const re of [/data-ai-handoff-export/, /role="tablist"/, /role="tabpanel"/, /4 findings/, /Copy export/, /Download gatetest-findings\.agent\.md/]) {
      assert.match(html, re);
    }
    assert.doesNotMatch(html, FORBIDDEN, 'rendered website HTML must contain zero vendor/model names');
    for (const fmt of SUPPORTED_FORMATS) assert.ok(html.includes(websiteFormatLabel(fmt)), `missing tab label ${websiteFormatLabel(fmt)}`);
  });

  it('POSITIVE: website exports across ALL 6 formats contain zero vendor/model names in label, filename, or content', () => {
    const findings = buildFindings(REALISTIC_MODULES);
    const opts = { repoUrl: 'https://github.com/acme/service', tier: 'full' };
    for (const fmt of SUPPORTED_FORMATS) {
      const label = websiteFormatLabel(fmt);
      const res = buildWebsiteHandoff(fmt, findings, opts);
      assert.doesNotMatch(label, FORBIDDEN, `${fmt} label leaked vendor name: ${label}`);
      assert.doesNotMatch(res.filename, FORBIDDEN, `${fmt} filename leaked vendor name: ${res.filename}`);
      assert.doesNotMatch(res.content, FORBIDDEN, `${fmt} content leaked vendor name`);
    }
  });

  it('NEGATIVE: hides panel on empty/clean modules and fails closed without throwing on malformed DB rows', () => {
    assert.equal(render(React.createElement(AiHandoffExport, { modules: CLEAN_MODULES })), '');
    assert.equal(render(React.createElement(AiHandoffExport, { modules: [] })), '');
    const malformed = [{ name: 'sec', status: 'failed', details: [Object.create(null)] }];
    assert.equal(render(React.createElement(AiHandoffExport, { modules: malformed })), '');
  });

  it('POSITIVE & NEGATIVE: sanitizeFilename handles valid names, non-strings, leading hyphens/dots, and unsafe chars', () => {
    for (const fmt of SUPPORTED_FORMATS) {
      const fn = buildWebsiteHandoff(fmt, buildFindings(REALISTIC_MODULES), {}).filename;
      assert.equal(sanitizeFilename(fn), fn);
    }
    for (const bad of [null, undefined, 123, {}, '---', '...']) assert.equal(sanitizeFilename(bad), 'gatetest-findings.txt');
    const dashFlag = sanitizeFilename('-rf');
    assert.equal(dashFlag, 'rf');
    assert.doesNotMatch(dashFlag, /^[-._]/);
    const unsafe = sanitizeFilename('../../evil<script> name?.md');
    assert.match(unsafe, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    assert.doesNotMatch(unsafe, /\.\.|\/|<|>/);
  });

  it('POSITIVE: tablist keyboard contract supports ArrowRight, ArrowLeft, Home, and End', () => {
    assert.equal(nextTabIndex('ArrowRight', 5, 6), 0);
    assert.equal(nextTabIndex('ArrowLeft', 0, 6), 5);
    assert.equal(nextTabIndex('Home', 4, 6), 0);
    assert.equal(nextTabIndex('End', 1, 6), 5);
    assert.equal(nextTabIndex('Enter', 1, 6), null);
  });
});

describe('GT-S.0 component safety, honesty, typing, CSS imports, and report page wiring', () => {
  const component = read('website/app/components/AiHandoffExport.tsx');
  const dts = read('website/app/lib/ai-handoff.d.ts');
  const statusPage = read('website/app/scan/status/page.tsx');
  const dashboardPage = read('website/app/dashboard/page.tsx');

  it('guards clipboard/download/URL/Blob APIs, cleans up DOM/timers/URLs, imports report CSS, and uses zero hardcoded colors', () => {
    for (const re of [
      /navigator\.clipboard\.writeText/, /Copy blocked/, /Download blocked/, /typeof Blob === "function"/,
      /typeof URL\.createObjectURL === "function"/, /typeof URL\.revokeObjectURL === "function"/,
      /finally\s*\{\s*link\?\.remove\(\);/, /nextTabIndex\(/, /mountedRef/, /clearTimeout/,
      /import "\.\/report\/report\.css";/, /import "\.\/report\/report-rows\.css";/,
    ]) assert.match(component, re);
    assert.doesNotMatch(component, /(?<!&)#(?:[0-9a-fA-F]{3,8})(?![\w-])|rgba?\(|hsla?\(/);
    assert.doesNotMatch(component, /\b(?:text|bg|border)-(?:red|orange|amber|yellow|rose|green|emerald|lime)-\d{2,3}\b/);
  });

  it('REGRESSION: handleDownload clears statusTimerRef to null and resets actionState to idle on success', () => {
    const dlStart = component.indexOf('function handleDownload()');
    assert.ok(dlStart !== -1, 'missing handleDownload');
    const dlBody = component.slice(dlStart, component.indexOf('const copyAriaLabel', dlStart));
    assert.match(dlBody, /clearTimeout\(statusTimerRef\.current\);\s*statusTimerRef\.current = null;/);
    const tryStart = dlBody.indexOf('try {');
    const catchStart = dlBody.indexOf('} catch', tryStart);
    assert.ok(tryStart !== -1 && catchStart > tryStart, 'missing try/catch in handleDownload');
    const tryBody = dlBody.slice(tryStart, catchStart);
    assert.match(tryBody, /link\.click\(\);[\s\S]*?setActionState\("idle"\);/);
    const copyStart = component.indexOf('async function handleCopy()');
    const copyBody = component.slice(copyStart, dlStart);
    assert.match(copyBody, /clearTimeout\(statusTimerRef\.current\);\s*statusTimerRef\.current = null;/);
  });

  it('provides strict TypeScript declarations with zero any types', () => {
    assert.match(dts, /export function formatHandoff\(/);
    assert.match(dts, /export function buildFindings\(/);
    assert.match(dts, /export const SUPPORTED_FORMATS:/);
    assert.doesNotMatch(dts, /\bany\b/);
  });

  it('wires <AiHandoffExport /> alongside <FindingsPanel /> in both hosted report pages', () => {
    for (const [label, src] of [['website/app/scan/status/page.tsx', statusPage], ['website/app/dashboard/page.tsx', dashboardPage]]) {
      assert.match(src, /import AiHandoffExport from "@\/app\/components\/AiHandoffExport";/, `${label}: missing import`);
      assert.match(src, /<FindingsPanel\b[\s\S]*?<AiHandoffExport\b/, `${label}: must render alongside FindingsPanel`);
      assert.match(src, /<AiHandoffExport[^>]*modules=\{/, `${label}: missing modules prop`);
      assert.match(src, /<AiHandoffExport[^>]*repoUrl=\{/, `${label}: missing repoUrl prop`);
      assert.match(src, /<AiHandoffExport[^>]*tier=\{/, `${label}: missing tier prop`);
    }
  });
});
