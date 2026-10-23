'use strict';
/**
 * Test doubles for the visualRegression module, shared by
 * tests/report-dir-everywhere.test.js and tests/visual-diff-report-dir.test.js
 * (one definition — Doctrine #4): a solid-grey PNG, a browser that
 * screenshots it, and two module runs against one project root under
 * whatever env the caller has set.
 */

const { GateTestConfig } = require('../../src/index.js');

/** A 4x4 PNG of one grey level, and a browser double that screenshots it. */
function solidPng(level) {
  const { PNG } = require('pngjs');
  const png = new PNG({ width: 4, height: 4 });
  png.data.fill(level);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  return PNG.sync.write(png);
}
function browserShowing(buffer) {
  const page = { goto: async () => {}, addStyleTag: async () => {}, evaluate: async () => {}, waitForTimeout: async () => {}, screenshot: async () => buffer, close: async () => {} };
  return { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
}

/** Two visual runs on root under the current env: first creates, second diffs. */
async function twoVisualRuns(root) {
  const VisualRegression = require('../../src/modules/visual-regression');
  const m = new VisualRegression();
  const storage = m._resolveStorage(new GateTestConfig(root), {});
  const checks = [];
  const result = { addCheck: (name, passed, details) => checks.push({ name, passed, ...details }) };
  for (const level of [255, 0]) {
    await m._checkRoute({
      browser: browserShowing(solidPng(level)), baseUrl: 'https://example.com', route: '/', viewport: { name: 'desktop', width: 4, height: 4 },
      platform: 'example', ...storage, threshold: 5, waitMs: 0, maskSelectors: [], moduleCfg: { autoMaskDynamicContent: false, collectFacts: false }, result,
    });
  }
  return checks;
}

module.exports = { solidPng, browserShowing, twoVisualRuns };
