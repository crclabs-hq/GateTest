'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runWpPresubmit } = require('../src/core/wp-presubmit');
const { presubmitFindings } = require('../src/core/wp-presubmit-rules');

const FIX = path.join(__dirname, 'fixtures');
const BAD_SRC = path.join(FIX, 'wp-presubmit-rejections', 'rejectme');
const CLEAN = path.join(FIX, 'wp-presubmit-clean', 'cleanplug');
const BIN = path.resolve(__dirname, '..', 'bin', 'gatetest.js');

// The deliberately bad PHP is stored as *.php.fixture so our own self-scan does not read it as
// project code; each run materialises it as a real plugin in a private temp dir.
function materialise(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const to = path.join(dest, e.name.replace(/\.fixture$/, ''));
    if (e.isDirectory()) materialise(path.join(src, e.name), to);
    else fs.copyFileSync(path.join(src, e.name), to);
  }
  return dest;
}
const BAD = materialise(BAD_SRC, path.join(makeTempDir('gt-wpr-bad-'), 'rejectme'));

// Each documented rejection reason: [rule id, file, line, guideline fragment, found by].
const REASONS = [
  ['wp-cert:license-gpl-compatibility', 'rejectme.php', 1, 'Guideline 1', 'existing certifier'],
  ['wp-cert:missing-abspath-guard', 'rejectme.php', 1, 'direct file access', 'existing certifier'],
  ['wp-php:xss-echo', 'rejectme.php', 29, 'escaped', 'existing AST engine'],
  ['wp-php:wpdb-sqli', 'includes/ajax.php', 4, '', 'existing AST engine'],
  ['wp-php:unauth-ajax-mutation', 'includes/ajax.php', 6, '', 'existing AST engine (nonce/capability)'],
  ['wp-presubmit:wp-load-include', 'rejectme.php', 11, 'not a published guideline', 'new'],
  ['wp-presubmit:generic-name', 'rejectme.php', 13, 'generic function', 'new'],
  ['wp-presubmit:unsanitized-input', 'rejectme.php', 14, 'sanitized', 'new'],
  ['wp-presubmit:remote-asset', 'rejectme.php', 18, 'calling files remotely', 'new'],
  ['wp-presubmit:text-domain-mismatch', 'rejectme.php', 20, 'text domain', 'new'],
  ['wp-presubmit:obfuscated-exec', 'rejectme.php', 24, 'Guideline 4', 'new'],
  ['wp-presubmit:obfuscated-exec', 'rejectme.php', 25, 'Guideline 4', 'new'],
  ['wp-presubmit:stable-tag-mismatch', 'readme.txt', 1, 'stable tag', 'new'],
  ['wp-presubmit:tested-up-to-missing', 'readme.txt', 1, 'not a published guideline', 'new'],
  ['wp-presubmit:bundled-core-library', 'assets/js/jquery.min.js', 1, 'Guideline 13', 'new'],
];

function run(php, readme, name = 'ctlplug') {
  const dir = makeTempDir('gt-wpr-');
  const slug = path.join(dir, name);
  fs.mkdirSync(slug);
  const head = '<?php\n/**\n * Plugin Name: Ctl\n * Version: 1.0.0\n * Requires PHP: 8.0\n * License: GPL-2.0-or-later\n * Text Domain: ctlplug\n */\nif ( ! defined( \'ABSPATH\' ) ) { exit; }\n';
  fs.writeFileSync(path.join(slug, 'ctlplug.php'), head + php);
  fs.writeFileSync(path.join(slug, 'readme.txt'), readme || '=== Ctl ===\nStable tag: 1.0.0\nTested up to: 6.8\n');
  return runWpPresubmit(slug).advisory.filter((f) => f.ruleId.startsWith('wp-presubmit:')).map((f) => f.ruleId);
}

