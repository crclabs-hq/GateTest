/**
 * Every `--flag` the README names must exist in `gatetest --help`, the one
 * place the CLI states its flags (CLAUDE.md "One definition, imported"), and the
 * flags the README's reference table lists are checked the same way.
 *
 * Flags that belong to a subcommand or another binary are listed explicitly
 * below with the command that owns them, so a typo in a README flag cannot hide
 * behind a broad allow-list.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
// Not preceded by a word character or hyphen: a heading anchor (`#ci--github`) is not a flag.
const FLAG_RE = /(?<![A-Za-z0-9-])--[a-z][a-z0-9]*(?:-[a-z0-9]+)*/g;

// Owned by a subcommand's own --help, not the top-level one.
const SUBCOMMAND_FLAGS = new Set([
  '--key',      // gatetest verify-report <file> --key
  '--line',     // gatetest blame <file> --line
  '--reason',   // gatetest report-fp --reason (also --accept-risk)
  '--fast',     // gatetest sweep --fast (npm run sweep -- --fast)
  '--test',     // node --test, the runner the flaky-test section names
  '--rm',       // docker run
  '--env-file', // docker run
]);

function helpText() {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/gatetest.js'), '--help'],
    { encoding: 'utf8', timeout: 30000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
  assert.strictEqual(r.status, 0, '--help must exit 0');
  return r.stdout;
}

describe('README flags exist in gatetest --help', () => {
  const helpFlags = new Set(helpText().match(FLAG_RE));

  it('the help text states flags at all (positive control)', () => {
    assert.ok(helpFlags.has('--suite') && helpFlags.has('--parallel') && helpFlags.size > 40);
  });

  it('a flag that does not exist is detected (negative control)', () => {
    assert.ok(!helpFlags.has('--definitely-not-a-flag'));
  });

  it('every flag the README names is in --help or owned by a named subcommand', () => {
    const named = new Set(README.match(FLAG_RE));
    const unknown = [...named].filter((f) => !helpFlags.has(f) && !SUBCOMMAND_FLAGS.has(f));
    assert.deepStrictEqual(unknown, []);
  });

  it('the README flag reference lists the flags the audit found missing', () => {
    for (const f of ['--parallel', '--json', '--file', '--skip-module', '--timings', '--doctor-quick', '--health']) {
      assert.ok(README.includes(`\`${f}`), `${f} missing from the README flag reference`);
      assert.ok(helpFlags.has(f), `${f} not in --help`);
    }
  });
});
