'use strict';

// [GT-S.0] AI Handoff wiring tests — verifies website/app/lib/ai-handoff.js is
// wired into hosted scan reports (/scan/status & /dashboard) via
// <AiHandoffExport />, with positive & negative controls.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadComponent, render, React } = require('./helpers/render-tsx');
const {
  SUPPORTED_FORMATS,
  FORMAT_LABELS,
  FORMAT_FILENAMES,
  buildFindings,
  counts,
  formatHandoff,
} = require('../website/app/lib/ai-handoff.js');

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
    const tally = counts(findings);
    assert.deepEqual(tally, { total: 4, error: 2, warning: 1, info: 1 });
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

describe('GT-S.0 <AiHandoffExport /> rendered behaviour & controls', () => {
  const mod = loadComponent('app/components/AiHandoffExport.tsx');
  const AiHandoffExport = mod.default;
  const { sanitizeFilename } = mod;

  it('POSITIVE: renders export panel with all 6 format tabs, count, copy & download actions', () => {
    const html = render(
      React.createElement(AiHandoffExport, {
        modules: REALISTIC_MODULES,
        repoUrl: 'https://github.com/acme/service',
        tier: 'full',
      }),
    );
    assert.match(html, /data-ai-handoff-export/);
    assert.match(html, /role="tablist"/);
    assert.match(html, /role="tabpanel"/);
    assert.match(html, /4 findings/);
    assert.match(html, /Copy export/);
    assert.match(html, /Download gatetest-findings\.claude\.md/);
    for (const fmt of SUPPORTED_FORMATS) {
      assert.ok(html.includes(FORMAT_LABELS[fmt]), `missing tab label ${FORMAT_LABELS[fmt]}`);
    }
  });

  it('NEGATIVE: hides the export panel completely when modules have zero findings', () => {
    assert.equal(render(React.createElement(AiHandoffExport, { modules: CLEAN_MODULES })), '');
    assert.equal(render(React.createElement(AiHandoffExport, { modules: [] })), '');
  });

  it('POSITIVE & NEGATIVE: sanitizeFilename keeps valid filenames and neutralizes unsafe characters', () => {
    for (const fmt of SUPPORTED_FORMATS) {
      assert.equal(sanitizeFilename(FORMAT_FILENAMES[fmt]), FORMAT_FILENAMES[fmt]);
    }
    const unsafe = sanitizeFilename('../../evil<script> name?.md');
    assert.match(unsafe, /^[a-zA-Z0-9._-]+$/);
    assert.doesNotMatch(unsafe, /\.\.|\/|<|>/);
    assert.equal(sanitizeFilename('...'), 'gatetest-findings.md');
  });
});

describe('GT-S.0 component safety, honesty, typing, and report page wiring', () => {
  const component = read('website/app/components/AiHandoffExport.tsx');
  const dts = read('website/app/lib/ai-handoff.d.ts');
  const statusPage = read('website/app/scan/status/page.tsx');
  const dashboardPage = read('website/app/dashboard/page.tsx');

  it('handles clipboard rejection honestly, cleans up timers/object URLs, and uses zero hardcoded colors', () => {
    for (const re of [/navigator\.clipboard\.writeText/, /Copy blocked/, /mountedRef/, /clearTimeout/, /URL\.createObjectURL/, /URL\.revokeObjectURL/, /sanitizeFilename\(/]) {
      assert.match(component, re);
    }
    assert.doesNotMatch(component, /(?<!&)#(?:[0-9a-fA-F]{3,8})(?![\w-])|rgba?\(|hsla?\(/);
    assert.doesNotMatch(component, /\b(?:text|bg|border)-(?:red|orange|amber|yellow|rose|green|emerald|lime)-\d{2,3}\b/);
  });

  it('provides strict TypeScript declarations with zero any types', () => {
    assert.match(dts, /export function formatHandoff\(/);
    assert.match(dts, /export function buildFindings\(/);
    assert.match(dts, /export const SUPPORTED_FORMATS:/);
    assert.doesNotMatch(dts, /\bany\b/);
  });

  it('wires <AiHandoffExport /> alongside <FindingsPanel /> in both hosted report pages', () => {
    for (const [label, src] of [
      ['website/app/scan/status/page.tsx', statusPage],
      ['website/app/dashboard/page.tsx', dashboardPage],
    ]) {
      assert.match(src, /import AiHandoffExport from "@\/app\/components\/AiHandoffExport";/, `${label}: missing import`);
      assert.match(src, /<FindingsPanel\b[\s\S]*?<AiHandoffExport\b/, `${label}: must render alongside FindingsPanel`);
      assert.match(src, /<AiHandoffExport[^>]*modules=\{/, `${label}: missing modules prop`);
      assert.match(src, /<AiHandoffExport[^>]*repoUrl=\{/, `${label}: missing repoUrl prop`);
      assert.match(src, /<AiHandoffExport[^>]*tier=\{/, `${label}: missing tier prop`);
    }
  });
});
