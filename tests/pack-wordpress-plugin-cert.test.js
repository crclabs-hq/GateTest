'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'wordpress-plugin-cert');
const { validatePackDirectory, validateAllPacks, loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wp-plugin-cert-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

const HARDENED_PLUGIN_PHP = `<?php
/**
 * Plugin Name: Sample Hardened Extension
 * Version: 1.4.0
 * Requires PHP: 8.1
 * License: GPL-2.0-or-later
 */
if ( ! defined( 'ABSPATH' ) ) { exit; }
function sample_hardened_save_record() {
  global $wpdb;
  if ( ! isset( $_POST['sample_nonce'] ) || ! wp_verify_nonce( sanitize_text_field( wp_unslash( $_POST['sample_nonce'] ) ), 'sample_save' ) ) { wp_die( esc_html( 'Invalid nonce' ) ); }
  if ( ! current_user_can( 'manage_options' ) ) { wp_die( esc_html( 'Forbidden' ) ); }
  $item_id = absint( $_POST['item_id'] ?? 0 );
  $row = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$wpdb->posts} WHERE ID = %d", $item_id ) );
  if ( $row ) { echo esc_html( $row->post_title ); }
}
add_action( 'wp_ajax_sample_hardened_save', 'sample_hardened_save_record' );
`;

const HARDENED_README = '=== Sample Hardened Extension ===\nRequires at least: 6.4\nTested up to: 6.7\nRequires PHP: 8.1\nStable tag: 1.4.0\nLicense: GPLv2 or later\n';

const VULNERABLE_PLUGIN_PHP = `<?php
/**
 * Plugin Name: Sample Vulnerable Extension
 * Version: 0.9.0
 */
function sample_vuln_handler() {
  global $wpdb;
  $item_id = $_POST['item_id'];
  $wpdb->query( "DELETE FROM {$wpdb->posts} WHERE ID = $item_id" );
  update_option( 'sample_vuln_flag', $_POST['flag'] );
}
add_action( 'wp_ajax_nopriv_sample_vuln_handler', 'sample_vuln_handler' );
`;

// A roll-up has no file and no line, is advisory, never blocks, and never mentions SOC 2 (no SOC 2 mapping in any tier).
function assertRollupsHonest(result) {
  for (const r of result.rollups || []) {
    assert.equal('file' in r, false, 'roll-up must not carry a file');
    assert.equal('line' in r, false, 'roll-up must not carry a line');
    assert.equal(r.decision.effect, 'warn');
    assert.ok(r.derivedFrom && r.derivedFrom.total >= 1, 'a roll-up of nothing is not a finding');
    assert.doesNotMatch(JSON.stringify(r), /SOC ?2/i);
  }
}

describe('packs/wordpress-plugin-cert — G15 pack contract & manifest validation', () => {
  it('passes validatePackDirectory and validateAllPacks with zero egress and canonical rules', () => {
    const audit = validatePackDirectory(PACK_DIR);
    assert.equal(audit.ok, true, audit.violations.join('\n'));
    assert.equal(audit.packId, 'wordpress-plugin-cert');
    assert.equal(audit.manifest.zeroEgress, true);
    assert.ok(audit.manifest.standingThreshold >= 0.95);
    assert.deepEqual(audit.manifest.requiredCoreParsers, ['php']);
    assert.deepEqual(audit.manifest.reportTemplates, ['md', 'html', 'json', 'sarif']);
    const ruleIds = new Set(audit.manifest.rules.map((r) => r.id));
    for (const id of ['wp-cert-php-security', 'wp-cert-release-readiness', 'wp-cert-license-gpl', 'wp-cert-compliance-gap']) {
      assert.ok(ruleIds.has(id), `missing canonical rule ${id}`);
    }
    assert.equal(validateAllPacks(REPO_ROOT).ok, true);
  });
});

describe('packs/wordpress-plugin-cert — control pairs & four-state honesty', () => {
  it('negative control: vulnerable WordPress plugin (SQLi + missing nonce + missing readme/GPL header) -> BLOCKED', () => {
    withTempDir((dir) => {
      writeFiles(dir, { 'sample-vuln.php': VULNERABLE_PLUGIN_PHP });
      const res = loadValidatedPack(PACK_DIR, createCoreContext()).run({ targetDir: dir });

      assert.equal(res.verdict, 'BLOCKED');
      assert.equal(res.notChecked.length, 0, JSON.stringify(res.notChecked));
      assert.ok(res.summary.blockingCount >= 2);
      assert.ok(res.findings.some((f) => f.ruleId === 'wp-cert-php-security' && f.originalRuleId === 'wp-php:wpdb-sqli'));
      assert.ok(res.findings.some((f) => f.ruleId === 'wp-cert-php-security' && f.originalRuleId === 'wp-php:unauth-ajax-mutation'));
      assert.ok(res.findings.some((f) => f.ruleId === 'wp-cert-license-gpl'));
      assert.ok(res.findings.some((f) => f.ruleId === 'wp-cert-release-readiness' && f.file === 'readme.txt'));
      assert.ok(((res.rollups) || []).some((r) => r.ruleId === 'wp-cert-compliance-gap'), 'expected a run-level roll-up');
      assert.deepEqual(res.findings.filter((f) => f.ruleId === 'wp-cert-compliance-gap'), [], 'a roll-up is never a located finding');
      assertRollupsHonest(res);
      assert.equal(res.compliance.frameworks.length, 5);
      assert.match(res.compliance.findingsDigest, /^[a-f0-9]{64}$/);
      assert.ok(res.artifacts.reports.md && res.artifacts.reports.html && res.artifacts.reports.json);
      assert.equal(validateSarifReport(res.artifacts.reports.sarif).valid, true);
    });
  });

  it('positive control: hardened WordPress plugin (prepare + nonce + capability + GPLv2+ + readme.txt) -> PASSED', () => {
    withTempDir((dir) => {
      writeFiles(dir, { 'sample-hardened.php': HARDENED_PLUGIN_PHP, 'readme.txt': HARDENED_README });
      const res = loadValidatedPack(PACK_DIR, createCoreContext()).run({ targetDir: dir });

      assert.equal(res.verdict, 'PASSED', JSON.stringify(res.findings));
      assert.equal(res.summary.blockingCount, 0);
      assert.equal(res.summary.advisoryCount, 0);
      assert.equal(res.notChecked.length, 0);
      assert.equal(res.certification.licenseCheck.compatible, true);
      assert.equal(res.compliance.frameworks.length, 5);
      assert.match(res.artifacts.inventoryDigest, /^[a-f0-9]{64}$/);
      assert.equal(validateSarifReport(res.artifacts.reports.sarif).valid, true);
    });
  });

  it('honesty controls: empty directory, advisory-only hygiene gap, and unavailable engine', () => {
    withTempDir((emptyDir) => {
      const emptyRes = loadValidatedPack(PACK_DIR, createCoreContext()).run({ targetDir: emptyDir });
      assert.equal(emptyRes.verdict, 'NOT CHECKED');
      assert.equal(emptyRes.filesScanned, 0);
      assert.ok(emptyRes.notChecked.length >= 1);
    });
    withTempDir((advDir) => {
      writeFiles(advDir, { 'sample-hardened.php': HARDENED_PLUGIN_PHP });
      const advRes = loadValidatedPack(PACK_DIR, createCoreContext()).run({ targetDir: advDir });
      assert.equal(advRes.verdict, 'ADVISORY');
      assert.equal(advRes.summary.blockingCount, 0);
      assert.ok(advRes.findings.some((f) => f.ruleId === 'wp-cert-release-readiness' && f.file === 'readme.txt'));
    });
    withTempDir((cleanDir) => {
      writeFiles(cleanDir, { 'sample-hardened.php': HARDENED_PLUGIN_PHP, 'readme.txt': HARDENED_README });
      const res = loadValidatedPack(PACK_DIR, { ...createCoreContext(), loadOptionalCore: () => null }).run({ targetDir: cleanDir });
      assert.equal(res.verdict, 'NOT CHECKED');
      assert.ok(res.notChecked.some((n) => n.reason.includes('wp-release-certifier')));
    });
  });

  it('readme.txt license fallback, full-tree maxFiles, and deduplicated public REST advisories (control pairs)', () => {
    withTempDir((dir) => {
      const noLicPhp = HARDENED_PLUGIN_PHP.replace(' * License: GPL-2.0-or-later\n', '');
      writeFiles(dir, { 'sample-hardened.php': noLicPhp, 'readme.txt': HARDENED_README });
      const observedMax = [];
      const baseCtx = createCoreContext();
      const spyCtx = {
        ...baseCtx,
        collectRepoFiles: (t, o) => { observedMax.push(o && o.maxFiles); return baseCtx.collectRepoFiles(t, o); },
      };
      const res = loadValidatedPack(PACK_DIR, spyCtx).run({ targetDir: dir });
      assert.ok(observedMax[0] >= 100000, `expected maxFiles >= 100000, got ${observedMax[0]}`);
      assert.equal(res.verdict, 'PASSED', JSON.stringify(res.findings));
      assert.equal(res.certification.licenseCheck.compatible, true);
      assert.equal(res.coverage.complete, true);
    });

    withTempDir((restDir) => {
      const publicRestPhp = `${HARDENED_PLUGIN_PHP}
register_rest_route( 'demo/v1', '/feedback', array(
  array(
    'methods' => WP_REST_Server::CREATABLE,
    'callback' => 'demo_submit_feedback',
    'permission_callback' => '__return_true',
  ),
) );
`;
      writeFiles(restDir, { 'sample-rest.php': publicRestPhp, 'readme.txt': HARDENED_README });
      const res = loadValidatedPack(PACK_DIR, createCoreContext()).run({ targetDir: restDir });
      const restFindings = res.findings.filter((f) => f.originalRuleId === 'wp-php:rest-open-permission-callback');
      assert.equal(restFindings.length, 1, `expected exactly 1 deduplicated REST finding, got ${JSON.stringify(res.findings)}`);
    });
  });
});
