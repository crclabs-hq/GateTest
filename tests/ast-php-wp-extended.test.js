'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { analyzePhpWordPress } = require('../src/core/ast-php');

describe('PHP/WordPress Extended AST/CFG Security Provers', () => {
  it('$wpdb->prepare format-string taint, apply_filters arg-1, filter_input, and php://input (control pairs)', () => {
    const vuln = `<?php
function query_vuln() {
  global $wpdb;
  $col = $_GET['col'];
  $wpdb->get_results($wpdb->prepare("SELECT * FROM wp_items ORDER BY " . $col . " LIMIT %d", 10));
  $raw = filter_input(INPUT_GET, 'tag', FILTER_UNSAFE_RAW);
  $filtered = apply_filters('my_tag_filter', $raw, 'safe');
  $wpdb->query("DELETE FROM wp_tags WHERE name = '$filtered'");
}
`;
    const r1 = analyzePhpWordPress(vuln, 'sqli-ext-vuln.php');
    const sqli = r1.findings.filter((f) => f.rule === 'wp-php:wpdb-sqli');
    assert.strictEqual(sqli.length, 2, `expected 2 wpdb-sqli hits, got ${JSON.stringify(r1.findings)}`);

    const safe = `<?php
function query_safe() {
  global $wpdb;
  $id = filter_input(INPUT_GET, 'id', FILTER_VALIDATE_INT);
  $wpdb->get_results($wpdb->prepare("SELECT * FROM wp_items WHERE id = %d", $id));
  $lbl = apply_filters('my_label_filter', 'literal_col', $_GET['ignored_ctx']);
  $wpdb->get_var("SELECT count(*) FROM wp_items WHERE kind = '$lbl'");
}
`;
    const r2 = analyzePhpWordPress(safe, 'sqli-ext-safe.php');
    assert.strictEqual(r2.ok, true, `unexpected findings: ${JSON.stringify(r2.findings)}`);
  });

  it('unauth-state-mutation: catches session hijack, option/role writes, LFI, and exec without auth guards (control pairs)', () => {
    const vuln = `<?php
function hijack_session($request) {
  $uid = $request->get_param('user_id');
  wp_set_current_user($uid);
}
function escalate_role() {
  $u = new WP_User($_POST['uid']);
  $u->set_role($_POST['role']);
}
function admin_delete_file() {
  if (is_admin()) {
    unlink('/tmp/cache/' . $_POST['file']);
  }
}
function run_template() {
  include $_GET['tpl'];
}
function run_shell() {
  exec('ls ' . $_GET['dir']);
}
`;
    const r1 = analyzePhpWordPress(vuln, 'unauth-vuln.php');
    const hits = r1.findings.filter((f) => f.rule === 'wp-php:unauth-state-mutation');
    assert.strictEqual(hits.length, 5, `expected 5 unauth-state-mutation hits, got ${JSON.stringify(r1.findings)}`);

    const safe = `<?php
function hijack_safe($request) {
  $uid = wp_validate_auth_cookie($request->get_param('cookie'), 'logged_in');
  if ($uid) { wp_set_current_user($uid); }
}
function escalate_safe() {
  if (!current_user_can('promote_users') || !wp_verify_nonce($_POST['_wpnonce'], 'promote')) return;
  $u = new WP_User(absint($_POST['uid']));
  $u->set_role(sanitize_key($_POST['role']));
}
function admin_delete_safe() {
  if (!current_user_can('manage_options')) return;
  unlink('/tmp/cache/' . basename($_POST['file']));
}
function run_template_safe() {
  include __DIR__ . '/views/' . basename($_GET['tpl']);
}
function run_shell_safe() {
  if (!current_user_can('manage_options')) return;
  exec('ls ' . escapeshellarg($_GET['dir']));
}
`;
    const r2 = analyzePhpWordPress(safe, 'unauth-safe.php');
    assert.strictEqual(r2.ok, true, `unexpected findings: ${JSON.stringify(r2.findings)}`);
  });

  it('xss-echo: catches HTML attr/textarea sinks (with embedded PHP tags), stored options, and stripslashes (control pairs)', () => {
    const vuln = `<?php
$val = $row->title;
?>
<input type="text" name="title" value="<?php echo $val; ?>" />
<textarea id="notes" placeholder="<?php _e('Notes', 'acme'); ?>"><?php echo $notes; ?></textarea>
<p><?php echo add_query_arg('tab', 'general'); ?></p>
<p><?php echo htmlentities(get_option('custom_banner')); ?></p>
<p><?php echo stripslashes($raw_msg); ?></p>
`;
    const r1 = analyzePhpWordPress(vuln, 'xss-vuln.php');
    const xss = r1.findings.filter((f) => f.rule === 'wp-php:xss-echo');
    assert.strictEqual(xss.length, 5, `expected 5 xss-echo hits, got ${JSON.stringify(r1.findings)}`);

    const safe = `<?php
$val = $row->title;
?>
<input type="text" name="title" value="<?php echo esc_attr($val); ?>" />
<textarea id="notes" placeholder="<?php esc_attr_e('Notes', 'acme'); ?>"><?php echo esc_textarea($notes); ?></textarea>
<p><?php echo esc_url(add_query_arg('tab', 'general')); ?></p>
<p><?php echo htmlentities(get_option('custom_banner'), ENT_QUOTES, 'UTF-8'); ?></p>
<p><?php echo (Option::get('enabled') === '1' ? 'checked' : ''); ?></p>
`;
    const r2 = analyzePhpWordPress(safe, 'xss-safe.php');
    assert.strictEqual(r2.ok, true, `unexpected findings: ${JSON.stringify(r2.findings)}`);
  });

  it('loose-in-array-guard: catches non-strict 2-arg in_array() before $wpdb and allows strict 3-arg true', () => {
    const vuln = `<?php
function sort_rows($col) {
  global $wpdb;
  $allowed = ['id', 'created_at'];
  if (!in_array($col, $allowed)) {
    return [];
  }
  return $wpdb->get_results("SELECT * FROM wp_items ORDER BY $col");
}
`;
    const r1 = analyzePhpWordPress(vuln, 'in-array-vuln.php');
    assert.ok(r1.findings.some((f) => f.rule === 'wp-php:loose-in-array-guard'), `expected loose-in-array-guard, got ${JSON.stringify(r1.findings)}`);

    const safe = `<?php
function sort_rows_safe($col) {
  global $wpdb;
  $allowed = ['id', 'created_at'];
  if (!in_array($col, $allowed, true)) {
    return [];
  }
  return $wpdb->get_results("SELECT * FROM wp_items ORDER BY $col");
}
`;
    const r2 = analyzePhpWordPress(safe, 'in-array-safe.php');
    assert.strictEqual(r2.ok, true, `unexpected findings: ${JSON.stringify(r2.findings)}`);
  });

  it('nested register_rest_route & class-array wp_ajax_nopriv_* callbacks (control pairs)', () => {
    const vuln = `<?php
class ApiController {
  public function register_routes() {
    register_rest_route('acme/v1', '/records', array(
      array(
        'methods' => WP_REST_Server::READABLE,
        'callback' => array($this, 'list_items'),
        'permission_callback' => array($this, 'read_perm'),
      ),
      array(
        'methods' => WP_REST_Server::CREATABLE,
        'callback' => array($this, 'create_item'),
        'permission_callback' => static function () { return true; },
      ),
      'schema' => array($this, 'get_schema'),
    ));
    add_action('wp_ajax_nopriv_wipe_cache', array($this, 'wipe_cache'));
  }
  public function read_perm() {
    return current_user_can('read');
  }
  public function wipe_cache() {
    delete_option('acme_cache');
  }
}
`;
    const r1 = analyzePhpWordPress(vuln, 'rest-ajax-vuln.php');
    assert.ok(r1.findings.some((f) => f.rule === 'wp-php:rest-open-permission-callback'), `expected rest-open-permission-callback, got ${JSON.stringify(r1.findings)}`);
    assert.ok(r1.findings.some((f) => f.rule === 'wp-php:unauth-ajax-mutation'), `expected unauth-ajax-mutation, got ${JSON.stringify(r1.findings)}`);

    const safe = `<?php
class SafeApiController {
  public function register_routes() {
    register_rest_route('acme/v1', '/records', array(
      array(
        'methods' => WP_REST_Server::CREATABLE,
        'callback' => array($this, 'create_item'),
        'permission_callback' => static function () { return current_user_can('edit_posts'); },
      ),
      'schema' => array($this, 'get_schema'),
    ));
    add_action('wp_ajax_nopriv_wipe_cache', array($this, 'wipe_cache'));
  }
  public function wipe_cache() {
    check_ajax_referer('acme_nonce', 'nonce');
    delete_option('acme_cache');
  }
}
`;
    const r2 = analyzePhpWordPress(safe, 'rest-ajax-safe.php');
    assert.strictEqual(r2.ok, true, `unexpected findings: ${JSON.stringify(r2.findings)}`);
  });
});
