'use strict';
/**
 * Adoption audit defect 8: --help examples use example.com (never a third
 * party's site) and the MODULES section points at --list instead of a typed,
 * partial hand list (counts are generated, never typed).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { env: { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1' }, encoding: 'utf8' }).stdout;

test('--help examples use example.com only', () => {
  const help = run('--help');
  const examples = help.slice(help.indexOf('\n  EXAMPLES\n'), help.indexOf('\n  MODULES\n'));
  assert.ok(examples.length > 200, 'anti-vacuity: examples rendered');
  const hosts = [...examples.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1]);
  assert.ok(hosts.length >= 5);
  for (const h of hosts) assert.match(h, /(^|\.)example\.com$/, `third-party host in help examples: ${h}`);
});

test('--help MODULES section points at --list; every module the list shows is not hand-typed', () => {
  const help = run('--help');
  const modules = help.slice(help.indexOf('\n  MODULES\n'));
  assert.match(modules, /gatetest --list/);
  assert.doesNotMatch(modules, /liveCrawler|integrationTests/, 'no hand-typed partial module list');
});
