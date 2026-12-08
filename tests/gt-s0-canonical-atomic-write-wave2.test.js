'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const MIGRATED_FILES = Object.freeze([
  'src/core/compliance-crosswalk.js', 'src/core/cra-incident-dossier.js', 'src/core/evidence-vault-archiver.js',
  'src/core/executive-scorecard.js', 'src/core/nis2-readiness-audit.js', 'src/core/openapi-security-auditor.js',
  'src/core/pki-cert-auditor.js', 'src/core/release-readiness-gate.js', 'src/core/sarif-policy-gate.js',
  'src/core/sbom-ntia-validator.js',
]);

describe('[GT-S.0] Canonical atomic-write Wave 2 (10 core modules)', () => {
  it('enforces anti-accretion and 0 path-prefix-allowlist findings across all 10 modules', () => {
    for (const rel of MIGRATED_FILES) {
      const full = path.join(ROOT, rel); const src = fs.readFileSync(full, 'utf8');
      assert.doesNotMatch(src, /\bfunction\s+(?:writeFileAtomic(?:NoFollow)?|atomicWriteNoFollow)\s*\(/, `${rel} must not declare local atomic-write`);
      assert.match(src, /require\(['"]\.\/atomic-write['"]\)/, `${rel} must import ./atomic-write`);
      const res = analyzePathPrefixAllowlist(src, { filePath: full });
      assert.equal(res.unparsed, false, `${rel} must parse cleanly`);
      assert.deepEqual(res.findings, [], `${rel} must have 0 path-prefix-allowlist findings`);
    }
  });

  it('preserves mode parity and fail-closed symlink/escape rejection across migrated entrypoints', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-aw-w2-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const victim = path.join(dir, 'victim.txt'); const realSub = path.join(dir, 'real-sub'); const symSub = path.join(dir, 'sym-sub');
    fs.writeFileSync(victim, 'KEEP', 'utf8'); fs.mkdirSync(realSub); fs.symlinkSync(realSub, symSub);
    const directWriters = [
      [require('../src/core/compliance-crosswalk').writeFileAtomic, 'cw.json', 0o600, { code: 'ELOOP' }],
      [require('../src/core/nis2-readiness-audit').atomicWriteNoFollow, 'nis2.json', 0o644, /symlink output target/],
      [require('../src/core/openapi-security-auditor').writeFileAtomicNoFollow, 'oa.json', 0o644, { code: 'ELOOP' }],
      [require('../src/core/pki-cert-auditor').atomicWriteNoFollow, 'pki.json', 0o644, { code: 'ELOOP' }],
      [require('../src/core/release-readiness-gate').writeFileAtomicNoFollow, 'rg.json', 0o644, { code: 'ELOOP' }],
      [require('../src/core/sarif-policy-gate').writeFileAtomicNoFollow, 'sg.json', 0o644, (e) => e && e.code === 'SYMLINK_REFUSED' && /O_NOFOLLOW/i.test(e.message)],
      [require('../src/core/sbom-ntia-validator').writeFileAtomicNoFollow, 'sb.json', 0o644, { code: 'ELOOP' }],
    ];
    for (const [fn, name, mode, errCheck] of directWriters) {
      const okFile = path.join(dir, name); const symFile = path.join(dir, `sym-${name}`);
      fn(okFile, 'ok'); assert.equal(fs.statSync(okFile).mode & 0o777, mode, `${name} mode mismatch`);
      fs.symlinkSync(victim, symFile);
      assert.throws(() => fn(symFile, 'bad'), errCheck, `${name} must refuse symlink destination`);
      assert.throws(() => fn(path.join(symSub, name), 'bad'), errCheck, `${name} must refuse symlink parent`);
    }
    const sarif = require('../src/core/sarif-policy-gate');
    assert.throws(() => sarif.writeFileAtomicNoFollow('', 'x'), { code: 'INVALID_PATH' });
    assert.throws(() => sarif.writeFileAtomicNoFollow(realSub, 'x'), { code: 'NOT_REGULAR_FILE' });
    const sbom = require('../src/core/sbom-ntia-validator');
    for (const bad of ['', '   ', 'a\0b', null, 123]) assert.throws(() => sbom.writeFileAtomicNoFollow(bad, 'x'), { code: 'INVALID_PATH' });
    const cra = require('../src/core/cra-incident-dossier');
    const craOut = path.join(dir, 'cra-out'); fs.mkdirSync(craOut); fs.symlinkSync(victim, path.join(craOut, 'cra-article14-dossier.json'));
    assert.throws(() => cra.writeCraIncidentDossier({ dossier: { ok: true }, markdownBrief: '# hi' }, craOut), { code: 'ELOOP' });
    assert.throws(() => cra.writeCraIncidentDossier({ dossier: { ok: true }, markdownBrief: '# hi' }, path.join(symSub, 'cra-nested')), { code: 'ELOOP' });
    assert.equal(fs.existsSync(path.join(realSub, 'cra-nested')), false);
    const sc = require('../src/core/executive-scorecard');
    assert.equal(fs.statSync(sc.writeScorecardBundle(path.join(dir, 'sc-out'), sc.buildFleetScorecard([])).files.json).mode & 0o777, 0o600);
    assert.throws(() => sc.writeScorecardBundle(victim, sc.buildFleetScorecard([])), { code: 'ENOTDIR' });
    assert.throws(() => sc.writeScorecardBundle(path.join(symSub, 'nested'), sc.buildFleetScorecard([])), (e) => e && e.code === 'ELOOP' && /O_NOFOLLOW/i.test(e.message));
    assert.equal(fs.existsSync(path.join(realSub, 'nested')), false);
    const vIn = path.join(dir, 'v-in'); const vOut = path.join(dir, 'v-out'); fs.mkdirSync(vIn); fs.mkdirSync(vOut);
    fs.writeFileSync(path.join(vIn, 'a.txt'), 'audit'); fs.symlinkSync(victim, path.join(vOut, 'vault-index.json'));
    assert.throws(() => require('../src/core/evidence-vault-archiver').sealEvidenceVault({ inDir: vIn, outDir: vOut, now: '2026-12-01T00:00:00Z' }), { code: 'ELOOP' });
    assert.equal(fs.readFileSync(victim, 'utf8'), 'KEEP');
  });
});
