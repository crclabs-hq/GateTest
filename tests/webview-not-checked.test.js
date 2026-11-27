'use strict';
// What the WebView rules did not judge is said, once per file, through the
// security module's info / notChecked channel: a spent work budget and a tag
// longer than the cap are never a silent pass (review of da1032c5).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');
const { judgeWebViewFile, MAX_TAG_CHARS } = require('../src/core/webview-rules');

function run(body, rel = 'app/Mail.tsx') {
  const root = makeTempDir('gt-webview-nc-');
  try {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
    const checks = [];
    new SecurityModule()._checkWebViewHtml(root, { addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } });
    return { findings: checks.filter((c) => !c.passed), notes: checks.filter((c) => /^security:webview-not-checked:/.test(c.name)) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const IMPORT = 'import { WebView } from "react-native-webview";\n';
const H = 'onShouldStartLoadWithRequest={(r) => { if (r.url.startsWith("http")) { Linking.openURL(r.url); return false; } return true; }}';
const UNSAFE = `<WebView source={{ html }} originWhitelist={["about:blank"]} ${H} />`;
const BOUND = `<WebView source={s} originWhitelist={["about:blank"]} ${H} />`;

/** A WebView whose text after `<WebView`, through the closing `>`, is exactly `n` characters. */
function tagOfBody(n) {
  const fixed = ` source={{ html }} originWhitelist={["about:blank"]} ${H} p="` + '"' + '>';
  return `${IMPORT}export const V = ({ html }) => <WebView${fixed.slice(0, -2)}${'x'.repeat(n - fixed.length)}">\n;`;
}

describe('a normal file produces no note', () => {
  it('findings, no not-checked check', () => {
    const r = run(`${IMPORT}export const V = ({ html }) => ${UNSAFE};\n`);
    assert.strictEqual(r.notes.length, 0);
    assert.ok(r.findings.length >= 2);
  });
});

describe('work budget exhausted: one note, no exception, earlier findings stand', () => {
  const exhaust = (filler) => `${IMPORT}export const A = ({ html }) => ${UNSAFE};\n${filler}\nexport const B = () => ${BOUND};\n`;
  for (const [label, filler] of [
    ['repeated unclosed `const a = {`', 'const a = {\n'.repeat(3000)],
    ['~200-deep `const aN = { k: () => {` nesting', Array.from({ length: 300 }, (_, i) => `const a${i} = { k: () => {`).join('\n')],
  ]) {
    it(label, () => {
      const body = exhaust(filler);
      const j = judgeWebViewFile(body);
      assert.ok(j.notChecked && j.notChecked.reason === 'budget', 'the budget ran out');
      const r = run(body);
      assert.strictEqual(r.notes.length, 1, 'exactly one note for the file');
      const n = r.notes[0];
      assert.strictEqual(n.passed, true, 'never an error');
      assert.strictEqual(n.severity, 'info');
      assert.strictEqual(n.notChecked, true);
      assert.match(n.message, /^WebView HTML rules: not checked past line \d+ of app\/Mail\.tsx \(work budget reached\)/);
      assert.ok(r.findings.some((f) => f.name.includes('webview-whitelist-bypasses-handler') && f.line < 5), 'the finding made before exhaustion stands');
    });
  }
});

describe('the grade reads the note (amber "Passed, N not checked", #9973)', () => {
  it('deriveModuleCoverage counts the module as not checked and completenessOf says partial', () => {
    const { deriveModuleCoverage, completenessOf } = require('../website/app/lib/health-score');
    const r = run(tagOfBody(20001));
    const cov = deriveModuleCoverage([{ module: 'security', status: 'passed', checks: r.notes }, { module: 'lint', status: 'passed', checks: [] }, { module: 'syntax', status: 'passed', checks: [] }]);
    assert.strictEqual(cov.notChecked.length, 1);
    assert.match(cov.notChecked[0].reason, /^WebView HTML rules: not checked/);
    assert.strictEqual(completenessOf(cov).state, 'partial');
  });
});

describe('the tag cap', () => {
  it('19,999 and 20,000 characters are judged; 20,001 is not judged and says so', () => {
    assert.strictEqual(MAX_TAG_CHARS, 20000);
    for (const n of [19999, 20000]) {
      const r = run(tagOfBody(n));
      assert.ok(r.findings.length >= 2, `${n}: judged`);
      assert.strictEqual(r.notes.length, 0, `${n}: no note`);
    }
    const r = run(tagOfBody(20001));
    assert.strictEqual(r.findings.length, 0, '20001: not judged');
    assert.strictEqual(r.notes.length, 1);
    assert.match(r.notes[0].message, /^WebView HTML rules: not checked at line \d+ of app\/Mail\.tsx \(1 WebView tag\(s\) longer than 20000 characters were skipped\)/);
    assert.strictEqual(r.notes[0].passed, true);
  });
  it('a normal tag followed by an over-long one: the normal one is still judged', () => {
    const r = run(`${tagOfBody(20001)}\nexport const W = ({ html }) => ${UNSAFE};\n`);
    assert.ok(r.findings.length >= 2);
    assert.strictEqual(r.notes.length, 1);
  });
});
