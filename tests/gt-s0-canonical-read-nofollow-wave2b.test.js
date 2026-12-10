'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');
const helm = require('../src/core/helm-kustomize-auditor');
const kms = require('../src/core/kms-vault-policy-auditor');
const notices = require('../src/core/license-notice-generator');
const { buildBoardAuditBrief } = require('../src/core/board-audit-brief');
const { collectPortalRepos } = require('../src/core/sovereign-portal');
const { verifyDataRoom } = require('../src/core/dataroom-packager');
const { auditIacDirectory } = require('../src/core/iac-policy-suite');
const { scanIacDirectory } = require('../src/core/k8s-iac-prover');
const { auditWordPressPluginDiff } = require('../src/core/wp-diff-auditor');

const ROOT = path.resolve(__dirname, '..');
const WAVE2B_FILES = Object.freeze([
  'src/core/board-audit-brief.js', 'src/core/dataroom-packager.js',
  'src/core/helm-kustomize-auditor.js', 'src/core/iac-policy-suite.js',
  'src/core/k8s-iac-prover.js', 'src/core/kms-vault-policy-auditor.js',
  'src/core/license-notice-generator.js', 'src/core/sovereign-portal.js',
  'src/core/wp-diff-auditor.js',
]);

describe('[GT-S.0] canonical safe-fs readRegularFileNoFollow (Wave 2B)', () => {
  it('enforces anti-accretion and 0 path-prefix-allowlist findings across all 9 Wave 2B modules', () => {
    for (const rel of WAVE2B_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} must delegate to ./safe-fs`);
      assert.equal(/\bfunction\s+readRegularFileNoFollow\s*\(/.test(src), false, `${rel} must not define local readRegularFileNoFollow`);
      assert.equal(/\bfs\.(?:readFileSync|readSync)\(\s*fd\b/.test(src), false, `${rel} must not duplicate fd read boilerplate`);
      const analysis = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(analysis.unparsed, false, `${rel} must parse cleanly`);
      assert.equal(analysis.findings.length, 0, `${rel} must have 0 path-prefix-allowlist findings`);
    }
  });

  it('rejects symlinks and sibling-prefix escapes fail-closed across migrated Wave 2B entrypoints', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w2b-nofollow-'));
    try {
      const proj = path.join(base, 'proj'), sibling = path.join(base, 'proj-evil');
      fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(sibling, { recursive: true });
      const okFile = path.join(proj, 'ok.yaml'), sibFile = path.join(sibling, 'secret.yaml'), symFile = path.join(proj, 'link.yaml');
      fs.writeFileSync(okFile, 'name: ok\n', 'utf8'); fs.writeFileSync(sibFile, 'secret: leaked\n', 'utf8');
      fs.symlinkSync(sibFile, symFile);

      // Exported readRegularFileNoFollow adapters: positive + sibling-prefix escape + symlink + cap
      assert.equal(helm.readRegularFileNoFollow(okFile, proj, 1024).ok, true);
      assert.equal(helm.readRegularFileNoFollow(sibFile, proj, 1024).reason, 'realpath-escape');
      assert.equal(helm.readRegularFileNoFollow(symFile, proj, 1024).reason, 'symlink-refused');
      assert.equal(helm.readRegularFileNoFollow(okFile, proj, 2).reason, 'exceeds-2-bytes');
      assert.equal(kms.readRegularFileNoFollow(okFile, proj, 1024).ok, true);
      assert.equal(kms.readRegularFileNoFollow(sibFile, proj, 1024).reason, 'realpath-escape');
      assert.equal(kms.readRegularFileNoFollow(symFile, proj, 1024).reason, 'symlink-refused');
      assert.equal(notices.readRegularFileNoFollow(okFile, 1024, proj).ok, true);
      assert.equal(notices.readRegularFileNoFollow(sibFile, 1024, proj).code, 'EACCES');
      assert.equal(notices.readRegularFileNoFollow(symFile, 1024, proj).code, 'ELOOP');

      // High-level entrypoints refuse symlinked key / bundle / IaC / WP files fail-closed
      assert.throws(() => buildBoardAuditBrief(proj, { privateKeyPath: symFile }), /symlink/i);
      const repoDir = path.join(proj, 'repo-a');
      fs.mkdirSync(repoDir);
      fs.symlinkSync(sibFile, path.join(repoDir, 'public.pem'));
      assert.equal(collectPortalRepos(proj).repos[0].verdict, 'BLOCKED');
      fs.symlinkSync(sibFile, path.join(proj, 'SHA256SUMS'));
      assert.equal(verifyDataRoom(proj).verdict, 'BLOCKED');
      assert.ok(auditIacDirectory(proj).notChecked.some((n) => n.file === 'link.yaml' && /symlink/i.test(n.reason)));
      assert.ok(scanIacDirectory(proj).skipped.some((s) => s.path === 'link.yaml' && /symlink/i.test(s.reason)));
      fs.symlinkSync(sibFile, path.join(proj, 'esc.php'));
      assert.ok(auditWordPressPluginDiff(proj, proj).inventory.skipped.some((s) => s.path === 'esc.php' && /symlink/i.test(s.reason)));
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});
