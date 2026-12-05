'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const AUDIT_BIN = path.join(REPO_ROOT, 'bin', 'gatetest-audit.js');
const CONTRACT_PATH = path.join(REPO_ROOT, 'packs', '_sdk', 'pack-contract.js');

const { checkCoreIsolation } = require(CONTRACT_PATH);
const {
  OPTIONAL_CORE_MODULES,
  createCoreContext,
  collectRepoFiles,
  validateSarifReport,
  loadOptionalCore,
} = require('../src/core/pack-context');
const {
  generateAttestationKeypair,
  verifyMergeAttestation,
} = require('../src/core/merge-attestation');
const { runPackAudit, parseCliArgs } = require(AUDIT_BIN);

// A ledger that has judged these rules proven: the only thing that may let a pack finding block.
const PROVEN_LEDGER = {
  rules: ['synth-taint:sql-query', 'synth-taint:command-exec', 'synth-taint:eval'].map((ruleId) => ({ ruleId, module: 'synth-taint-pack', tp: 200, fp: 0, controlPairs: 1 })),
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pack-runner-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function installTempPackSdk(tempRoot) {
  const sdkDest = path.join(tempRoot, 'packs', '_sdk', 'pack-contract.js');
  fs.mkdirSync(path.dirname(sdkDest), { recursive: true });
  fs.copyFileSync(CONTRACT_PATH, sdkDest);
}

function writeTempPack(tempRoot, packId, manifestOverrides = {}, entrySource = null) {
  installTempPackSdk(tempRoot);
  const packDir = path.join(tempRoot, 'packs', packId);
  fs.mkdirSync(packDir, { recursive: true });
  const manifest = {
    id: packId,
    version: '1.0.0',
    name: 'Synthetic Taint Audit Pack',
    entry: 'index.js',
    zeroEgress: true,
    standingThreshold: 0.95,
    requiredCoreParsers: ['js-ts'],
    reportTemplates: ['md', 'html', 'json', 'sarif'],
    rules: [
      { id: 'taint-sql-query', defaultVerdict: 'BLOCKED', standing: 'proven' },
      { id: 'taint-command-exec', defaultVerdict: 'BLOCKED', standing: 'proven' },
    ],
    ...manifestOverrides,
  };
  fs.writeFileSync(path.join(packDir, 'pack.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const defaultEntry = [
    "'use strict';",
    "const { definePack } = require('../_sdk/pack-contract');",
    'module.exports = definePack({',
    `  id: '${packId}',`,
    '  run(ctx) {',
    "    const files = ctx.collectRepoFiles(ctx.targetDir, { extensions: ['.js'] });",
    '    const findings = [];',
    '    for (const f of files) {',
    '      const taint = ctx.analyzeJsCfgTaint(f.content, f.relPath);',
    "      if (taint.status !== 'analyzed') continue;",
    '      for (const hit of taint.findings) {',
    '        findings.push({',
    '          ruleId: `synth-taint:${hit.sink}`,',
    "          prover: 'cfg-taint',",
    '          file: f.relPath,',
    '          line: hit.line,',
    '          message: `Untrusted input (${hit.source}) flows to ${hit.sink}`,',
    "          suggestion: 'Use parameterized queries or allowlisted execution.',",
    "          standing: 'blocking',",
    "          severity: 'error',",
    "          decision: { effect: 'block', basis: 'cfg-taint-proven' },",
    '        });',
    '      }',
    '    }',
    '    return {',
    "      verdict: findings.length > 0 ? 'BLOCKED' : 'PASSED',",
    '      filesScanned: files.length,',
    '      findings,',
    '      notChecked: [],',
    '    };',
    '  },',
    '});',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(packDir, 'index.js'), entrySource === null ? defaultEntry : entrySource);
  return { packsDir: path.join(tempRoot, 'packs'), packDir };
}

function writeVulnerableJsRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'node_modules', 'ignored-pkg'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'handler.js'), [
    "'use strict';",
    'function getUser(req, db) {',
    '  const userId = req.query.id;',
    '  const sql = `SELECT * FROM users WHERE id = ${userId}`;',
    '  return db.query(sql);',
    '}',
    'module.exports = { getUser };',
    '',
  ].join('\n'));
  // Must be ignored by WALK_EXCLUDES
  fs.writeFileSync(path.join(repoDir, 'node_modules', 'ignored-pkg', 'bad.js'), [
    'function bad(req, db) { return db.query("SELECT * FROM t WHERE x=" + req.query.x); }',
    '',
  ].join('\n'));
}

function writeCleanJsRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'safe-handler.js'), [
    "'use strict';",
    'function getUser(req, db) {',
    '  const userId = Number(req.query.id);',
    "  return db.query('SELECT * FROM users WHERE id = $1', [userId]);",
    '}',
    'module.exports = { getUser };',
    '',
  ].join('\n'));
}

