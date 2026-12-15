'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runWpPresubmit, PRESUBMIT_SCHEMA } = require('../src/core/wp-presubmit');

const BIN = path.resolve(__dirname, '..', 'bin', 'gatetest.js');
const CLEAN = `<?php
/**
 * Plugin Name: Sample Hardened Extension
 * Version: 1.2.0
 * Requires PHP: 8.1
 * License: GPL-2.0-or-later
 */
if ( ! defined( 'ABSPATH' ) ) { exit; }
function sample_ext_get_item() {
  check_ajax_referer( 'sample_ext_nonce', 'nonce' );
  if ( ! current_user_can( 'manage_options' ) ) { wp_die( esc_html( 'Forbidden' ) ); }
}
add_action( 'wp_ajax_sample_ext_get', 'sample_ext_get_item' );
`;
const VULN = `<?php
/**
 * Plugin Name: Vulnerable Sample Plugin
 * Version: 1.0.0
 * Requires PHP: 8.0
 * License: GPL-2.0-or-later
 */
if ( ! defined( 'ABSPATH' ) ) { exit; }
function vuln_sample_handler() {
  global $wpdb;
  $id = $_GET['id'];
  $wpdb->query( "DELETE FROM {$wpdb->posts} WHERE ID = $id" );
}
add_action( 'wp_ajax_nopriv_vuln_sample', 'vuln_sample_handler' );
`;
const LEDGER = { rules: ['wp-php:wpdb-sqli', 'wp-php:unauth-ajax-mutation'].map((ruleId) => ({ ruleId, module: 'wp-release-certifier', tp: 200, fp: 0, controlPairs: 1 })) };

// WordPress.org requires a readme.txt whose Stable tag equals the Version header.
function writeReadme(dir, php) {
  const version = /Version:\s*(\S+)/.exec(php)[1];
  fs.writeFileSync(path.join(dir, 'readme.txt'), `=== Sample ===\nStable tag: ${version}\nTested up to: 6.8\n`, 'utf8');
}

function plugin(prefix, php) {
  const dir = makeTempDir(prefix);
  fs.writeFileSync(path.join(dir, 'main.php'), php, 'utf8');
  writeReadme(dir, php);
  return dir;
}
const cli = (...args) => spawnSync(process.execPath, [BIN, 'wp-presubmit', ...args], { encoding: 'utf8', timeout: 60000 });

describe('wp-presubmit: four-state verdicts', () => {
  it('control pair: violating plugin BLOCKED, clean plugin PASSED', () => {
    const bad = runWpPresubmit(plugin('gt-wpp-bad-', VULN), { ledger: LEDGER });
    assert.equal(bad.verdict, 'BLOCKED');
    assert.equal(bad.schema, PRESUBMIT_SCHEMA);
    assert.ok(bad.blocking.some((f) => f.ruleId === 'wp-php:wpdb-sqli' && f.file === 'main.php' && f.line > 8));
    const ok = runWpPresubmit(plugin('gt-wpp-ok-', CLEAN), { ledger: LEDGER });
    assert.equal(ok.verdict, 'PASSED');
    assert.equal(ok.blocking.length, 0);
  });

  it('unproven rule stays ADVISORY, never blocks (Doctrine 16)', () => {
    const res = runWpPresubmit(plugin('gt-wpp-adv-', VULN));
    assert.equal(res.verdict, 'ADVISORY');
    assert.ok(res.advisory.some((f) => f.ruleId === 'wp-php:wpdb-sqli'));
  });

  it('NOT CHECKED with a reason: missing target, empty plugin, unsupported file', () => {
    assert.deepEqual([runWpPresubmit('/nonexistent/gt-wpp').verdict, runWpPresubmit('/nonexistent/gt-wpp').reason], ['NOT CHECKED', 'target-unreadable']);
    const empty = runWpPresubmit(makeTempDir('gt-wpp-empty-'));
    assert.equal(empty.verdict, 'NOT CHECKED');
    assert.ok(empty.reason);
    const txt = path.join(makeTempDir('gt-wpp-txt-'), 'a.txt');
    fs.writeFileSync(txt, 'x');
    assert.equal(runWpPresubmit(txt).reason, 'unsupported-file-type');
  });

  it('zip input is unpacked and judged; a corrupt zip is NOT CHECKED', (t) => {
    const unzip = spawnSync('zip', ['-v'], { encoding: 'utf8' });
    if (unzip.error) { t.skip('zip tool missing'); return; }
    const src = makeTempDir('gt-wpp-zsrc-');
    fs.mkdirSync(path.join(src, 'my-plugin'));
    fs.writeFileSync(path.join(src, 'my-plugin', 'main.php'), CLEAN);
    writeReadme(path.join(src, 'my-plugin'), CLEAN);
    const out = path.join(makeTempDir('gt-wpp-zout-'), 'my-plugin.zip');
    assert.equal(spawnSync('zip', ['-qr', out, 'my-plugin'], { cwd: src }).status, 0);
    assert.equal(runWpPresubmit(out).verdict, 'PASSED');
    const bad = path.join(makeTempDir('gt-wpp-zbad-'), 'bad.zip');
    fs.writeFileSync(bad, 'not a zip');
    const res = runWpPresubmit(bad);
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.reason, 'zip-unreadable');
  });
});

describe('wp-presubmit: gatetest CLI', () => {
  it('prints JSON and exits 0 for clean, 2 for NOT CHECKED, 1 for BLOCKED (N-1 regression)', () => {
    const ok = cli(plugin('gt-wpp-cli-ok-', CLEAN), '--json');
    assert.equal(ok.status, 0);
    assert.equal(JSON.parse(ok.stdout).verdict, 'PASSED');
    const nc = cli('/nonexistent/gt-wpp', '--json');
    assert.equal(nc.status, 2);
    assert.equal(JSON.parse(nc.stdout).verdict, 'NOT CHECKED');
    const prev = plugin('gt-wpp-prev-', CLEAN);
    const next = plugin('gt-wpp-next-', CLEAN.replace("  if ( ! current_user_can( 'manage_options' ) ) { wp_die( esc_html( 'Forbidden' ) ); }\n", ''));
    const reg = cli(next, '--prev', prev, '--json');
    assert.equal(reg.status, 1, reg.stdout + reg.stderr);
    assert.equal(JSON.parse(reg.stdout).verdict, 'BLOCKED');
  });

  it('usage errors exit 2', () => {
    assert.equal(cli().status, 2);
    assert.equal(cli('--bogus').status, 2);
  });
});
