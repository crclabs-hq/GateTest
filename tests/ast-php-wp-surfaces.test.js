'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { analyzePhpWpSurfaces } = require('../src/core/ast-php-wp-surfaces');
const { analyzePhpWordPress } = require('../src/core/ast-php');

describe('WordPress PHP Surface AST Provers (Wave 37C)', () => {
  it('Prover 1 (positive): flags mutating register_rest_route with __return_true, closure, arrow fn, and var-bound config', () => {
    const vuln = `<?php
register_rest_route('acme/v1', '/options', array(
  'methods' => 'POST',
  'callback' => 'acme_save_options',
  'permission_callback' => '__return_true',
));
register_rest_route('acme/v1', '/records/(?P<id>\\d+)', [
  'methods' => WP_REST_Server::DELETABLE,
  'callback' => 'acme_delete_record',
  'permission_callback' => fn() => true,
]);
$route_cfg = [
  'methods' => WP_REST_Server::EDITABLE,
  'callback' => 'acme_patch_record',
  'permission_callback' => function () { return true; },
];
register_rest_route('acme/v1', '/records', $route_cfg);
`;
    const hits = analyzePhpWpSurfaces(vuln).filter((f) => f.ruleId === 'wp-php:rest-open-mutating-route');
    assert.equal(hits.length, 3, `expected 3 REST hits, got ${JSON.stringify(hits)}`);
    assert.deepEqual(hits.map((h) => h.line), [2, 7, 17]);
    assert.ok(hits.every((h) => h.cwe === 'CWE-862' && h.severity === 'error'));

    const wired = analyzePhpWordPress(vuln, 'rest-surfaces-vuln.php');
    assert.equal(wired.ok, false);
    assert.ok(
      wired.findings.some((f) => f.ruleId === 'wp-php:rest-open-mutating-route' && f.line === 17),
      `expected wired var-bound REST hit on line 17, got ${JSON.stringify(wired.findings)}`,
    );
  });

  it('Prover 1 (quiet control): stays 100% quiet on public GET/READABLE routes and capability-checked mutating routes', () => {
    const safe = `<?php
function acme_can_edit() {
  return current_user_can('edit_posts');
}
register_rest_route('acme/v1', '/catalog', [
  'methods' => 'GET',
  'callback' => 'acme_list_catalog',
  'permission_callback' => '__return_true',
]);
register_rest_route('acme/v1', '/feed', array(
  'methods' => WP_REST_Server::READABLE,
  'callback' => 'acme_public_feed',
  'permission_callback' => fn() => true,
));
register_rest_route('acme/v1', '/options', [
  'methods' => WP_REST_Server::EDITABLE,
  'callback' => 'acme_save_options',
  'permission_callback' => 'acme_can_edit',
]);
register_rest_route('acme/v1', '/records', [
  'methods' => 'DELETE',
  'callback' => 'acme_delete_record',
  'permission_callback' => function () { return current_user_can('manage_options'); },
]);
`;
    assert.deepEqual(analyzePhpWpSurfaces(safe), []);
    const wired = analyzePhpWordPress(safe, 'rest-surfaces-safe.php');
    assert.equal(wired.ok, true, `unexpected findings: ${JSON.stringify(wired.findings)}`);
  });

  it('Prover 2 (positive): flags unauthenticated wp_ajax_nopriv_* mutating privileged WP state directly or via 1-hop helper', () => {
    const vuln = `<?php
add_action('wp_ajax_nopriv_acme_switch_skin', 'acme_switch_skin');
function acme_switch_skin() {
  switch_theme($_POST['theme']);
}

add_action('wp_ajax_nopriv_acme_enable_ext', 'AcmeAjax::enable_ext');
class AcmeAjax {
  public static function enable_ext() {
    activate_plugin($_POST['plugin']);
  }
}

add_action('wp_ajax_nopriv_acme_update_cfg', 'acme_update_cfg');
function acme_update_cfg() {
  acme_commit_option($_POST['val']);
}
function acme_commit_option($v) {
  update_option('acme_mode', $v);
}
`;
    const hits = analyzePhpWpSurfaces(vuln).filter((f) => f.ruleId === 'wp-php:nopriv-ajax-state-mutation');
    assert.equal(hits.length, 3, `expected 3 nopriv AJAX hits, got ${JSON.stringify(hits)}`);
    assert.deepEqual(hits.map((h) => h.line), [2, 7, 14]);
    assert.ok(hits.every((h) => h.cwe === 'CWE-862' && h.severity === 'error'));

    const wired = analyzePhpWordPress(vuln, 'ajax-surfaces-vuln.php');
    assert.equal(wired.ok, false);
    const wiredNopriv = wired.findings.filter((f) => f.ruleId === 'wp-php:nopriv-ajax-state-mutation');
    assert.deepEqual(wiredNopriv.map((h) => h.line), [2, 7, 14]);
  });

  it('Prover 2 (quiet control): stays 100% quiet on read-only nopriv search, nonce+cap guarded handlers, and admin-only wp_ajax_*', () => {
    const safe = `<?php
add_action('wp_ajax_nopriv_acme_autocomplete', 'acme_autocomplete');
function acme_autocomplete() {
  $posts = get_posts(['s' => sanitize_text_field($_GET['q']), 'numberposts' => 5]);
  wp_send_json_success($posts);
}

add_action('wp_ajax_nopriv_acme_save_pref', 'acme_save_pref');
function acme_save_pref() {
  check_ajax_referer('acme_pref_nonce', 'nonce');
  if (!current_user_can('manage_options')) { wp_send_json_error('forbidden', 403); }
  update_option('acme_pref', sanitize_text_field($_POST['pref']));
}

add_action('wp_ajax_acme_admin_switch_theme', 'acme_admin_switch_theme');
function acme_admin_switch_theme() {
  if (!current_user_can('switch_themes')) { wp_die('denied'); }
  switch_theme(sanitize_key($_POST['theme']));
}
`;
    assert.deepEqual(analyzePhpWpSurfaces(safe), []);
    const wired = analyzePhpWordPress(safe, 'ajax-surfaces-safe.php');
    assert.equal(wired.ok, true, `unexpected findings: ${JSON.stringify(wired.findings)}`);
  });

  it('Prover 3 (positive): flags move_uploaded_file and file_put_contents using unsanitized $_FILES/$_POST without ext allowlist', () => {
    const vuln = `<?php
function acme_upload_avatar() {
  $dest = WP_CONTENT_DIR . '/uploads/' . $_FILES['avatar']['name'];
  move_uploaded_file($_FILES['avatar']['tmp_name'], $dest);
}

function acme_import_template() {
  if (!current_user_can('upload_files')) { return; }
  $target = WP_CONTENT_DIR . '/templates/' . sanitize_file_name($_POST['filename']);
  file_put_contents($target, $_POST['body']);
}
`;
    const hits = analyzePhpWpSurfaces(vuln).filter((f) => f.ruleId === 'wp-php:arbitrary-file-write');
    assert.equal(hits.length, 2, `expected 2 arbitrary-file-write hits, got ${JSON.stringify(hits)}`);
    assert.deepEqual(hits.map((h) => h.line), [4, 10]);
    assert.ok(hits.every((h) => h.cwe === 'CWE-434' && h.severity === 'error'));

    const wired = analyzePhpWordPress(vuln, 'upload-surfaces-vuln.php');
    assert.equal(wired.ok, false);
    const wiredUpload = wired.findings.filter((f) => f.ruleId === 'wp-php:arbitrary-file-write');
    assert.deepEqual(wiredUpload.map((h) => h.line), [4, 10]);
  });

  it('Prover 3 (quiet control): stays 100% quiet on wp_handle_upload, wp_check_filetype_and_ext, strict in_array allowlist, and pinned ext', () => {
    const safe = `<?php
function acme_safe_wp_upload() {
  if (!current_user_can('upload_files')) { return; }
  return wp_handle_upload($_FILES['avatar'], ['test_form' => false]);
}

function acme_safe_checked_upload() {
  if (!current_user_can('upload_files')) { return; }
  $checked = wp_check_filetype_and_ext($_FILES['doc']['tmp_name'], $_FILES['doc']['name']);
  if (empty($checked['ext'])) { return; }
  move_uploaded_file($_FILES['doc']['tmp_name'], WP_CONTENT_DIR . '/uploads/' . basename($_FILES['doc']['name']));
}

function acme_safe_allowlist_upload() {
  if (!current_user_can('upload_files')) { return; }
  $ext = strtolower(pathinfo($_FILES['img']['name'], PATHINFO_EXTENSION));
  if (!in_array($ext, ['jpg', 'png'], true)) { return; }
  move_uploaded_file($_FILES['img']['tmp_name'], WP_CONTENT_DIR . '/uploads/' . basename($_FILES['img']['name']));
}

function acme_safe_pinned_json() {
  if (!current_user_can('manage_options')) { return; }
  $slug = sanitize_file_name($_POST['slug']);
  file_put_contents(WP_CONTENT_DIR . '/cache/' . $slug . '.json', wp_json_encode(['ok' => true]));
}
`;
    assert.deepEqual(analyzePhpWpSurfaces(safe), []);
    const wired = analyzePhpWordPress(safe, 'upload-surfaces-safe.php');
    assert.equal(wired.ok, true, `unexpected findings: ${JSON.stringify(wired.findings)}`);
  });
});
