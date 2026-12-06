'use strict';

// Control-pair tests for [GT-F.145]: AST analyzer for Playwright/Puppeteer
// route-only network containment (src/core/playwright-route-containment.js).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { RULE_ID, analyzePlaywrightRouteContainment } = require('../src/core/playwright-route-containment');

describe('[GT-F.145] Playwright/Puppeteer route-only network containment (control pairs)', () => {
  it('POSITIVE CONTROL 1: page.route abort() with no proxy/offline/netns fires with bypass explanation', () => {
    const src = [
      "const { chromium } = require('playwright');",
      'async function run(url) {',
      '  const browser = await chromium.launch();',
      '  const page = await browser.newPage();',
      "  await page.route('**/*', (r) => r.abort());",
      '  await page.goto(url);',
      '}',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'hostile-page-route.js' });
    assert.equal(res.status, 'advisory');
    assert.equal(res.checked, true);
    assert.equal(res.unparsed, false);
    assert.equal(res.findings.length, 1);
    const f = res.findings[0];
    assert.equal(f.ruleId, RULE_ID);
    assert.equal(f.severity, 'warning');
    assert.equal(f.standing, 'advisory');
    assert.equal(f.line, 5);
    assert.equal(f.call, 'page.route');
    assert.match(f.message, /sendBeacon/);
    assert.match(f.message, /WebSocket/);
    assert.match(f.message, /prefetch/);
    assert.match(f.message, /WebRTC\/STUN UDP/);
  });

  it('POSITIVE CONTROL 2: --force-webrtc-ip-handling-policy launch flag is NOT accepted as containment', () => {
    const src = [
      "const { chromium } = require('playwright');",
      'async function run(url) {',
      "  const browser = await chromium.launch({ args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });",
      '  const context = await browser.newContext();',
      "  await context.route('**/*', async (route) => {",
      "    if (route.request().url().includes('127.0.0.1')) return route.abort();",
      '    return route.continue();',
      '  });',
      '  const page = await context.newPage();',
      '  await page.goto(url);',
      '}',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'flag-only.js' });
    assert.equal(res.status, 'advisory');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].line, 5);
    assert.equal(res.findings[0].call, 'context.route');
    assert.deepEqual(res.containment.rejectedGuards, ['--force-webrtc-ip-handling-policy']);
    assert.match(res.findings[0].message, /--force-webrtc-ip-handling-policy/);
  });

  it('POSITIVE CONTROL 2b: proxy + --force-webrtc-ip-handling-policy without addInitScript RTCPeerConnection removal still fires', () => {
    const src = [
      "const { chromium } = require('playwright');",
      'async function run(url) {',
      '  const browser = await chromium.launch({',
      "    proxy: { server: 'http://127.0.0.1:8888' },",
      "    args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],",
      '  });',
      '  const context = await browser.newContext();',
      "  await context.addInitScript('// delete window.RTCPeerConnection;');",
      "  await context.route('**/*', (r) => r.abort());",
      '  await (await context.newPage()).goto(url);',
      '}',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'proxy-without-rtc.js' });
    assert.equal(res.findings.length, 1);
    assert.equal(res.containment.hasEgressProxy, true);
    assert.equal(res.containment.hasRtcDisabled, false);
    assert.equal(res.containment.contained, false);
  });

  it('POSITIVE CONTROL 3: Puppeteer setRequestInterception(true) + req.abort() with no proxy fires', () => {
    const src = [
      "const puppeteer = require('puppeteer');",
      'async function run(url) {',
      '  const browser = await puppeteer.launch();',
      '  const page = await browser.newPage();',
      '  await page.setRequestInterception(true);',
      "  page.on('request', (req) => {",
      "    if (req.url().startsWith('http://169.254.169.254')) return req.abort();",
      '    return req.continue();',
      '  });',
      '  await page.goto(url);',
      '}',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'puppeteer-hostile.js' });
    assert.equal(res.status, 'advisory');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, RULE_ID);
    assert.equal(res.findings[0].line, 5);
    assert.equal(res.findings[0].call, 'page.setRequestInterception');
  });

  it('QUIET CONTROL 1: egress proxy + addInitScript deleting RTCPeerConnection stays quiet', () => {
    const src = [
      "const { chromium } = require('playwright');",
      'async function run(url) {',
      "  const browser = await chromium.launch({ proxy: { server: 'http://127.0.0.1:8888' } });",
      '  const context = await browser.newContext();',
      '  await context.addInitScript(() => { delete window.RTCPeerConnection; });',
      "  await context.route('**/*', (r) => r.abort());",
      '  await (await context.newPage()).goto(url);',
      '}',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'safe-proxy-rtc.js' });
    assert.equal(res.status, 'passed');
    assert.equal(res.checked, true);
    assert.equal(res.findings.length, 0);
    assert.equal(res.containment.contained, true);
    assert.equal(res.containment.hasEgressProxy, true);
    assert.equal(res.containment.hasRtcDisabled, true);
  });

  it('QUIET CONTROL 2: browser.newContext({ offline: true }) stays quiet', () => {
    const src = [
      "const { chromium } = require('playwright');",
      'async function run(html) {',
      '  const browser = await chromium.launch();',
      '  const context = await browser.newContext({ offline: true });',
      "  await context.route('**/*', (r) => r.abort());",
      '  const page = await context.newPage();',
      '  await page.setContent(html);',
      '}',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'safe-offline.js' });
    assert.equal(res.status, 'passed');
    assert.equal(res.findings.length, 0);
    assert.equal(res.containment.contained, true);
    assert.equal(res.containment.hasOffline, true);
  });

  it('QUIET CONTROL 2b: network namespace isolation (unshare -rn) stays quiet', () => {
    const src = [
      "const { spawn } = require('child_process');",
      "const { chromium } = require('playwright');",
      "spawn('unshare', ['-rn', 'chromium']);",
      'async function run(page) {',
      "  await page.route('**/*', (r) => r.abort());",
      '}',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'safe-netns.js' });
    assert.equal(res.status, 'passed');
    assert.equal(res.findings.length, 0);
    assert.equal(res.containment.hasNetNs, true);
  });

  it('QUIET CONTROL 3: ordinary Playwright test mocking via route.fulfill() stays quiet', () => {
    const src = [
      "const { test } = require('@playwright/test');",
      "test('renders empty users list', async ({ page }) => {",
      "  await page.route('/api/users', (r) => r.fulfill({ json: [] }));",
      "  await page.goto('/users');",
      '});',
    ].join('\n');
    const res = analyzePlaywrightRouteContainment(src, { filePath: 'users.spec.js' });
    assert.equal(res.status, 'passed');
    assert.equal(res.findings.length, 0);
  });

  it('TYPE-STRIPPING CONTROL: parses TypeScript files and evaluates positive + quiet controls accurately', () => {
    const hostileTs = [
      "import { chromium, Route } from 'playwright';",
      'export async function render(url: string): Promise<void> {',
      '  const browser = await chromium.launch();',
      '  const page = await browser.newPage();',
      "  await page.route('**/*', (r: Route) => r.abort());",
      '  await page.goto(url);',
      '}',
    ].join('\n');
    const safeTs = [
      "import { chromium, Route } from 'playwright';",
      'export async function render(url: string): Promise<void> {',
      "  const browser = await chromium.launch({ proxy: { server: 'http://127.0.0.1:8888' } });",
      '  const context = await browser.newContext();',
      "  await context.addInitScript('delete window.RTCPeerConnection;');",
      "  await context.route('**/*', (r: Route) => r.abort());",
      '  await (await context.newPage()).goto(url);',
      '}',
    ].join('\n');
    assert.equal(analyzePlaywrightRouteContainment(hostileTs, { filePath: 'render.ts' }).findings.length, 1);
    assert.equal(analyzePlaywrightRouteContainment(safeTs, { filePath: 'render.ts' }).findings.length, 0);
  });

  it('HONESTY CONTROL: unparseable JS returns not_checked with unparsed: true', () => {
    const res = analyzePlaywrightRouteContainment('async function broken( { page.route(', { filePath: 'broken.js' });
    assert.equal(res.status, 'not_checked');
    assert.equal(res.checked, false);
    assert.equal(res.unparsed, true);
    assert.equal(res.reason, 'parse_error');
    assert.deepEqual(res.findings, []);
  });
});