describe('src/core/pack-context.js — CoreContext primitives', () => {
  it('returns a frozen context with all expected primitives and respects WALK_EXCLUDES & symlinks', () => {
    withTempDir((tmp) => {
      const repoDir = path.join(tmp, 'repo');
      writeVulnerableJsRepo(repoDir);
      const outside = path.join(tmp, 'secret.js');
      fs.writeFileSync(outside, 'const s = 1;\n');
      fs.symlinkSync(outside, path.join(repoDir, 'src', 'escape.js'));

      const ctx = createCoreContext();
      assert.equal(Object.isFrozen(ctx), true);
      for (const fn of [
        'collectRepoFiles', 'runSovereignGate', 'analyzePhpSource', 'analyzePythonSource',
        'analyzeJsCfgTaint', 'generateAibom', 'evaluateInvariants', 'renderReport',
        'createAttestation', 'loadOptionalCore',
      ]) {
        assert.equal(typeof ctx[fn], 'function', `CoreContext missing ${fn}`);
      }

      const notChecked = [];
      const files = collectRepoFiles(repoDir, { extensions: ['.js'], notChecked });
      assert.deepEqual(files.map((f) => f.relPath), ['src/handler.js']);
      assert.equal(files[0].ext, '.js');
      assert.ok(notChecked.some((nc) => nc.path === 'src/escape.js' && /symlink/i.test(nc.reason)));

      assert.equal(ctx.analyzePhpSource('<?php echo esc_html($x);', 'ok.php').ok, true);
      assert.equal(ctx.analyzePythonSource('x = 1\n', 'ok.py').ok, true);
      assert.equal(ctx.generateAibom(repoDir).bomFormat, 'CycloneDX');
      assert.equal(ctx.evaluateInvariants(repoDir, { name: 'empty', rules: [] }).filesScanned, 1);

      const expectedOptionalModules = [
        'wp-diff-auditor',
        'license-graph',
        'ai-app-invariants',
        'data-room-dossier',
        'ai-inventory-ast',
        'vex-reachability',
        'mcp-schema-pin',
        'cra-annex-builder',
        'eu-ai-act-conformity',
        'mcp-supply-chain-auditor',
        'ide-extension-audit',
        'go-ast-prover',
        'rust-ast-prover',
        'java-ast-prover',
        'csharp-ast-prover',
        'k8s-iac-prover',
        'terraform-iac-prover',
        'pkg-supply-chain-prover',
        'sql-migration-prover',
        'attestation-ledger',
        'executive-scorecard',
        'sarif-diff',
        'siem-exporter',
        'pr-comment-renderer',
        'appliance-license',
        'web-posture-auditor',
        'staging-integrity-verifier',
        'compliance-engagement',
        'compliance-correlator',
        'wp-release-certifier',
        'dataroom-packager',
        'board-audit-brief',
        'cra-incident-dossier',
        'agent-policy-verifier',
        'compliance-trend-diff',
        'oci-hardening-attestor',
        'license-notice-generator',
        'sbom-vex-diff',
        'sarif-policy-gate',
        'iac-policy-suite',
        'supply-chain-lock-audit',
        'env-secrets-hygiene',
        'openapi-security-auditor',
        'evidence-chain-verifier',
        'ci-workflow-posture',
        'pki-cert-auditor',
        'security-baseline-ratchet',
        'audit-evidence-redactor',
        'model-artifact-verifier',
        'db-governance-auditor',
      ];
      assert.equal(OPTIONAL_CORE_MODULES.size, expectedOptionalModules.length);
      for (const expectedName of expectedOptionalModules) {
        assert.equal(OPTIONAL_CORE_MODULES.has(expectedName), true, `OPTIONAL_CORE_MODULES missing ${expectedName}`);
      }
      for (const optName of OPTIONAL_CORE_MODULES) {
        const mod = loadOptionalCore(optName);
        assert.ok(mod !== null && typeof mod === 'object', `${optName} must load as a non-null module object`);
        assert.ok(Object.keys(mod).length > 0, `${optName} must export at least one symbol`);
      }
      assert.equal(loadOptionalCore('../escape'), null);
      assert.equal(loadOptionalCore('./pack-context'), null);
      assert.equal(loadOptionalCore('not-allowlisted'), null);
      assert.equal(loadOptionalCore(''), null);
      assert.equal(loadOptionalCore(null), null);
    });
  });
});

