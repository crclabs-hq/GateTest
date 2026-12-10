'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const WAVE2A_FILES = Object.freeze([
  'src/core/db-governance-auditor.js', 'src/core/dora-ict-audit.js',
  'src/core/eu-ai-act-audit.js', 'src/core/hipaa-safeguards-audit.js',
  'src/core/iso27001-annex-a-audit.js', 'src/core/nist-ssdf-audit.js',
  'src/core/pci-dss-v4-audit.js', 'src/core/soc2-evidence.js',
  'src/core/compliance-trend-diff.js', 'src/core/posture-drift-tracker.js',
]);

describe('[GT-S.0] Wave-2A canonical readRegularFileNoFollow delegation', () => {
  it('verifies all 10 modules delegate to safe-fs without O_NOFOLLOW/readSync boilerplate and pass path-prefix-allowlist', () => {
    for (const rel of WAVE2A_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} must import ./safe-fs`);
      assert.equal(/\bfunction\s+(?:readRegularFileNoFollow|openRegularNoFollow)\s*\(/.test(src), false, `${rel} local reader`);
      assert.equal(/\bfs\.(?:readSync|readFileSync)\s*\(/.test(src), false, `${rel} raw readSync/readFileSync`);
      assert.equal(/O_RDONLY\s*\|\s*O_NOFOLLOW/.test(src), false, `${rel} raw O_RDONLY | O_NOFOLLOW`);
      const res = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(res.checked, true, `${rel} checked`);
      assert.equal(res.unparsed, false, `${rel} unparsed`);
      assert.deepEqual(res.findings, [], `${rel} findings`);
    }
  });

  it('preserves fail-closed contracts across all 10 modules (symlink, cap, sibling bypass, falsy rootPrefix, ..-prefixed file)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-w2a-'));
    try {
      const proj = path.join(base, 'proj'); const evil = path.join(base, 'proj-evil');
      fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(evil, { recursive: true });
      const body = '{"ok":true}\n';
      const dotFile = path.join(proj, '..dot.json');
      const evilFile = path.join(evil, 'secret.json');
      const symFile = path.join(proj, 'link.json');
      fs.writeFileSync(dotFile, body, 'utf8');
      fs.writeFileSync(evilFile, '{"secret":1}\n', 'utf8');
      fs.symlinkSync(evilFile, symFile);

      for (const rel of WAVE2A_FILES) {
        const mod = require(path.join(ROOT, rel));
        const ok = mod.readRegularFileNoFollow(dotFile, 1024, proj);
        assert.equal(ok.ok, true, `${rel} contained ..dot.json`);
        assert.equal(typeof ok.content === 'string' ? ok.content : ok.buf.toString('utf8'), body, `${rel} body`);
        if (rel !== 'src/core/compliance-trend-diff.js' && rel !== 'src/core/posture-drift-tracker.js') {
          assert.match(ok.sha256, /^[0-9a-f]{64}$/, `${rel} sha256`);
        }
        assert.equal(mod.readRegularFileNoFollow(dotFile, 4, proj).ok, false, `${rel} maxBytes cap`);
        assert.equal(mod.readRegularFileNoFollow(symFile, 1024, proj).ok, false, `${rel} symlink refused`);
        assert.equal(mod.readRegularFileNoFollow(evilFile, 1024, proj).ok, false, `${rel} sibling bypass refused`);
        for (const badRoot of ['', ' ', false, 0, Number.NaN]) {
          assert.equal(mod.readRegularFileNoFollow(dotFile, 1024, badRoot).ok, false, `${rel} root=${String(badRoot)}`);
        }
        assert.equal(mod.readRegularFileNoFollow(evilFile, 1024, null).ok, true, `${rel} null rootPrefix opt-out`);
      }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});
