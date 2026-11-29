'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const {
  BOOT_AUDIT_PREDICATE_TYPE, auditBootKernelIntegrity, formatMarkdown, formatSarif, verifyDsse,
} = require('../src/core/boot-kernel-integrity-auditor');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-boot-audit.js');
const makeKeypair = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function withTempDir(fn) {
  const dir = makeTempDir('gt-boot-audit-');
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

const VULN_FILES = {
  'etc/default/grub': [
    'GRUB_CMDLINE_LINUX_DEFAULT="quiet mitigations=off nokaslr lockdown=none module.sig_enforce=0"',
    'linux /boot/vmlinuz-6.8 root=/dev/sda1 selinux=0 apparmor=0 enforcing=0 nosmep nosmap',
  ].join('\n'),
  'etc/selinux/selinux-config': 'SELINUX=permissive\nSELINUXTYPE=targeted\n',
  'etc/modprobe.d/modprobe.conf': 'options cramfs force=1\nalias net-pf-31 tipc\ninstall hfs /sbin/modprobe --ignore-install hfs\n',
  'etc/attest/tpm-policy.json': JSON.stringify({ secureBootRequired: false, tpmRequired: false, allowDebugFirmware: true, pcrBanks: ['sha1'] }),
};

const HARDENED_FILES = {
  'etc/default/grub': 'GRUB_CMDLINE_LINUX="quiet lockdown=confidentiality module.sig_enforce=1 audit=1"\n',
  'etc/selinux/selinux-config': 'SELINUX=enforcing\nSELINUXTYPE=targeted\n',
  'etc/modprobe.d/modprobe.conf': 'install cramfs /bin/true\nblacklist cramfs\ninstall tipc /bin/true\nblacklist tipc\ninstall hfs /bin/true\nblacklist hfs\n',
  'etc/attest/tpm-policy.json': JSON.stringify({ secureBootRequired: true, tpmRequired: true, allowDebugFirmware: false, pcrBanks: ['sha256'] }),
};

describe('Boot & kernel integrity auditor — control pairs & honesty', () => {
  it('blocks vulnerable host configs across all 4 rules and passes hardened control with 0 findings', () => {
    withTempDir((dir) => {
      const vulnDir = path.join(dir, 'vuln');
      const hardDir = path.join(dir, 'hard');
      writeFiles(vulnDir, VULN_FILES);
      writeFiles(hardDir, HARDENED_FILES);

      const vuln = auditBootKernelIntegrity(vulnDir);
      assert.equal(vuln.status, 'BLOCKED');
      assert.deepEqual(
        [vuln.summary.filesAudited, vuln.summary.grubFiles, vuln.summary.selinuxFiles, vuln.summary.modprobeFiles, vuln.summary.tpmPolicies, vuln.summary.advisory],
        [4, 1, 1, 1, 1, 3],
      );
      assert.ok(vuln.summary.blocking >= 10);
      const rules = new Set(vuln.findings.map((f) => f.rule));
      for (const r of ['security:grub-security-disabled', 'security:selinux-permissive-or-disabled', 'security:kernel-module-signing-disabled', 'security:tpm-secureboot-policy-weak']) {
        assert.ok(rules.has(r), `expected rule ${r}`);
      }

      const hard = auditBootKernelIntegrity(hardDir);
      assert.equal(hard.status, 'PASSED');
      assert.equal(hard.summary.filesAudited, 4);
      assert.deepEqual(hard.findings, []);
    });
  });

  it('returns NOT CHECKED on an empty directory, skips excluded dirs, and refuses symlink target', () => {
    withTempDir((dir) => {
      writeFiles(dir, { 'node_modules/grub': 'GRUB_CMDLINE_LINUX="mitigations=off"\n' });
      const res = auditBootKernelIntegrity(dir);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.summary.filesAudited, 0);
      assert.deepEqual(res.findings, []);
      assert.match(formatMarkdown(res), /NOT CHECKED/);
      const link = path.join(dir, 'sym-target');
      fs.symlinkSync(dir, link);
      assert.throws(() => auditBootKernelIntegrity(link), /ELOOP|Symlink/);
    });
  });
});

describe('Boot & kernel integrity auditor — CLI, --strict & Ed25519 DSSE', () => {
  it('supports json, md, sarif, --out, --strict, Ed25519 DSSE signing and tamper rejection', () => {
    withTempDir((dir) => {
      const [hardDir, advDir, privPath, outPath] = ['hard', 'adv', 'priv.pem', 'report.json'].map((n) => path.join(dir, n));
      writeFiles(hardDir, HARDENED_FILES);
      writeFiles(advDir, { 'modprobe.conf': 'options dccp debug=1\n' });
      const { publicKey, privateKey } = makeKeypair();
      fs.writeFileSync(privPath, privateKey, 'utf8');

      const jsonRun = spawnSync(process.execPath, [BIN, '--target', hardDir, '--format', 'json', '--sign-key', privPath, '--out', outPath], { encoding: 'utf8' });
      assert.equal(jsonRun.status, 0);
      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(parsed.status, 'PASSED');
      const ok = verifyDsse(parsed.dsse, publicKey);
      assert.equal(ok.verified, true);
      assert.equal(ok.status, 'PASSED');
      assert.equal(ok.statement.predicateType, BOOT_AUDIT_PREDICATE_TYPE);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);

      const mdRun = spawnSync(process.execPath, [BIN, '--target', advDir, '--format', 'md'], { encoding: 'utf8' });
      assert.equal(mdRun.status, 0);
      assert.match(mdRun.stdout, /security:kernel-module-signing-disabled/);

      const strictRun = spawnSync(process.execPath, [BIN, '--target', advDir, '--format', 'sarif', '--strict'], { encoding: 'utf8' });
      assert.equal(strictRun.status, 1);
      const sarif = JSON.parse(strictRun.stdout);
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results[0].ruleId, 'security:kernel-module-signing-disabled');
      assert.equal(formatSarif(parsed).runs[0].results.length, 0);
    });
  });
});
