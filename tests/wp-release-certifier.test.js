'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const {
  CERTIFICATION_PREDICATE_TYPE, certifyWordPressPlugin, verifyWordPressCertification, writeCertificationArtifacts,
} = require('../src/core/wp-release-certifier');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-wp-certify.js');

const CLEAN_PLUGIN_PHP = `<?php
/**
 * Plugin Name: Sample Hardened Extension
 * Version: 1.2.0
 * Requires PHP: 8.1
 * License: GPL-2.0-or-later
 */
if ( ! defined( 'ABSPATH' ) ) { exit; }
function sample_ext_get_item() {
  global $wpdb;
  check_ajax_referer( 'sample_ext_nonce', 'nonce' );
  if ( ! current_user_can( 'manage_options' ) ) { wp_die( esc_html( 'Forbidden' ) ); }
  $id = absint( $_POST['item_id'] );
  $row = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$wpdb->posts} WHERE ID = %d", $id ) );
  if ( $row ) { echo esc_html( $row->post_title ); }
}
add_action( 'wp_ajax_sample_ext_get', 'sample_ext_get_item' );
`;

const VULN_PLUGIN_PHP = `<?php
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
  update_option( 'sample_flag', $_POST['val'] );
}
add_action( 'wp_ajax_nopriv_vuln_sample', 'vuln_sample_handler' );
`;