describe('wp-presubmit: documented review-team rejections', () => {
  const res = runWpPresubmit(BAD);
  const all = [...res.blocking, ...res.advisory];

  it('reports every known rejection reason with file:line, guideline and fix', () => {
    for (const [rule, file, line, guide] of REASONS) {
      const hit = all.find((f) => f.ruleId === rule && f.file === file && f.line === line);
      assert.ok(hit, `missing ${rule} at ${file}:${line}`);
      assert.ok(hit.remediation && hit.message, `${rule} lacks a fix`);
      if (guide) assert.ok(hit.guideline && hit.guideline.toLowerCase().includes(guide.toLowerCase()), `${rule} guideline: ${hit.guideline}`);
    }
  });

  it('standing: new checks are ADVISORY, never BLOCKED (Doctrine 16)', () => {
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(res.blocking.length, 0);
    assert.ok(res.advisory.every((f) => f.ruleId !== undefined));
  });

  it('control: the same things done correctly report nothing', () => {
    const ok = runWpPresubmit(CLEAN);
    assert.equal(ok.verdict, 'PASSED');
    assert.deepEqual([...ok.blocking, ...ok.advisory], []);
  });

  it('control pairs: each new rule stays quiet on its correct idiom', () => {
    assert.deepEqual(run("function ctlplug_a() { $d = base64_decode( $x ); return new Foo(); }\nclass Foo { public function save() {} }\nrequire plugin_dir_path( __FILE__ ) . 'inc.php';\nupdate_option( 'ctlplug_x', absint( $_POST['n'] ) );\nwp_enqueue_script( 'a', plugins_url( 'a.js', __FILE__ ) );\necho esc_html__( 'x', 'ctlplug' );"), []);
    assert.deepEqual(run('', '=== Ctl ===\nStable tag: trunk\nTested up to: 6.8\n'), []);
  });

  it('positive controls: each new rule fires on its own line in isolation', () => {
    assert.ok(run("wp_enqueue_script( 'a', '/x/jquery.min.js' );").includes('wp-presubmit:bundled-core-library'));
    assert.ok(run("function init() {}").includes('wp-presubmit:generic-name'));
    assert.ok(run("update_option( 'ctlplug_x', $_GET['n'] );").includes('wp-presubmit:unsanitized-input'));
    assert.ok(run("update_option( 'ctlplug_x', wp_unslash( $_POST['n'] ) );").includes('wp-presubmit:unsanitized-input'));
    assert.ok(run("include 'wp-config.php';").includes('wp-presubmit:wp-load-include'));
    assert.ok(run("eval( $_POST['x'] );").includes('wp-presubmit:obfuscated-exec'));
    assert.deepEqual(run('$r = eval( $code );'), []);
    assert.ok(run('', '=== Ctl ===\nStable tag: 1.0.0\n').includes('wp-presubmit:tested-up-to-missing'));
  });

  it('false-positive controls: correct idioms from real plugins stay quiet', () => {
    const q = (php, readme, name) => run(php, readme, name);
    assert.deepEqual(q("$n = get_option( 'blogname' ); $h = get_option( 'siteurl' ); update_option( 'ctlplug_ok', 1 );"), []);
    assert.deepEqual(q("namespace Ctl\\Plug;\nfunction init() {}"), []);
    assert.deepEqual(q("function ctlplugInit() {}"), []);
    assert.deepEqual(q("if ( ! function_exists( 'str_contains' ) ) { function str_contains( $a, $b ) {} }"), []);
    assert.deepEqual(q("function ctlplug_outer() { $f = function ( $x ) { return $x; }; function inner() {} }"), []);
    assert.deepEqual(q("wp_enqueue_style( 'f', 'https://fonts.googleapis.com/css2?family=Roboto' );\nwp_enqueue_style( 'g', 'https://fonts.gstatic.com/s/x/y.css' );\nwp_enqueue_style( 's', get_stylesheet_uri() );\nwp_enqueue_script( 'a', plugins_url( 'a.js', __FILE__ ) . '?v=1' );\nwp_register_script( 't', 'https://challenges.example-service.com/api.js' );"), []);
    assert.deepEqual(q("update_option( 'ctlplug_a', isset( $_POST['a'] ) && (int) $_POST['a'] == 1 ? '1' : '0' );\nupdate_option( 'ctlplug_b', wc_sanitize_permalink( wc_clean( wp_unslash( $_POST['b'] ) ) ) );\necho __( 'x', 'default' );"), []);
  });

  it('positive controls for the same rules: a remote concatenated URL and a namespaced-less generic function still fire', () => {
    assert.ok(run("wp_enqueue_script( 'a', 'https://cdn.jsdelivr.net/npm/a.js' . '?v=1' );").includes('wp-presubmit:remote-asset'));
    assert.ok(run("update_option( 'settings', 1 );").includes('wp-presubmit:generic-name'));
    assert.ok(run("function ctlplug_outer() {}\nfunction init() {}").includes('wp-presubmit:generic-name'));
  });

  it('slug uncertainty: a versioned directory or zip name never yields a text-domain mismatch', () => {
    assert.ok(run('', undefined, 'ctlplug-1.2.3').every((r) => r !== 'wp-presubmit:text-domain-mismatch'));
    assert.ok(run('', undefined, 'wrongslug').includes('wp-presubmit:text-domain-mismatch'));
  });

  it('missing readme is reported; empty input is NOT CHECKED with a reason', () => {
    const r = presubmitFindings({ root: CLEAN, slug: 'cleanplug', phpFiles: [], manifestFiles: [], version: '1.0.0', mainFile: null });
    assert.ok(r.some((f) => f.ruleId === 'wp-presubmit:readme-missing'));
    const nc = runWpPresubmit(makeTempDir('gt-wpr-empty-'));
    assert.equal(nc.verdict, 'NOT CHECKED');
    assert.ok(nc.reason);
  });

  it('CLI prints the guideline and the fix for each finding', () => {
    const out = spawnSync(process.execPath, [BIN, 'wp-presubmit', BAD], { encoding: 'utf8', timeout: 60000 });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /wp-presubmit:remote-asset rejectme\.php:18/);
    assert.match(out.stdout, /Guideline: Common Issues: calling files remotely/);
    assert.match(out.stdout, /Fix: Bundle the file/);
  });
});
