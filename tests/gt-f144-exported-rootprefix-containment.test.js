'use strict';

/**
 * [GT-F.144] Control-pair regression tests for exported API-boundary rootPrefix containment
 * across all 9 hardened src/core/ file-reading functions:
 *  - safeReadFile(filePath, allowedRootPrefix) in src/core/audit-evidence-redactor.js
 *  - readRegularFileNoFollow(filePath, maxBytes, rootPrefix) in 8 compliance/governance auditors
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');
const auditEvidenceRedactor = require('../src/core/audit-evidence-redactor');
const dbGovernanceAuditor = require('../src/core/db-governance-auditor');
const doraIctAudit = require('../src/core/dora-ict-audit');
const euAiActAudit = require('../src/core/eu-ai-act-audit');
const hipaaSafeguardsAudit = require('../src/core/hipaa-safeguards-audit');
const iso27001AnnexAAudit = require('../src/core/iso27001-annex-a-audit');
const nistSsdfAudit = require('../src/core/nist-ssdf-audit');
const pciDssV4Audit = require('../src/core/pci-dss-v4-audit');
const soc2Evidence = require('../src/core/soc2-evidence');

const ROOT = path.resolve(__dirname, '..');

const TARGETS = [
  {
    file: 'src/core/audit-evidence-redactor.js',
    kind: 'redactor',
    invoke: (filePath, rootPrefix) => auditEvidenceRedactor.safeReadFile(filePath, rootPrefix),
    extractText: (res) => res.text,
  },
  {
    file: 'src/core/db-governance-auditor.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => dbGovernanceAuditor.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
  {
    file: 'src/core/dora-ict-audit.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => doraIctAudit.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
  {
    file: 'src/core/eu-ai-act-audit.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => euAiActAudit.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
  {
    file: 'src/core/hipaa-safeguards-audit.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => hipaaSafeguardsAudit.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
  {
    file: 'src/core/iso27001-annex-a-audit.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => iso27001AnnexAAudit.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
  {
    file: 'src/core/nist-ssdf-audit.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => nistSsdfAudit.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
  {
    file: 'src/core/pci-dss-v4-audit.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => pciDssV4Audit.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
  {
    file: 'src/core/soc2-evidence.js',
    kind: 'auditor',
    invoke: (filePath, rootPrefix) => soc2Evidence.readRegularFileNoFollow(filePath, 65536, rootPrefix),
    extractText: (res) => res.content,
  },
];

describe('GT-F.144 exported rootPrefix containment across all 9 src/core API boundaries', () => {
  let rawBase;
  let realBase;
  let symBase;
  let projRaw;
  let projReal;
  let projViaSym;
  let evilRaw;
  let evilReal;
  let legitFileRaw;
  let legitFileReal;
  let legitNestedRaw;
  let legitFileViaSym;
  let evilFileRaw;
  let evilFileReal;
  let escapeLeafSym;
  let escapeDirSymFile;
  let innerDirSymFile;

  const LEGIT_BODY = '{"contained":true}\n';
  const NESTED_BODY = '{"nested":true}\n';
  const EVIL_BODY = '{"secret":"sibling-escape"}\n';

  before(() => {
    rawBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f144-bounds-'));
    realBase = fs.realpathSync(rawBase);
    symBase = path.join(realBase, 'sym-alias');
    const actualRoot = path.join(realBase, 'real-root');
    fs.mkdirSync(actualRoot, { recursive: true });
    fs.symlinkSync(actualRoot, symBase);

    projRaw = path.join(rawBase, 'real-root', 'proj');
    projReal = path.join(actualRoot, 'proj');
    projViaSym = path.join(symBase, 'proj');
    evilRaw = path.join(rawBase, 'real-root', 'proj-evil');
    evilReal = path.join(actualRoot, 'proj-evil');

    fs.mkdirSync(path.join(projReal, 'nested'), { recursive: true });
    fs.mkdirSync(evilReal, { recursive: true });

    legitFileRaw = path.join(projRaw, 'file.json');
    legitFileReal = path.join(projReal, 'file.json');
    legitNestedRaw = path.join(projRaw, 'nested', 'file.json');
    legitFileViaSym = path.join(projViaSym, 'file.json');
    evilFileRaw = path.join(evilRaw, 'file.json');
    evilFileReal = path.join(evilReal, 'file.json');

    fs.writeFileSync(legitFileReal, LEGIT_BODY, 'utf8');
    fs.writeFileSync(path.join(projReal, 'nested', 'file.json'), NESTED_BODY, 'utf8');
    fs.writeFileSync(evilFileReal, EVIL_BODY, 'utf8');

    escapeLeafSym = path.join(projReal, 'escape.json');
    fs.symlinkSync(path.join('..', 'proj-evil', 'file.json'), escapeLeafSym);

    const escapeDirSym = path.join(projReal, 'dir-escape');
    fs.symlinkSync(path.join('..', 'proj-evil'), escapeDirSym);
    escapeDirSymFile = path.join(escapeDirSym, 'file.json');

    const innerDirSym = path.join(projReal, 'inner-link');
    fs.symlinkSync(path.join('.', 'nested'), innerDirSym);
    innerDirSymFile = path.join(innerDirSym, 'file.json');
  });

  after(() => {
    fs.rmSync(rawBase, { recursive: true, force: true });
  });

  for (const target of TARGETS) {
    describe(target.file, () => {
      it('rejects sibling directory bypass when rootPrefix lacks trailing path.sep', () => {
        const resRaw = target.invoke(evilFileRaw, projRaw);
        assert.equal(resRaw.ok, false);
        assert.equal(resRaw.reason, 'path-escape-refused');
        if (target.kind === 'auditor') assert.equal(resRaw.code, 'EACCES');

        const resReal = target.invoke(evilFileReal, projReal);
        assert.equal(resReal.ok, false);
        assert.equal(resReal.reason, 'path-escape-refused');
        if (target.kind === 'auditor') assert.equal(resReal.code, 'EACCES');
      });

      it('accepts legitimate contained files with or without trailing sep and via symlinked ancestor', () => {
        for (const [fileArg, rootArg, expectedBody] of [
          [legitFileReal, projReal, LEGIT_BODY],
          [legitFileReal, `${projReal}${path.sep}`, LEGIT_BODY],
          [legitFileRaw, projRaw, LEGIT_BODY],
          [legitFileRaw, `${projRaw}${path.sep}`, LEGIT_BODY],
          [legitNestedRaw, projRaw, NESTED_BODY],
          [legitFileViaSym, projViaSym, LEGIT_BODY],
          [legitFileViaSym, `${projViaSym}${path.sep}`, LEGIT_BODY],
          [legitFileReal, projViaSym, LEGIT_BODY],
        ]) {
          const res = target.invoke(fileArg, rootArg);
          assert.equal(res.ok, true, `expected ok:true for file=${fileArg} root=${rootArg}, got ${JSON.stringify(res)}`);
          assert.equal(target.extractText(res), expectedBody);
        }
      });

      it('rejects escaping leaf symlink, escaping directory symlink, and invalid roots', () => {
        const leafRes = target.invoke(escapeLeafSym, projReal);
        assert.equal(leafRes.ok, false);
        assert.equal(leafRes.reason, 'symlink-refused');

        const dirEscapeRes = target.invoke(escapeDirSymFile, projReal);
        assert.equal(dirEscapeRes.ok, false);
        assert.equal(dirEscapeRes.reason, 'path-escape-refused');

        if (target.kind === 'auditor') {
          const innerSymRes = target.invoke(innerDirSymFile, projReal);
          assert.equal(innerSymRes.ok, false);
          assert.equal(innerSymRes.reason, 'symlink-refused');
        }

        const missingRootRes = target.invoke(legitFileReal, path.join(realBase, 'no-such-root'));
        assert.equal(missingRootRes.ok, false);
        assert.equal(missingRootRes.reason, 'path-escape-refused');

        const nulRootRes = target.invoke(legitFileReal, `${projReal}\0`);
        assert.equal(nulRootRes.ok, false);
        assert.equal(nulRootRes.reason, 'path-escape-refused');
      });
    });
  }

  it('path-prefix-allowlist reports 0 findings (unparsed=0) across all 9 files while catching unhardened control', () => {
    const vulnerable = [
      "const fs = require('node:fs');",
      'function bad(p, rootPrefix) {',
      '  const real = fs.realpathSync(p);',
      '  if (!real.startsWith(rootPrefix)) return false;',
      '  return true;',
      '}',
    ].join('\n');
    const pos = analyzePathPrefixAllowlist(vulnerable, { filePath: 'control-vuln.js' });
    assert.equal(pos.unparsed, false);
    assert.equal(pos.findings.length, 1);
    assert.equal(pos.findings[0].kind, 'sibling-prefix-bypass');

    for (const target of TARGETS) {
      const full = path.join(ROOT, target.file);
      const res = analyzePathPrefixAllowlist(fs.readFileSync(full, 'utf8'), { filePath: target.file });
      assert.equal(res.checked, true, `${target.file} must be checked`);
      assert.equal(res.unparsed, false, `${target.file} must not be unparsed`);
      assert.equal(res.status, 'passed', `${target.file} must pass path-prefix-allowlist`);
      assert.deepEqual(res.findings, [], `${target.file} must have 0 path-prefix-allowlist findings`);
    }
  });
});
