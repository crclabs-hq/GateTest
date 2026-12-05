'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { analyzeUntrustedPageTimeouts } = require('../src/core/untrusted-page-timeout');

describe('GT-F.146 untrusted-page-timeout AST analyzer — control pairs', () => {
  it('Positive control 1: FIRES on bare page.evaluate and sibling eval methods without race/wrapper/deadline', () => {
    const src = [
      'async function scrape(page, frame) {',
      '  const a = await page.evaluate(() => document.title);',
      '  const b = await frame.evaluate(() => location.href);',
      '  const c = await page.evaluateHandle(() => document.body);',
      '  const d = await page.$eval("h1", (el) => el.textContent);',
      '  const e = await page.$$eval("a", (els) => els.length);',
      '  return { a, b, c, d, e };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src, { filePath: 'scrape.js' });
    assert.strictEqual(res.status, 'blocked');
    assert.strictEqual(res.checked, true);
    assert.strictEqual(res.unparsed, false);
    assert.deepStrictEqual(
      res.findings.map((f) => `${f.method}:${f.ruleId}`),
      [
        'evaluate:reliability:untrusted-page-eval-no-deadline',
        'evaluate:reliability:untrusted-page-eval-no-deadline',
        'evaluateHandle:reliability:untrusted-page-eval-no-deadline',
        '$eval:reliability:untrusted-page-eval-no-deadline',
        '$$eval:reliability:untrusted-page-eval-no-deadline',
      ],
    );
  });

  it('Positive control 2: FIRES on unbounded locator and page action/navigation calls', () => {
    const src = [
      'async function inspect(page) {',
      '  const title = await page.locator("h1").textContent();',
      '  const body = await locator("main").innerHTML();',
      '  await page.locator("button").waitFor();',
      '  await page.locator("button").first().click();',
      '  const box = await page.locator(".hero").boundingBox();',
      '  const html = await page.content();',
      '  await page.screenshot({ path: "out.png" });',
      '  await page.goto("https://untrusted.example");',
      '  return { title, body, box, html };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'blocked');
    assert.deepStrictEqual(
      res.findings.map((f) => f.method),
      ['textContent', 'innerHTML', 'waitFor', 'click', 'boundingBox', 'content', 'screenshot', 'goto'],
    );
    assert.ok(res.findings.every((f) => f.ruleId === 'reliability:untrusted-page-no-timeout'));
  });

  it('Positive control 3: FIRES on setDefaultTimeout(0), explicit timeout: 0, Infinity, and const 0', () => {
    const src = [
      'async function disabledTimeouts(page) {',
      '  page.setDefaultTimeout(0);',
      '  const text = await page.locator("h1").innerText();',
      '  const ZERO = 0;',
      '  await page.goto("https://untrusted.example", { timeout: ZERO });',
      '  await page.screenshot({ timeout: Infinity });',
      '  return text;',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'blocked');
    assert.deepStrictEqual(
      res.findings.map((f) => `${f.method}:${f.ruleId}`),
      [
        'setDefaultTimeout:reliability:untrusted-page-infinite-timeout',
        'innerText:reliability:untrusted-page-no-timeout',
        'goto:reliability:untrusted-page-infinite-timeout',
        'screenshot:reliability:untrusted-page-infinite-timeout',
      ],
    );
  });

  it('Positive control 4: setDefaultTimeout(5000) guards locator calls but does NOT guard page.evaluate', () => {
    const src = [
      'async function mixed(page) {',
      '  page.setDefaultTimeout(5000);',
      '  const heading = await page.locator("h1").textContent();',
      '  const title = await page.evaluate(() => document.title);',
      '  return { heading, title };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'blocked');
    assert.strictEqual(res.findings.length, 1);
    assert.strictEqual(res.findings[0].method, 'evaluate');
    assert.strictEqual(res.findings[0].ruleId, 'reliability:untrusted-page-eval-no-deadline');
  });

  it('Positive control 5: Promise.race without a timer/deadline sibling STILL FIRES', () => {
    const src = 'async function badRace(page) { return Promise.race([page.evaluate(() => 1), page.evaluate(() => 2)]); }';
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'blocked');
    assert.strictEqual(res.findings.length, 2);
  });

  it('Quiet control 1: explicit positive finite or dynamic { timeout } stays QUIET', () => {
    const src = [
      'async function boundedActions(page, timeoutMs) {',
      '  const opts = { timeout: 5 * 1000 };',
      '  const a = await page.locator("h1").textContent({ timeout: 5000 });',
      '  const b = await page.locator("p").innerText({ timeout: timeoutMs });',
      '  await page.goto("https://example.com", opts);',
      '  await page.screenshot({ path: "ok.png", timeout: 4000 });',
      '  return { a, b };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'passed');
    assert.deepStrictEqual(res.findings, []);
  });

  it('Quiet control 2: withTimeout and Promise.race with deadline/timer guard page.evaluate', () => {
    const src = [
      'async function boundedEval(page, deadline) {',
      '  const a = await withTimeout(page.evaluate(() => document.title), 3000);',
      '  const b = await Promise.race([page.evaluate(() => location.href), deadline]);',
      '  const task = page.evaluate(() => document.body.innerText);',
      '  const c = await Promise.race([task, new Promise((_, rej) => setTimeout(() => rej(new Error("t")), 2000))]);',
      '  const d = await withTimeout(async () => page.evaluate(() => 42), 2000);',
      '  return { a, b, c, d };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'passed');
    assert.deepStrictEqual(res.findings, []);
  });

  it('Quiet control 3: context.setDefaultTimeout(8000) guards locator calls and job deadline guards evaluate', () => {
    const src = [
      'async function boundedJob(context) {',
      '  context.setDefaultTimeout(8000);',
      '  const page = await context.newPage();',
      '  const text = await page.locator("body").innerText();',
      '  const signal = AbortSignal.timeout(10000);',
      '  const title = await page.evaluate(() => document.title);',
      '  return { text, title, signal };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'passed');
    assert.deepStrictEqual(res.findings, []);
  });

  it('Quiet control 4: non-browser code stays completely QUIET', () => {
    const src = [
      'async function nonBrowser(calculator, router, el) {',
      '  const v = calculator.evaluate("1 + 1");',
      '  const t = el.textContent;',
      '  router.goto("/dashboard");',
      '  const res = await fetch("https://api.example.com");',
      '  return { v, t, body: await res.text() };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(src);
    assert.strictEqual(res.status, 'passed');
    assert.deepStrictEqual(res.findings, []);
  });

  it('TypeScript support: parses .ts files via stripTypeScriptTypes + Acorn for both positive and quiet controls', () => {
    const hostileTs = 'export async function run(page: Page): Promise<string> { return await page.locator("h1").textContent() ?? ""; }';
    const safeTs = 'export async function run(page: Page): Promise<string> { return await page.locator("h1").textContent({ timeout: 3000 }) ?? ""; }';
    const hostile = analyzeUntrustedPageTimeouts(hostileTs, { filePath: 'worker.ts' });
    const safe = analyzeUntrustedPageTimeouts(safeTs, { filePath: 'worker.ts' });
    assert.strictEqual(hostile.status, 'blocked');
    assert.strictEqual(hostile.findings.length, 1);
    assert.strictEqual(safe.status, 'passed');
    assert.strictEqual(safe.findings.length, 0);
  });

  it('Honesty control: unparseable JS and non-string input return status not_checked and unparsed true', () => {
    const badSyntax = analyzeUntrustedPageTimeouts('async function broken( { await page.evaluate( ; }', { filePath: 'bad.js' });
    assert.strictEqual(badSyntax.status, 'not_checked');
    assert.strictEqual(badSyntax.checked, false);
    assert.strictEqual(badSyntax.unparsed, true);
    assert.deepStrictEqual(badSyntax.findings, []);

    const badInput = analyzeUntrustedPageTimeouts(null);
    assert.strictEqual(badInput.status, 'not_checked');
    assert.strictEqual(badInput.checked, false);
    assert.strictEqual(badInput.unparsed, true);
    assert.deepStrictEqual(badInput.findings, []);
  });
});
