#!/usr/bin/env node
'use strict';
/**
 * Captures the terminal sample shown on /developers from a REAL run.
 *
 * Builds a tiny git fixture (a float-typed money value and a hardcoded live-key
 * shaped string), runs `node bin/gatetest.js --suite quick` on it and writes the
 * verbatim output, with the command, version, commit and date, to
 * website/app/data/developers-sample-run.json. The page renders that file and
 * nothing else, so the sample cannot be invented. Re-run to refresh.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'website', 'app', 'data', 'developers-sample-run.json');
// Assembled so this script itself never holds a complete credential-shaped literal.
const FAKE_KEY = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_'); // secrets-ok — synthetic demo key for /developers terminal capture

function git(cwd, args) {
  return spawnSync('git', ['-c', 'user.email=sample@example.invalid', '-c', 'user.name=sample', ...args], { cwd, encoding: 'utf8' });
}

function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dev-sample-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(dir, 'src', 'billing.js'), [
    'const total = parseFloat(req.body.amount) * 100;',
    `const apiKey = "${FAKE_KEY}";`,
    'items.forEach(async (i) => { await save(i); });',
    'module.exports = { total, apiKey };',
    '',
  ].join('\n'));
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'init']);

  const run = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--suite', 'quick', '--project', dir], {
    encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1', NO_COLOR: '1' }, timeout: 100000,
  });
  const text = String(run.stdout || '').replace(/\u001b\[[0-9;]*m/g, '').split(dir).join('.');
  if (!/GATE: (PASSED|BLOCKED)/.test(text)) throw new Error('capture: the run printed no gate line, refusing to write a sample');
  const head = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const out = {
    note: 'Captured by scripts/capture-developers-sample.js from a real run. Do not hand-edit.',
    command: 'gatetest --suite quick',
    ranAs: 'node bin/gatetest.js --suite quick --project <fixture>',
    version: require('../package.json').version,
    commit: head,
    capturedAt: new Date().toISOString().slice(0, 10),
    fixture: 'a two-file git repository: a money value from parseFloat, a hardcoded live-key-shaped string, an async forEach',
    lines: text.replace(/\s+$/, '').split('\n'),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`wrote ${path.relative(ROOT, OUT)} (${out.lines.length} lines)`);
}

main();