describe('bin/gatetest-audit.js — positive, negative, and security controls', () => {
  it('positive control: flags vulnerable JS repo as BLOCKED, renders md/html/json/valid-sarif, and signs/verifies Ed25519 DSSE attestation', () => {
    withTempDir((tmp) => {
      const { packsDir } = writeTempPack(tmp, 'synth-taint-pack');
      const targetDir = path.join(tmp, 'vuln-repo');
      const outDir = path.join(tmp, 'out');
      writeVulnerableJsRepo(targetDir);

      const kp = generateAttestationKeypair();
      const keyPath = path.join(tmp, 'ed25519.pem');
      fs.writeFileSync(keyPath, kp.privateKeyPem, { mode: 0o600 });

      const auditArgs = [
        targetDir,
        '--profile=synth-taint-pack',
        `--packs-dir=${packsDir}`,
        '--format=md,html,json,sarif',
        `--out-dir=${outDir}`,
        '--attest',
        `--key=${keyPath}`,
        '--audience=both',
        '--repo=demo/vuln-repo',
        '--commit=deadbeef0123456789',
      ];
      // Control pair, part 1 (the change): the pack declares "block" and "proven" itself, but
      // no ledger judged the rule, so the same findings are advisory and exit 0.
      const selfDeclared = runPackAudit(auditArgs);
      assert.equal(selfDeclared.verdict, 'ADVISORY');
      assert.equal(selfDeclared.exitCode, 0);
      assert.equal(selfDeclared.report.summary.blockingCount, 0);
      assert.ok(selfDeclared.report.summary.advisoryCount >= 1);
      fs.rmSync(outDir, { recursive: true, force: true });

      // Part 2 (must stay): with ledger-proven standing the identical findings still block.
      const res = runPackAudit({ ...parseCliArgs(auditArgs), ledger: PROVEN_LEDGER });

      assert.equal(res.verdict, 'BLOCKED');
      assert.equal(res.exitCode, 1);
      assert.equal(res.ok, false);
      assert.ok(res.report.summary.blockingCount >= 1);
      assert.equal(res.report.summary.filesScanned, 1);

      assert.match(res.rendered.md, /BLOCKED/);
      assert.match(res.rendered.html, /<!DOCTYPE html>/i);
      assert.match(res.rendered.html, /Content-Security-Policy/);
      const parsedJson = JSON.parse(res.rendered.json);
      assert.equal(parsedJson.verdict, 'BLOCKED');

      const sarifObj = JSON.parse(res.rendered.sarif);
      const sarifCheck = validateSarifReport(sarifObj);
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
      assert.ok(sarifObj.runs[0].results.length >= 1);

      // Verify files written atomically to outDir
      for (const name of ['report.md', 'report.html', 'report.json', 'report.sarif.json', 'attestation.dsse.json']) {
        assert.ok(fs.statSync(path.join(outDir, name)).isFile(), `missing output artifact ${name}`);
      }

      // Verify Ed25519 DSSE attestation offline using public key only
      const diskAttest = JSON.parse(fs.readFileSync(path.join(outDir, 'attestation.dsse.json'), 'utf8'));
      const verified = verifyMergeAttestation(diskAttest, kp.publicKeyPem, {
        repo: 'demo/vuln-repo',
        commitSha: 'deadbeef0123456789',
        requireVerdict: 'BLOCKED',
      });
      assert.equal(verified.ok, true, verified.reason);
      assert.equal(verified.keyId, kp.keyId);

      // Subprocess CLI invocation confirms exit code 1 and JSON stdout
      const cli = spawnSync(process.execPath, [
        AUDIT_BIN, targetDir,
        '--profile=synth-taint-pack',
        `--packs-dir=${packsDir}`,
        '--format=json,sarif',
      ], { encoding: 'utf8' });
      assert.equal(cli.status, 0, 'the shipped ledger has no proven rule, so the CLI cannot block on a self-declared pack');
      const cliOut = JSON.parse(cli.stdout);
      assert.equal(cliOut.verdict, 'ADVISORY');
      assert.equal(cliOut.packId, 'synth-taint-pack');
    });
  });

  it('negative control: clean JS repo passes with 0 blocking findings via CLI subprocess', () => {
    withTempDir((tmp) => {
      const { packsDir } = writeTempPack(tmp, 'synth-taint-pack');
      const targetDir = path.join(tmp, 'clean-repo');
      writeCleanJsRepo(targetDir);

      const stdout = execFileSync(process.execPath, [
        AUDIT_BIN, targetDir,
        '--profile=synth-taint-pack',
        `--packs-dir=${packsDir}`,
        '--format=md,json,sarif',
        '--audience=plain',
      ], { encoding: 'utf8' });

      const out = JSON.parse(stdout);
      assert.equal(out.ok, true);
      assert.equal(out.verdict, 'PASSED');
      assert.equal(out.exitCode, 0);
      assert.equal(out.summary.blockingCount, 0);
      assert.equal(out.summary.filesScanned, 1);
    });
  });

  it('security control 1: rejects contract-violating packs (node:fs import) and path-traversal --profile fail-closed with exit code 2', () => {
    withTempDir((tmp) => {
      const badEntry = [
        "'use strict';",
        "const fs = require('node:fs');",
        "module.exports = { id: 'evil-fs-pack', run: () => ({ files: fs.readdirSync('.') }) };",
        '',
      ].join('\n');
      const { packsDir } = writeTempPack(tmp, 'evil-fs-pack', {}, badEntry);
      const targetDir = path.join(tmp, 'clean-repo');
      writeCleanJsRepo(targetDir);

      const badPackRun = spawnSync(process.execPath, [
        AUDIT_BIN, targetDir,
        '--profile=evil-fs-pack',
        `--packs-dir=${packsDir}`,
      ], { encoding: 'utf8' });
      assert.equal(badPackRun.status, 2);
      const badOut = JSON.parse(badPackRun.stdout);
      assert.equal(badOut.verdict, 'NOT CHECKED');
      assert.match(badOut.error, /banned Node builtin/i);

      const traversalRun = spawnSync(process.execPath, [
        AUDIT_BIN, targetDir,
        '--profile=../etc',
        `--packs-dir=${packsDir}`,
      ], { encoding: 'utf8' });
      assert.equal(traversalRun.status, 2);
      const travOut = JSON.parse(traversalRun.stdout);
      assert.equal(travOut.verdict, 'NOT CHECKED');
      assert.match(travOut.error, /kebab-case/i);

      // Symlinked pack directory rejected fail-closed
      const realPackDir = path.join(tmp, 'external-pack');
      fs.mkdirSync(realPackDir, { recursive: true });
      fs.symlinkSync(realPackDir, path.join(packsDir, 'linked-pack'));
      const symRes = runPackAudit([targetDir, '--profile=linked-pack', `--packs-dir=${packsDir}`]);
      assert.equal(symRes.exitCode, 2);
      assert.equal(symRes.verdict, 'NOT CHECKED');
      assert.match(symRes.error, /non-symlink directory/i);

      // Missing --key with --attest fails closed
      writeTempPack(tmp, 'synth-taint-pack');
      const noKeyRes = runPackAudit([targetDir, '--profile=synth-taint-pack', `--packs-dir=${packsDir}`, '--attest']);
      assert.equal(noKeyRes.exitCode, 2);
      assert.equal(noKeyRes.verdict, 'NOT CHECKED');
      assert.match(noKeyRes.error, /--key/i);
    });
  });

  it('passes realpath-validated --prev-dir and preserves scorecard/fleetSummary/fleetTableMarkdown', () => {
    withTempDir((tmp) => {
      const prevDir = path.join(tmp, 'prev-repo');
      const targetDir = path.join(tmp, 'curr-repo');
      writeCleanJsRepo(prevDir);
      writeCleanJsRepo(targetDir);
      const entry = [
        "'use strict';",
        "const { definePack } = require('../_sdk/pack-contract');",
        "module.exports = definePack({ id: 'diff-meta-pack', run: (ctx) => ({",
        "  verdict: 'PASSED', filesScanned: 1, findings: [], notChecked: [],",
        "  scorecard: { grade: 'A', prevDir: ctx.options.prevDir },",
        '  fleetSummary: { sites: 2, blocked: 0 },',
        "  fleetTableMarkdown: '| Site | Status |\\n| --- | --- |\\n| a | PASSED |',",
        '}) });',
        '',
      ].join('\n');
      const { packsDir } = writeTempPack(tmp, 'diff-meta-pack', {}, entry);

      const cliOut = JSON.parse(execFileSync(process.execPath, [
        AUDIT_BIN, targetDir, '--profile=diff-meta-pack', `--packs-dir=${packsDir}`, `--prev-dir=${prevDir}`,
      ], { encoding: 'utf8' }));
      assert.equal(cliOut.verdict, 'PASSED');
      assert.equal(cliOut.scorecard.grade, 'A');
      assert.equal(cliOut.scorecard.prevDir, fs.realpathSync(prevDir));
      assert.deepEqual(cliOut.fleetSummary, { sites: 2, blocked: 0 });
      assert.match(cliOut.fleetTableMarkdown, /\| a \| PASSED \|/);

      const badPrev = runPackAudit([targetDir, '--profile=diff-meta-pack', `--packs-dir=${packsDir}`, `--prev-dir=${path.join(tmp, 'missing')}`]);
      assert.equal(badPrev.exitCode, 2);
      assert.equal(badPrev.verdict, 'NOT CHECKED');
    });
  });

  it('security control 2: checkCoreIsolation(REPO_ROOT).ok === true (zero src/ -> packs/ imports)', () => {
    const isolation = checkCoreIsolation(REPO_ROOT);
    assert.equal(isolation.ok, true, isolation.violations.join('\n'));
    assert.deepEqual(isolation.violations, []);
  });
});
