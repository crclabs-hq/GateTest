'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PhpModule = require('../src/modules/php');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('PhpModule — PHP 8.4 / WordPress AST prover wiring', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php-ast-wire-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('positive control: catches multi-line $wpdb SQLi, unauth wp_ajax_nopriv mutation, and open REST POST route', async () => {
    writeFiles(tmp, {
      'wp-content/plugins/acme/orders.php': `<?php
function acme_fetch_orders() {
  global $wpdb;
  $customer_id = $_GET['customer_id'];
  $sql = "SELECT * FROM {$wpdb->prefix}orders
    WHERE customer_id = $customer_id";
  return $wpdb->get_results($sql);
}

add_action('wp_ajax_nopriv_acme_wipe_cache', 'acme_wipe_cache');
function acme_wipe_cache() {
  update_option('acme_cache_version', $_POST['version']);
}

register_rest_route('acme/v1', '/settings', [
  'methods' => 'POST',
  'callback' => 'acme_save_settings',
  'permission_callback' => '__return_true',
]);
`,
    });

    const result = makeResult();
    await new PhpModule().run(result, { projectRoot: tmp });

    const wpFindings = result.checks.filter((c) => !c.passed && c.name.startsWith('wp-php:'));
    const rules = wpFindings.map((c) => c.name).sort();
    assert.deepEqual(rules, [
      'wp-php:rest-open-permission-callback',
      'wp-php:unauth-ajax-mutation',
      'wp-php:wpdb-sqli',
    ]);
    for (const f of wpFindings) {
      assert.equal(f.severity, 'error');
      assert.equal(f.file, 'wp-content/plugins/acme/orders.php');
      assert.equal(typeof f.line, 'number');
      assert.ok(f.line > 0);
      assert.equal(f.confidence, 0.95);
      assert.ok(typeof f.fix === 'string' && f.fix.length > 0);
    }
  });

  it('negative control: 0 errors on clean PHP 8.4, nowdoc docs, $wpdb->prepare(), and guarded hooks/routes', async () => {
    writeFiles(tmp, {
      'wp-content/plugins/acme/safe.php': `<?php
class SafeOrderRepo {
  public private(set) string $table = 'wp_orders';
  public protected(set) string $status {
    get {
      global $wpdb;
      $id = absint($_GET['id']);
      return (string) $wpdb->get_var(
        $wpdb->prepare("SELECT status FROM wp_orders WHERE id = %d", $id)
      );
    }
    set(string $v) => $this->status = sanitize_key($v);
  }
}

function acme_docs_example() {
  return <<<'EOD'
    $wpdb->query("SELECT * FROM wp_users WHERE id = " . $_GET['id']);
    add_action('wp_ajax_nopriv_danger', function () { update_option('a', 'b'); });
    register_rest_route('acme/v1', '/x', ['methods' => 'POST', 'permission_callback' => '__return_true']);
  EOD;
}

add_action('wp_ajax_nopriv_acme_lead', 'acme_submit_lead');
function acme_submit_lead() {
  check_ajax_referer('acme_lead_nonce', 'nonce');
  update_option('acme_last_lead', time());
}

register_rest_route('acme/v1', '/catalog', [
  'methods' => 'GET',
  'callback' => 'acme_get_catalog',
  'permission_callback' => '__return_true',
]);
`,
    });

    const result = makeResult();
    await new PhpModule().run(result, { projectRoot: tmp });
    const errors = result.checks.filter((c) => !c.passed && c.severity === 'error');
    assert.deepEqual(errors, [], `expected 0 errors, got: ${JSON.stringify(errors)}`);
  });

  it('skips WALK_EXCLUDES directories (node_modules and vendor) while scanning first-party PHP', async () => {
    const vuln = `<?php
$id = $_GET['id'];
$wpdb->query("SELECT * FROM wp_users WHERE id = $id");
`;
    writeFiles(tmp, {
      'node_modules/some-pkg/vuln.php': vuln,
      'vendor/third-party/vuln.php': vuln,
    });

    const excludedOnly = makeResult();
    await new PhpModule().run(excludedOnly, { projectRoot: tmp });
    assert.deepEqual(
      excludedOnly.checks.filter((c) => !c.passed && c.name.startsWith('wp-php:')),
      [],
    );

    writeFiles(tmp, { 'src/app.php': vuln });
    const withFirstParty = makeResult();
    await new PhpModule().run(withFirstParty, { projectRoot: tmp });
    const hits = withFirstParty.checks.filter((c) => !c.passed && c.name === 'wp-php:wpdb-sqli');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/app.php');
  });

  it('handles empty, unreadable, and oversized (>1 MiB) targets honestly without crashing', async () => {
    // 1. Empty directory: clean, no notChecked error, no crash
    const emptyRes = makeResult();
    await assert.doesNotReject(new PhpModule().run(emptyRes, { projectRoot: tmp }));
    assert.deepEqual(emptyRes.checks.filter((c) => !c.passed && c.severity === 'error'), []);

    // 2. Nonexistent / unreadable project root: no crash, records honest notChecked info check
    const missingRoot = path.join(tmp, 'does-not-exist-dir');
    const missingRes = makeResult();
    await assert.doesNotReject(new PhpModule().run(missingRes, { projectRoot: missingRoot }));
    const missingNote = missingRes.checks.find((c) => c.name === 'php:ast-not-checked');
    assert.ok(missingNote, 'expected php:ast-not-checked on unreadable directory');
    assert.equal(missingNote.notChecked, true);
    assert.equal(missingNote.severity, 'info');

    // 3. Oversized (>1 MiB) PHP file: skipped honestly with notChecked info check
    const oversized = `<?php\n// ${'a'.repeat(1024 * 1024 + 64)}\n`;
    writeFiles(tmp, { 'big.php': oversized });
    const bigRes = makeResult();
    await assert.doesNotReject(new PhpModule().run(bigRes, { projectRoot: tmp }));
    const bigNote = bigRes.checks.find((c) => c.name === 'php:ast-not-checked');
    assert.ok(bigNote, 'expected php:ast-not-checked on oversized PHP file');
    assert.equal(bigNote.notChecked, true);
    assert.equal(bigNote.severity, 'info');
    assert.match(bigNote.message, /size-cap/);
  });
});
