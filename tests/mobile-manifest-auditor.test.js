'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { auditMobileManifests, formatMarkdown, formatSarif, verifyDsse } = require('../src/core/mobile-manifest-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-mobile-audit.js');

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mobile-audit-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const VULN_FILES = {
  'android/app/src/main/AndroidManifest.xml': [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    '  <application android:debuggable="true" android:allowBackup="true" android:usesCleartextTraffic="true">',
    '    <activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>',
    '    <service android:name=".SyncService" android:exported="true" />',
    '  </application></manifest>',
  ].join('\n'),
  'android/app/src/main/res/xml/network_security_config.xml': '<network-security-config><base-config cleartextTrafficPermitted="true"><trust-anchors><certificates src="user" /></trust-anchors></base-config></network-security-config>',
  'ios/App/Info.plist': '<plist version="1.0"><dict><key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict></dict></plist>',
  'ios/App/App.entitlements': '<plist version="1.0"><dict><key>get-task-allow</key><true/><key>com.apple.security.app-sandbox</key><false/><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>',
};

const HARDENED_FILES = {
  'android/app/src/main/AndroidManifest.xml': [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    '  <!-- android:debuggable="true" android:usesCleartextTraffic="true" -->',
    '  <application android:debuggable="false" android:allowBackup="false" android:usesCleartextTraffic="false">',
    '    <activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>',
    '    <service android:name=".SyncService" android:exported="true" android:permission="com.example.SYNC" />',
    '    <receiver android:name=".InternalReceiver" android:exported="false" />',
    '  </application></manifest>',
  ].join('\n'),
  'android/app/src/main/res/xml/network_security_config.xml': '<network-security-config><base-config cleartextTrafficPermitted="false"><trust-anchors><certificates src="system" /></trust-anchors></base-config><debug-overrides><trust-anchors><certificates src="user" /></trust-anchors></debug-overrides></network-security-config>',
  'ios/App/Info.plist': '<plist version="1.0"><dict><key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><false/></dict></dict></plist>',
  'ios/App/App.entitlements': '<plist version="1.0"><dict><key>get-task-allow</key><false/><key>com.apple.security.app-sandbox</key><true/><key>com.apple.security.cs.disable-library-validation</key><false/></dict></plist>',
};

describe('mobile-manifest-auditor control pairs & CLI', () => {
  it('detects all 4 rules on vulnerable Android/iOS manifests and blocks', () => {
    withTempDir(VULN_FILES, (dir) => {
      const report = auditMobileManifests(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.deepEqual(report.summary, { filesAudited: 4, androidManifests: 2, iosPlists: 1, entitlements: 1, blocking: 10, advisory: 1 });
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of ['security:android-debuggable-or-backup', 'tls-security:mobile-cleartext-or-ats-bypass', 'auth-bypass:android-exported-component-unprotected', 'security:ios-entitlements-unsafe']) {
        assert.ok(rules.has(expected), `missing rule ${expected}`);
      }
      assert.equal(report.findings.some((f) => f.message.includes('MainActivity')), false);
      assert.match(formatMarkdown(report), /GateTest Mobile Manifest Security Audit/);
      const sarif = formatSarif(report);
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results.length, 11);
    });
  });

  it('passes cleanly with 0 findings on hardened release manifests and skips node_modules', () => {
    withTempDir({ ...HARDENED_FILES, 'node_modules/pkg/AndroidManifest.xml': VULN_FILES['android/app/src/main/AndroidManifest.xml'] }, (dir) => {
      const report = auditMobileManifests(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.findings.length, 0);
      assert.equal(report.summary.filesAudited, 4);
    });
  });

  it('returns NOT CHECKED on an empty directory or rejected symlink manifest', () => {
    withTempDir({}, (dir) => {
      const report = auditMobileManifests(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.summary.filesAudited, 0);
      const target = path.join(dir, 'real.xml');
      fs.writeFileSync(target, '<manifest/>', 'utf8');
      fs.symlinkSync(target, path.join(dir, 'AndroidManifest.xml'));
      const symReport = auditMobileManifests(dir);
      assert.equal(symReport.status, 'NOT CHECKED');
      assert.equal(symReport.notChecked[0].code, 'SYMLINK_REJECTED');
    });
  });

  it('supports CLI json/md/sarif, --strict exit codes, and Ed25519 DSSE signing & tamper rejection', () => {
    withTempDir(HARDENED_FILES, (dir) => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const privPath = path.join(dir, 'sign.pem'), outPath = path.join(dir, 'out.json');
      fs.writeFileSync(privPath, privateKey, 'utf8');

      const jsonOut = execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'json', '--sign-key', privPath, '--out', outPath], { encoding: 'utf8' });
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.status, 'PASSED');
      assert.equal(fs.readFileSync(outPath, 'utf8'), jsonOut);
      assert.equal(verifyDsse(parsed.dsse, publicKey).ok, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
      const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
      assert.equal(verifyDsse(parsed.dsse, other.publicKey).ok, false);

      assert.match(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'md'], { encoding: 'utf8' }), /\*\*Status:\*\* `PASSED`/);
      assert.equal(JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' })).version, '2.1.0');
    });

    withTempDir({ 'AndroidManifest.xml': '<manifest><application android:allowBackup="true" /></manifest>' }, (dir) => {
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir], { encoding: 'utf8' }).status, 0);
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir, '--strict'], { encoding: 'utf8' }).status, 1);
    });
  });
});