function writeFiles(dir, map) {
  for (const [rel, body] of Object.entries(map)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

describe('wp-release-certifier — WordPress pre-release security certification', () => {
  it('positive control: hardened plugin passes cleanly with Ed25519 DSSE signing, verification, and atomic artifacts', () => {
    const pluginDir = makeTempDir('gt-wp-cert-clean-');
    const outDir = path.join(makeTempDir('gt-wp-cert-out-'), 'artifacts');
    writeFiles(pluginDir, { 'sample-ext.php': CLEAN_PLUGIN_PHP, 'readme.txt': '=== Sample Hardened Extension ===\n' });
    const kp = generateAttestationKeypair();

    const res = certifyWordPressPlugin(pluginDir, { privateKeyPem: kp.privateKeyPem, issuedAt: '2026-11-28T00:00:00.000Z' });
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.blockingFindings.length, 0);
    assert.equal(res.advisoryFindings.length, 0);
    assert.equal(res.notChecked.length, 0);
    assert.equal(res.summary.phpFiles, 1);
    assert.match(res.inventoryDigest, /^[a-f0-9]{64}$/);
    assert.equal(res.licenseCheck.compatible, true);
    assert.ok(res.dsse && res.remediationMarkdown.includes('`PASSED`'));

    const verified = verifyWordPressCertification(res.dsse, kp.publicKeyPem);
    assert.equal(verified.verified, true);
    assert.equal(verified.ok, true);
    assert.equal(verified.predicateType, CERTIFICATION_PREDICATE_TYPE);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.statement.predicate.inventoryDigest, res.inventoryDigest);

    const written = writeCertificationArtifacts(res, outDir);
    assert.ok(fs.existsSync(written.certificationJson) && fs.existsSync(written.remediationDossier) && fs.existsSync(written.dsseJson));
    assert.equal(JSON.parse(fs.readFileSync(written.certificationJson, 'utf8')).verdict, 'PASSED');
  });

  it('Phase 1: unledgered SQLi / unauth AJAX hits are reported but ADVISORY (self-declared blocking is gone); the same hits BLOCK once the ledger proves the rules', () => {
    const pluginDir = makeTempDir('gt-wp-cert-vuln-');
    writeFiles(pluginDir, { 'vuln-sample.php': VULN_PLUGIN_PHP });

    const unjudged = certifyWordPressPlugin(pluginDir);
    assert.equal(unjudged.verdict, 'ADVISORY');
    assert.equal(unjudged.blockingFindings.length, 0);
    assert.ok(unjudged.advisoryFindings.some((f) => f.ruleId === 'wp-php:wpdb-sqli' && f.blocking === false));

    const ledger = { rules: ['wp-php:wpdb-sqli', 'wp-php:unauth-ajax-mutation'].map((ruleId) => ({ ruleId, module: 'wp-release-certifier', tp: 200, fp: 0, controlPairs: 1 })) };
    const res = certifyWordPressPlugin(pluginDir, { ledger });
    assert.equal(res.verdict, 'BLOCKED');
    assert.ok(res.blockingFindings.length >= 2);
    assert.ok(res.blockingFindings.some((f) => f.file === 'vuln-sample.php' && f.line > 8 && f.ruleId === 'wp-php:wpdb-sqli'));
    assert.ok(res.blockingFindings.some((f) => f.file === 'vuln-sample.php' && f.ruleId === 'wp-php:unauth-ajax-mutation'));
    assert.ok(res.remediationMarkdown.includes('vuln-sample.php:') && res.remediationMarkdown.includes('**Fix:**'));
  });

  it('advisory control: secure plugin missing headers/ABSPATH guard or enabling debug flags -> ADVISORY', () => {
    const pluginDir = makeTempDir('gt-wp-cert-adv-');
    writeFiles(pluginDir, {
      'hygiene.php': "<?php\n/* Plugin Name: Hygiene Demo */\ndefine('WP_DEBUG_DISPLAY', true);\nerror_reporting(E_ALL);\nfunction hygiene_demo_ok() { return 'ok'; }\n",
    });

    const res = certifyWordPressPlugin(pluginDir);
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(res.blockingFindings.length, 0);
    for (const ruleId of ['wp-cert:missing-abspath-guard', 'wp-cert:debug-flag-enabled', 'wp-cert:missing-requires-php', 'wp-cert:license-gpl-compatibility']) {
      assert.ok(res.advisoryFindings.some((w) => w.ruleId === ruleId), `expected advisory ${ruleId}`);
    }
  });

  it('N-1 vs N diff control: removing current_user_can() between releases -> BLOCKED with diff summary', () => {
    const prevDir = makeTempDir('gt-wp-cert-prev-');
    const nextDir = makeTempDir('gt-wp-cert-next-');
    const prevCode = `<?php
/**
 * Plugin Name: Diff Control
 * Version: 1.0.0
 * Requires PHP: 8.1
 * License: GPL-2.0-or-later
 */
if ( ! defined( 'ABSPATH' ) ) { exit; }
add_action( 'wp_ajax_diff_save', 'diff_save_opt' );
function diff_save_opt() {
  check_ajax_referer( 'diff_nonce', 'nonce' );
  if ( ! current_user_can( 'manage_options' ) ) { wp_die( 'Forbidden' ); }
  update_option( 'diff_opt', sanitize_text_field( $_POST['v'] ) );
}
`;
    const nextCode = prevCode.replace('Version: 1.0.0', 'Version: 1.0.1')
      .replace("  if ( ! current_user_can( 'manage_options' ) ) { wp_die( 'Forbidden' ); }\n", '');
    writeFiles(prevDir, { 'diff-control.php': prevCode });
    writeFiles(nextDir, { 'diff-control.php': nextCode });

    const res = certifyWordPressPlugin(nextDir, { previousDir: prevDir });
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.diffAudit.verdict, 'BLOCKED');
    assert.ok(res.blockingFindings.some((f) => f.ruleId === 'wp-diff:removed-security-guard' && f.source === 'n-1-diff'));
    assert.ok(res.remediationMarkdown.includes('N-1 Release Diff Summary'));
  });

  it('four-state honesty & adversarial controls: missing/empty/symlinked dirs, symlinked files, tampered DSSE, symlinked outDir', () => {
    assert.equal(certifyWordPressPlugin('/nonexistent-wp-certifier-dir').verdict, 'NOT CHECKED');
    assert.equal(certifyWordPressPlugin(makeTempDir('gt-wp-cert-empty-')).verdict, 'NOT CHECKED');

    const realDir = makeTempDir('gt-wp-cert-real-');
    writeFiles(realDir, { 'clean.php': CLEAN_PLUGIN_PHP });
    const linkParent = makeTempDir('gt-wp-cert-linkparent-');
    const symRoot = path.join(linkParent, 'sym-plugin');
    fs.symlinkSync(realDir, symRoot);
    const symRootRes = certifyWordPressPlugin(symRoot);
    assert.equal(symRootRes.verdict, 'NOT CHECKED');
    assert.ok(symRootRes.notChecked.some((n) => n.reason === 'symlink-rejected'));

    const pluginWithSym = makeTempDir('gt-wp-cert-symfile-');
    const outsideDir = makeTempDir('gt-wp-cert-outside-');
    const outsidePhp = path.join(outsideDir, 'evil.php');
    fs.writeFileSync(outsidePhp, VULN_PLUGIN_PHP, 'utf8');
    writeFiles(pluginWithSym, { 'clean.php': CLEAN_PLUGIN_PHP });
    fs.symlinkSync(outsidePhp, path.join(pluginWithSym, 'escape.php'));
    const symFileRes = certifyWordPressPlugin(pluginWithSym);
    assert.equal(symFileRes.verdict, 'ADVISORY');
    assert.equal(symFileRes.blockingFindings.length, 0);
    assert.ok(symFileRes.notChecked.some((n) => n.path === 'escape.php' && n.reason === 'symlink-rejected'));

    const kp = generateAttestationKeypair();
    const otherKp = generateAttestationKeypair();
    const signed = certifyWordPressPlugin(realDir, { privateKeyPem: kp.privateKeyPem });
    const decoded = JSON.parse(Buffer.from(signed.dsse.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    const tampered = { ...signed.dsse, payload: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') };
    assert.equal(verifyWordPressCertification(tampered, kp.publicKeyPem).verified, false);
    assert.equal(verifyWordPressCertification(signed.dsse, otherKp.publicKeyPem).verified, false);

    const symOut = path.join(linkParent, 'sym-out');
    fs.symlinkSync(outsideDir, symOut);
    assert.throws(() => writeCertificationArtifacts(signed, symOut), { code: 'ELOOP' });
  });

  it('CLI end-to-end: signs, writes artifacts, verifies, blocks vulnerable plugins, and exits 2 on NOT CHECKED', () => {
    const cleanDir = makeTempDir('gt-wp-cli-clean-');
    const vulnDir = makeTempDir('gt-wp-cli-vuln-');
    const emptyDir = makeTempDir('gt-wp-cli-empty-');
    const outDir = makeTempDir('gt-wp-cli-out-');
    const keyDir = makeTempDir('gt-wp-cli-keys-');
    writeFiles(cleanDir, { 'clean.php': CLEAN_PLUGIN_PHP });
    writeFiles(vulnDir, { 'vuln.php': VULN_PLUGIN_PHP });

    const kp = generateAttestationKeypair();
    const privPath = path.join(keyDir, 'priv.pem');
    const pubPath = path.join(keyDir, 'pub.pem');
    fs.writeFileSync(privPath, kp.privateKeyPem, { mode: 0o600 });
    fs.writeFileSync(pubPath, kp.publicKeyPem, { mode: 0o644 });
    const runCli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' });

    const passRun = runCli('--plugin-dir', cleanDir, '--out', outDir, '--sign-key', privPath, '--json');
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.equal(JSON.parse(passRun.stdout).verdict, 'PASSED');
    const dssePath = path.join(outDir, 'certification.dsse.json');
    assert.ok(fs.existsSync(dssePath));

    const verifyOk = runCli('--verify', dssePath, '--pubkey', pubPath, '--json');
    assert.equal(verifyOk.status, 0, verifyOk.stderr);
    assert.equal(JSON.parse(verifyOk.stdout).verified, true);

    const envObj = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
    envObj.signatures[0].sig = Buffer.alloc(64, 1).toString('base64');
    const badDssePath = path.join(outDir, 'tampered.dsse.json');
    fs.writeFileSync(badDssePath, JSON.stringify(envObj), 'utf8');
    const verifyBad = runCli('--verify', badDssePath, '--pubkey', pubPath, '--json');
    assert.equal(verifyBad.status, 1);
    assert.equal(JSON.parse(verifyBad.stdout).verified, false);

    // Unledgered hits are advisory: exit 0 with the findings still in the report.
    const vulnRun = runCli('--plugin-dir', vulnDir, '--json');
    assert.equal(vulnRun.status, 0);
    assert.equal(JSON.parse(vulnRun.stdout).verdict, 'ADVISORY');
    assert.equal(runCli('--plugin-dir', emptyDir, '--json').status, 2);
    assert.equal(runCli('--plugin-dir', '/nonexistent-wp-cli-dir').status, 2);
  });
});

describe('GPL licence header spellings real plugins use', () => {
  const { checkLicenseCompatibility } = require('../src/core/wp-release-certifier');
  // contact-form-7 declares "License: GPL v2 or later"; the certifier used to call that not GPL-compatible.
  it('accepts the common GPL spellings, each normalised to its SPDX id', () => {
    const cases = {
      'GPL v2 or later': 'GPL-2.0-or-later', 'GPLv2 or later': 'GPL-2.0-or-later', 'GPL-2.0+': 'GPL-2.0-or-later',
      'GPL-2.0-or-later': 'GPL-2.0-or-later', GPLv2: 'GPL-2.0-only', GPL2: 'GPL-2.0-only', 'GPL v3': 'GPL-3.0-only',
      'GNU General Public License v2 or later': 'GPL-2.0-or-later', 'GPL version 3 or any later version': 'GPL-3.0-or-later',
      'GPLv3+': 'GPL-3.0-or-later', 'LGPL-2.1-or-later': 'LGPL-2.1-or-later',
    };
    for (const [raw, spdx] of Object.entries(cases)) {
      const r = checkLicenseCompatibility(raw);
      assert.equal(r.compatible, true, raw);
      assert.equal(r.normalized, spdx, raw);
    }
  });
  it('control: proprietary, commercial and missing licences are still not GPL-compatible', () => {
    for (const raw of ['Proprietary', 'All rights reserved', 'Commercial', 'GPL-2.0-or-later AND Proprietary']) {
      assert.equal(checkLicenseCompatibility(raw).compatible, false, raw);
    }
    assert.equal(checkLicenseCompatibility(null).compatible, false);
  });
});

describe('readme.txt license fallback & full-tree coverage controls', () => {
  const NO_LIC_PHP = CLEAN_PLUGIN_PHP.replace(' * License: GPL-2.0-or-later\n', '');

  it('control pair: passes when License or License URI is declared only in readme.txt, and flags when missing in both or proprietary', () => {
    const readmeOnly = makeTempDir('gt-wp-cert-readme-lic-');
    writeFiles(readmeOnly, { 'plugin.php': NO_LIC_PHP, 'readme.txt': '=== Sample ===\nLicense: GPLv3\nLicense URI: https://www.gnu.org/licenses/gpl-3.0.html\n' });
    const passRes = certifyWordPressPlugin(readmeOnly);
    assert.equal(passRes.verdict, 'PASSED', JSON.stringify(passRes.advisoryFindings));
    assert.equal(passRes.headers.license, 'GPLv3');
    assert.equal(passRes.headers.licenseSource, 'readme.txt');
    assert.equal(passRes.licenseCheck.compatible, true);

    const uriOnly = makeTempDir('gt-wp-cert-readme-uri-');
    writeFiles(uriOnly, { 'plugin.php': NO_LIC_PHP, 'readme.txt': '=== Sample ===\nLicense URI: https://www.gnu.org/licenses/gpl-2.0.html\n' });
    const uriRes = certifyWordPressPlugin(uriOnly);
    assert.equal(uriRes.verdict, 'PASSED', JSON.stringify(uriRes.advisoryFindings));
    assert.equal(uriRes.licenseCheck.compatible, true);
    assert.equal(uriRes.headers.licenseSource, 'readme.txt');

    const missingBoth = makeTempDir('gt-wp-cert-no-lic-');
    writeFiles(missingBoth, { 'plugin.php': NO_LIC_PHP, 'readme.txt': '=== Sample ===\n== Description ==\nLicense: GPLv2\n' });
    const missRes = certifyWordPressPlugin(missingBoth);
    assert.equal(missRes.licenseCheck.compatible, false);
    assert.ok(missRes.advisoryFindings.some((f) => f.ruleId === 'wp-cert:license-gpl-compatibility'));

    const propReadme = makeTempDir('gt-wp-cert-prop-lic-');
    writeFiles(propReadme, { 'plugin.php': NO_LIC_PHP, 'readme.txt': '=== Sample ===\nLicense: Proprietary\n' });
    const propRes = certifyWordPressPlugin(propReadme);
    assert.equal(propRes.headers.license, 'Proprietary');
    assert.equal(propRes.licenseCheck.compatible, false);
    assert.ok(propRes.advisoryFindings.some((f) => f.ruleId === 'wp-cert:license-gpl-compatibility'));
  });

  it('coverage honesty: reports unread files when maxFiles cap is hit and scans full tree by default', () => {
    const dir = makeTempDir('gt-wp-cert-cov-');
    const helperPhp = "<?php\nif ( ! defined( 'ABSPATH' ) ) { exit; }\nfunction h() { return 1; }\n";
    writeFiles(dir, { 'a.php': CLEAN_PLUGIN_PHP, 'b.php': helperPhp, 'c.php': helperPhp, 'd.php': helperPhp });

    const capped = certifyWordPressPlugin(dir, { maxFiles: 2 });
    assert.equal(capped.coverage.truncated, true);
    assert.equal(capped.coverage.filesNotRead, 2);
    assert.equal(capped.coverage.complete, false);
    assert.ok(capped.notChecked.some((n) => n.reason.includes('file limit reached (2 files read, 2 more matching files not read)')));

    const full = certifyWordPressPlugin(dir);
    assert.equal(full.coverage.truncated, false);
    assert.equal(full.coverage.filesNotRead, 0);
    assert.equal(full.coverage.complete, true);
    assert.equal(full.summary.phpFiles, 4);
  });
});
