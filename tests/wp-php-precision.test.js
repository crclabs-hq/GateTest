'use strict';

/**
 * WordPress PHP rule precision (2026-11-29 baseline: 0 true positives across
 * woocommerce-gateway-stripe, wp-super-cache, wordpress-seo and contact-form-7).
 * Every exemption is a control pair: the real defect shape fires, and the idiom
 * beside it that carries its own evidence (a verifier, an escaper, a literal, an
 * allowlist, a prepared query, a file that cannot run anything) stays quiet.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { analyzePhpWordPress } = require('../src/core/ast-php');
const { collectNonceFlagVarsFromSources } = require('../src/core/ast-php-wp-authz');
const { certifyWordPressPlugin } = require('../src/core/wp-release-certifier');
const { isSideEffectFreeAtLoad, createShipScope } = require('../src/core/wp-ship-scope');
const { makeTempDir } = require('./helpers/tmp-dir');

const hits = (src, rule, file = 'plugin.php', ctx) => analyzePhpWordPress(src, file, ctx).findings.filter((f) => f.rule === rule);
const UNAUTH = 'wp-php:unauth-state-mutation';
const XSS = 'wp-php:xss-echo';
const SQLI = 'wp-php:wpdb-sqli';

describe('wp-php:unauth-state-mutation: authorization evidence', () => {
  const VERIFY = "$valid_nonce = isset( $_REQUEST['_wpnonce'] ) ? wp_verify_nonce( $_REQUEST['_wpnonce'], 'wp-cache' ) : false;";
  // The setter lives in another file of the plugin (wp-super-cache: admin-ui.php); the user re-declares it with `global`.
  const flagged = (src) => hits(src, UNAUTH, 'plugin.php', { nonceFlagVars: collectNonceFlagVarsFromSources([`<?php function setter() { ${VERIFY} }`]) });

  it('FIRES: unlink and update_option on request input with no verifier anywhere', () => {
    const src = `<?php
function save() {
  update_option( 'direct_pages', $_POST['pages'] );
  unlink( ABSPATH . $_POST['page'] . '/index.html' );
}`;
    assert.equal(hits(src, UNAUTH).length, 2);
  });

  it('QUIET: a global flag that the plugin assigns from wp_verify_nonce guards the block under it', () => {
    const src = `<?php
function save() {
  global $valid_nonce;
  if ( $valid_nonce && isset( $_POST['pages'] ) ) {
    update_option( 'direct_pages', $_POST['pages'] );
    unlink( ABSPATH . $_POST['page'] . '/index.html' );
  }
}`;
    assert.deepEqual(flagged(src), []);
  });

  it('FIRES: the same mutation after the guarded block, outside it', () => {
    const src = `<?php
function save() {
  global $valid_nonce;
  if ( $valid_nonce ) { $x = 1; }
  update_option( 'direct_pages', $_POST['pages'] );
}`;
    assert.equal(flagged(src).length, 1);
  });

  it('FIRES: an || condition does not prove the flag (the other branch runs the block)', () => {
    const src = `<?php
function save() {
  global $valid_nonce;
  if ( $valid_nonce || isset( $_POST['go'] ) ) { update_option( 'x', $_POST['v'] ); }
}`;
    assert.equal(flagged(src).length, 1);
  });

  it('QUIET: if ( ! $flag ) { return; } covers everything after it', () => {
    const src = `<?php
function save() {
  global $valid_nonce;
  if ( ! $valid_nonce ) { return; }
  update_option( 'x', $_POST['v'] );
}`;
    assert.deepEqual(flagged(src), []);
  });

  it('FIRES: if ( ! $flag ) { log } with no exit does not cover the mutation', () => {
    const src = `<?php
function save() {
  global $valid_nonce;
  if ( ! $valid_nonce ) { error_log( 'bad' ); }
  update_option( 'x', $_POST['v'] );
}`;
    assert.equal(flagged(src).length, 1);
  });

  it('QUIET: a global set from wp_verify_nonce in ANOTHER file and re-declared with global (wp-super-cache)', () => {
    const setter = `<?php function wp_cache_manager() { ${VERIFY} }`;
    const user = `<?php
function wpsc_update_direct_pages() {
  global $valid_nonce;
  if ( $valid_nonce && array_key_exists( 'new_direct_page', $_POST ) ) {
    $page = $_POST['new_direct_page'];
    @unlink( ABSPATH . $page . '/index.html' );
  }
}`;
    const flags = collectNonceFlagVarsFromSources([setter, user]);
    assert.ok(flags.has('$valid_nonce'));
    assert.deepEqual(hits(user, UNAUTH, 'inc/settings-forms.php', { nonceFlagVars: flags }), []);
  });

  it('FIRES: the same global flag when no file in the plugin ever sets it from a verifier', () => {
    const user = `<?php
function wpsc_update_direct_pages() {
  global $valid_nonce;
  if ( $valid_nonce && array_key_exists( 'new_direct_page', $_POST ) ) {
    @unlink( ABSPATH . $_POST['new_direct_page'] . '/index.html' );
  }
}`;
    const flags = collectNonceFlagVarsFromSources([user]);
    assert.equal(hits(user, UNAUTH, 'inc/settings-forms.php', { nonceFlagVars: flags }).length, 1);
  });

  it('QUIET: a value assigned on an authorized path is not request-controlled further down', () => {
    const src = `<?php
function save() {
  ${VERIFY}
  if ( $valid_nonce && isset( $_POST['pages'] ) ) { $expired = array_diff( $old, $_POST['pages'] ); }
  foreach ( $expired as $file ) { unlink( ABSPATH . $file ); }
}`;
    assert.deepEqual(hits(src, UNAUTH), []);
  });

  const route = (perm) => `<?php
class Ctl {
  public function register() {
    register_rest_route( 'x/v1', '/settings', array( array(
      'methods' => 'POST',
      'callback' => array( $this, 'update_settings' ),
      ${perm}
    ) ) );
  }
  public function check_permission() { return current_user_can( 'manage_options' ); }
  public function update_settings( $request ) {
    update_option( 'x_setting', $request->get_param( 'value' ) );
  }
}`;

  it('QUIET: REST handler registered with a real permission_callback', () => {
    assert.deepEqual(hits(route("'permission_callback' => array( $this, 'check_permission' ),"), UNAUTH), []);
  });

  it('FIRES: REST handler registered with no permission_callback', () => {
    assert.equal(hits(route(''), UNAUTH).length, 1);
  });

  it('FIRES: REST handler registered with permission_callback => __return_true', () => {
    assert.equal(hits(route("'permission_callback' => '__return_true',"), UNAUTH).length, 1);
  });

  it('FIRES: a permission callback whose body is only return true', () => {
    const src = route("'permission_callback' => array( $this, 'check_permission' ),").replace("return current_user_can( 'manage_options' );", 'return true;');
    assert.equal(hits(src, UNAUTH).length, 1);
  });

  it('FIRES: a handler registered once with a real callback and once open is not treated as guarded', () => {
    const src = `<?php
class Ctl {
  public function register() {
    register_rest_route( 'x/v1', '/a', array( 'methods' => 'POST', 'callback' => array( $this, 'update_settings' ), 'permission_callback' => array( $this, 'check_permission' ) ) );
    register_rest_route( 'x/v1', '/b', array( 'methods' => 'POST', 'callback' => array( $this, 'update_settings' ), 'permission_callback' => '__return_true' ) );
  }
  public function check_permission() { return current_user_can( 'manage_options' ); }
  public function update_settings( $request ) { update_option( 'x_setting', $request->get_param( 'value' ) ); }
}`;
    assert.equal(hits(src, UNAUTH).length, 1);
  });

  it('QUIET: include of a request value inside a strict allowlist condition; FIRES when the check is loose or the list is request-built', () => {
    const guarded = `<?php
$tool_page = isset( $_GET['tool'] ) ? $_GET['tool'] : '';
$pages = array( 'import-export' );
if ( in_array( $tool_page, $pages, true ) ) { require_once PLUGIN_PATH . 'views/tool-' . $tool_page . '.php'; }`;
    assert.deepEqual(hits(guarded, UNAUTH), []);
    assert.equal(hits(guarded.replace('$pages, true )', '$pages )'), UNAUTH).length, 1, 'loose in_array');
    assert.equal(hits(guarded.replace('$pages, true )', "$_GET['allowed'], true )"), UNAUTH).length, 1, 'request-built list');
    assert.equal(hits(guarded.replace(/if \(.*?\) \{ (require_once.*?) \}/, '$1'), UNAUTH).length, 1, 'no check at all');
  });
});

describe('wp-php:xss-echo: escaped, literal and non-request values', () => {
  it('FIRES: echo of request data; QUIET: the same value through esc_html', () => {
    assert.equal(hits("<?php echo $_GET['q'];", XSS).length, 1);
    assert.deepEqual(hits("<?php echo esc_html( $_GET['q'] );", XSS), []);
  });

  it('QUIET: wp_nonce_url( add_query_arg(...) ) is an escaped URL; FIRES: add_query_arg alone', () => {
    const quiet = `<?php function f() { echo "<a href='" . wp_nonce_url( add_query_arg( array( 'page' => 'x' ) ), 'wp-cache' ) . "'>X</a>"; }`;
    const fires = `<?php function f() { echo "<a href='" . add_query_arg( array( 'page' => 'x' ) ) . "'>X</a>"; }`;
    assert.deepEqual(hits(quiet, XSS), []);
    assert.equal(hits(fires, XSS).length, 1);
  });

  it('QUIET: wp_create_nonce() in a script block', () => {
    assert.deepEqual(hits("<?php function f() { ?><script>var n = '<?php echo wp_create_nonce( 'x' ); ?>';</script><?php }", XSS), []);
  });

  const tpl = (assign) => `<?php
function section() {
  ${assign}
  ?>
  <fieldset id="<?php echo $id; ?>" class="options"></fieldset>
<?php
}`;

  it('QUIET: a variable bound to a string literal and echoed in a template', () => {
    assert.deepEqual(hits(tpl("$id = 'jetpack-section';"), XSS), []);
  });

  it('FIRES: the same template when the variable is request data, a function result, or a literal later reassigned', () => {
    assert.equal(hits(tpl("$id = $_GET['id'];"), XSS).length, 1);
    assert.equal(hits(tpl("$id = get_the_title();"), XSS).length, 1);
    assert.equal(hits(tpl("$id = 'jetpack-section'; $id = $_GET['id'];"), XSS).length, 1);
    assert.equal(hits(tpl("$id = 'jetpack-section'; $id .= $_GET['id'];"), XSS).length, 1);
    assert.equal(hits(tpl("$id = 'a' . $suffix;"), XSS).length, 1);
  });
});

describe('wp-php:wpdb-sqli: prepared queries and per-method taint', () => {
  it('FIRES: request data interpolated straight into the query; QUIET: bound through prepare placeholders', () => {
    assert.equal(hits(`<?php function f() { global $wpdb; $wpdb->get_results( "SELECT * FROM t WHERE a = '{$_GET['a']}'" ); }`, SQLI).length, 1);
    assert.deepEqual(hits(`<?php function f() { global $wpdb; $wpdb->get_results( $wpdb->prepare( 'SELECT * FROM t WHERE a = %s', $_GET['a'] ) ); }`, SQLI), []);
  });

  it('QUIET: a variable assigned from $wpdb->prepare() and then queried', () => {
    const src = `<?php function f() { global $wpdb; $sql = $wpdb->prepare( 'SELECT * FROM t WHERE a = %s', $_GET['a'] ); $wpdb->get_results( $sql ); }`;
    assert.deepEqual(hits(src, SQLI), []);
  });

  it('FIRES: request data concatenated into the prepare() format string', () => {
    const src = `<?php function f() { global $wpdb; $wpdb->get_results( $wpdb->prepare( "SELECT * FROM t ORDER BY " . $_GET['col'] . " LIMIT %d", 10 ) ); }`;
    assert.equal(hits(src, SQLI).length, 1);
  });

  const twoMethods = (builder) => `<?php
class Table {
  public function prepare_items() {
    $query = $this->parse_item_query();
    $this->get_items( $query );
  }
  protected function parse_item_query() {
    ${builder}
    return "SELECT ID FROM posts ORDER BY {$orderby} LIMIT %d";
  }
  protected function get_items( $query ) {
    global $wpdb;
    $this->items = $wpdb->get_results( $wpdb->prepare( $query, 10 ) );
  }
}`;

  it('QUIET: a query builder that esc_sql()s its request input, then prepare( $query ) in another method', () => {
    assert.deepEqual(hits(twoMethods("$orderby = esc_sql( sanitize_text_field( $_GET['orderby'] ) );"), SQLI), []);
  });

  it('FIRES: the same two methods when the builder interpolates raw request input', () => {
    assert.ok(hits(twoMethods("$orderby = $_GET['orderby'];"), SQLI).length >= 1);
  });

  it('QUIET: one method tainting $query does not taint a same-named parameter in another method', () => {
    const src = `<?php
class T {
  function a() { $query = $_GET['q']; return $query; }
  function b( $query ) { global $wpdb; return $wpdb->get_results( $wpdb->prepare( $query, 1 ) ); }
}`;
    assert.deepEqual(hits(src, SQLI), []);
  });
});

describe('PHPUnit and test-suite code is not analysed as shipped code', () => {
  const TEST_BODY = `<?php
class Notices_Test extends WP_UnitTestCase {
  public function test_role( $role ) { wp_set_current_user( $role ); update_option( 'k', $_POST['v'] ); }
}`;

  it('QUIET and reports why: a class extending a *TestCase, and any file under tests/', () => {
    const viaClass = analyzePhpWordPress(TEST_BODY, 'includes/notices.php');
    assert.deepEqual(viaClass.findings, []);
    assert.equal(viaClass.skipped, 'test-code');
    const viaPath = analyzePhpWordPress("<?php function t() { update_option( 'k', $_POST['v'] ); }", 'tests/phpunit/class-a-test.php');
    assert.deepEqual(viaPath.findings, []);
    assert.equal(viaPath.skipped, 'test-code');
  });

  it('FIRES: the same mutation in shipped code, and in a class that does not extend a TestCase', () => {
    assert.equal(hits("<?php function t() { update_option( 'k', $_POST['v'] ); }", UNAUTH, 'includes/a.php').length, 1);
    assert.equal(hits("<?php class Helper extends Base { function t() { update_option( 'k', $_POST['v'] ); } }", UNAUTH, 'includes/b.php').length, 1);
  });
});

describe('wp-cert:missing-abspath-guard: side-effect-free and unshipped files', () => {
  it('isSideEffectFreeAtLoad: declarations and a literal-array return only', () => {
    const free = [
      "<?php return array( 'dependencies' => array( 'wp-i18n' ), 'version' => 'abc123' );",
      "<?php return [ 'a' => [ 1, 2 ], 'v' => '1.0', 'c' => Foo::class ];",
      '<?php\nnamespace A\\B;\nuse C\\D;\ndeclare(strict_types=1);\nfinal class X { const A = 1; public function f() { echo "x"; } }\n?>\n',
      '<?php\n#[AllowDynamicProperties]\nclass X {}\n\\class_alias( X::class, "Y" );',
      "<?php if ( ! interface_exists( 'I' ) ) { interface I { public function f(); } }",
      "<?php function helper() { return 1; } const FOO = 'bar';",
    ];
    for (const s of free) assert.equal(isSideEffectFreeAtLoad(s), true, s);
  });

  it('isSideEffectFreeAtLoad: a call, echo, assignment, markup or non-literal return is a side effect', () => {
    const effects = [
      "<?php add_action( 'init', 'f' ); class X {}",
      "<?php class X {} $x = 1;",
      "<?php echo 'hi';",
      "<?php class X {} ?>\n<div>hello</div>",
      '<div>hello</div><?php class X {}',
      "<?php return array( get_option( 'x' ) );",
      "<?php return array( 'a' => \"$x\" );",
      "<?php return new Foo();",
      "<?php if ( ! class_exists( 'X' ) ) { define( 'Y', 1 ); }",
      "<?php require_once __DIR__ . '/a.php'; class X {}",
      "<?php const FOO = bar();",
    ];
    for (const s of effects) assert.equal(isSideEffectFreeAtLoad(s), false, s);
  });

  it('createShipScope: tests/, .distignore and export-ignore paths are not shipped; a lookalike path is', () => {
    const scope = createShipScope({
      distignore: '# comment\n/build\n*.md\n!keep.md\nnode_modules/\n',
      gitattributes: 'tests/ export-ignore\n/.github export-ignore\n/bin/** export-ignore\ndocs/ -export-ignore\n',
    });
    for (const p of ['tests/a.php', 'build/x.php', 'x/node_modules/y.php', '.github/w.php', 'bin/tools/z.php', 'readme.md', 'tests/unit/b.php']) {
      assert.equal(scope.isNotShipped(p), true, p);
    }
    for (const p of ['src/a.php', 'mytests/a.php', 'rebuild/x.php', 'docs/a.php', 'includes/build.php', 'keep.md']) {
      assert.equal(scope.isNotShipped(p), false, p);
    }
  });

  function plugin(files) {
    const dir = makeTempDir('gt-wp-prec-');
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    return dir;
  }
  const MAIN = "<?php\n/**\n * Plugin Name: P\n * Version: 1.0\n * Requires PHP: 7.4\n * License: GPL-2.0-or-later\n */\nif ( ! defined( 'ABSPATH' ) ) { exit; }\n";
  const flagged = (dir) => certifyWordPressPlugin(dir).advisoryFindings.filter((f) => f.ruleId === 'wp-cert:missing-abspath-guard').map((f) => f.file).sort();

  it('certifier: only the shipped file that runs code unguarded is flagged', () => {
    const dir = plugin({
      'plugin.php': MAIN,
      'build/index.asset.php': "<?php return array( 'dependencies' => array(), 'version' => 'a1' );",
      'includes/class-a.php': '<?php\nnamespace P;\nclass A { public function f() {} }\n',
      'includes/host-guard.php': "<?php\nif ( ! defined( 'P_VERSION' ) ) { header( 'Status: 403' ); exit; }\nadd_action( 'init', 'x' );\n",
      'includes/runs.php': "<?php\nadd_action( 'init', 'x' );\n",
      'includes/echoes.php': "<?php\necho 'x';\n",
      'includes/guard-without-exit.php': "<?php\nif ( ! defined( 'P_VERSION' ) ) { define( 'P_VERSION', 1 ); }\nadd_action( 'init', 'x' );\n",
      'tests/unit/runs.php': "<?php\nadd_action( 'init', 'x' );\n",
      'dev/runs.php': "<?php\nadd_action( 'init', 'x' );\n",
      '.distignore': '/dev\n',
    });
    assert.deepEqual(flagged(dir), ['includes/echoes.php', 'includes/guard-without-exit.php', 'includes/runs.php']);
  });

  it('certifier: export-ignore from .gitattributes removes a path; without the line it is flagged', () => {
    const files = { 'plugin.php': MAIN, 'tools/gen.php': "<?php\nadd_action( 'init', 'x' );\n" };
    assert.deepEqual(flagged(plugin({ ...files, '.gitattributes': 'tools/ export-ignore\n' })), []);
    assert.deepEqual(flagged(plugin(files)), ['tools/gen.php']);
  });
});
