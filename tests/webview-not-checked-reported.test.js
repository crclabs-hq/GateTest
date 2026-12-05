'use strict';
// The WebView not-checked notes reach a reader through the REAL path: the CLI's
// console output and its --json `notChecked`, not a fake addCheck (review of
// 62393e43: the note was one more passed check that nothing printed).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
const IMPORT = 'import { WebView } from "react-native-webview";\n';
const H = 'onShouldStartLoadWithRequest={(r) => { if (r.url.startsWith("http")) { Linking.openURL(r.url); return false; } return true; }}';
const UNSAFE = `<WebView source={{ html }} originWhitelist={["about:blank"]} ${H} />`;
const BOUND = `<WebView source={s} originWhitelist={["about:blank"]} ${H} />`;

const NORMAL = `${IMPORT}export const A = ({ html }) => ${UNSAFE};\n`;
const BUDGET = `${NORMAL}${'const a = {\n'.repeat(3000)}export const B = () => ${BOUND};\n`;
function longTag(n) {
  const fixed = ` source={{ html }} originWhitelist={["about:blank"]} ${H} p="` + '">';
  return `${NORMAL}export const L = ({ html }) => <WebView${fixed.slice(0, -2)}${'x'.repeat(n - fixed.length)}">\n;`;
}

function cli(body, extra = []) {
  const root = makeTempDir('gt-webview-cli-');
  try {
    fs.mkdirSync(path.join(root, 'app'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'Mail.tsx'), body);
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fx"}');
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n');
    const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', NO_COLOR: '1' };
    const run = (flags) => spawnSync(process.execPath, [CLI, '--module', 'security', '--project', root, ...flags], { encoding: 'utf8', env, timeout: 120000 });
    const text = run([]).stdout;
    const json = JSON.parse(run(['--json']).stdout);
    return { text, json };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const counts = (text) => { const m = /\((\d+) checks[^)]*?(\d+) warnings\)/.exec(text); return { checks: Number(m[1]), warnings: Number(m[2]) }; };
const partial = (json) => json.notChecked.filter((n) => n.kind === 'partial');

describe('WebView not-checked notes are read through the CLI', () => {
  const normal = cli(NORMAL);
  it('a normal file: no note anywhere', () => {
    assert.ok(!/NOT CHECKED/.test(normal.text));
    assert.deepStrictEqual(partial(normal.json), []);
  });
  it('budget exhaustion: console line and JSON notChecked; the note is not a failure and adds one passed check', () => {
    const r = cli(BUDGET);
    assert.match(r.text, /⚠ NOT CHECKED — security: WebView HTML rules: not checked past line \d+ of app\/Mail\.tsx \(work budget reached\)/);
    const p = partial(r.json);
    assert.strictEqual(p.length, 1);
    assert.strictEqual(p[0].module, 'security');
    assert.match(p[0].reason, /work budget reached/);
    assert.strictEqual(r.json.gateStatus, 'PASSED');
    assert.strictEqual(counts(r.text).warnings, counts(normal.text).warnings, 'same findings');
    assert.strictEqual(counts(r.text).checks, counts(normal.text).checks + 1, 'one extra check, a passing one');
  });
  it('a 20,001-character tag: console line and JSON notChecked; 20,000 has none', () => {
    const r = cli(longTag(20001));
    assert.match(r.text, /⚠ NOT CHECKED — security: WebView HTML rules: not checked at line \d+ of app\/Mail\.tsx \(1 WebView tag\(s\) longer than 20000 characters were skipped\)/);
    assert.strictEqual(partial(r.json).length, 1);
    const ok = cli(longTag(20000));
    assert.ok(!/NOT CHECKED/.test(ok.text));
    assert.deepStrictEqual(partial(ok.json), []);
  });
});
