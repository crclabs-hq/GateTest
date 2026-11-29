'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONTRACT_PATH = path.resolve(__dirname, '..', 'packs', '_sdk', 'pack-contract.js');
const ENFORCER = path.resolve(__dirname, '..', 'scripts', 'enforce-goal-guardrails.mjs');

const {
  MAX_PACK_LOC,
  MAX_SOURCE_LINE_LENGTH,
  MIN_STANDING_THRESHOLD,
  ALLOWED_CORE_PARSERS,
  ALLOWED_REPORT_FORMATS,
  validateManifest,
  validatePackDirectory,
  validateAllPacks,
  checkCoreIsolation,
  definePack,
  loadValidatedPack,
} = require(CONTRACT_PATH);

const git = (cwd, args) => execFileSync(
  'git',
  ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pack-contract-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeManifest(overrides = {}) {
  return {
    id: 'demo-pack',
    version: '1.0.0',
    name: 'Demo Verification Pack',
    entry: 'index.js',
    zeroEgress: true,
    standingThreshold: 0.95,
    requiredCoreParsers: ['js-ts'],
    reportTemplates: ['json', 'md'],
    rules: [
      { id: 'demo-rule', defaultVerdict: 'ADVISORY', standing: 'experimental' },
    ],
    ...overrides,
  };
}

function writeMinimalPack(repoRoot, packId = 'demo-pack', manifestOverrides = {}, entrySource = null) {
  const packDir = path.join(repoRoot, 'packs', packId);
  fs.mkdirSync(packDir, { recursive: true });
  const manifest = makeManifest({ id: packId, ...manifestOverrides });
  fs.writeFileSync(path.join(packDir, 'pack.json'), JSON.stringify(manifest, null, 2) + '\n');
  const defaultEntry = [
    "'use strict';",
    "const path = require('node:path');",
    "const crypto = require('node:crypto');",
    "const { definePack } = require('../_sdk/pack-contract');",
    'module.exports = definePack({',
    `  id: '${packId}',`,
    '  run(ctx) {',
    "    const digest = crypto.createHash('sha256').update(path.basename(ctx.target || 'ok')).digest('hex').slice(0, 8);",
    '    return { ok: true, parserCount: Object.keys(ctx.parsers || {}).length, digest };',
    '  },',
    '});',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(packDir, 'index.js'), entrySource === null ? defaultEntry : entrySource);
  return packDir;
}

function installSdk(repoRoot) {
  const sdkDest = path.join(repoRoot, 'packs', '_sdk', 'pack-contract.js');
  fs.mkdirSync(path.dirname(sdkDest), { recursive: true });
  fs.copyFileSync(CONTRACT_PATH, sdkDest);
}

function writeProof(dir, commitSha) {
  const artDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  const sourceNames = [
    'wave1-3-external-proof.json',
    'precision-proof.json',
    'sovereign-calibration-proof.json',
    'unseen-repo-pilot-proof.json',
    'cve-harvest-scorecard.json',
  ];
  const sourceArtifacts = sourceNames.map((name) => {
    const full = path.join(artDir, name);
    const body = JSON.stringify({ fixture: name }) + '\n';
    fs.writeFileSync(full, body);
    return { path: `artifacts/${name}`, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  });
  const proofPath = path.join(artDir, 'goal-proof.json');
  fs.writeFileSync(proofPath, JSON.stringify({
    schemaVersion: '2.0.0',
    commitSha,
    generatedAt: new Date().toISOString(),
    sourceArtifacts,
    externalOracles: [{ tool: 'adversarial-probe:crypto', command: 'node scripts/adversarial-probes.mjs --probe=crypto', exitCode: 0, durationMs: 5, metrics: { ok: true } }],
    precisionBenchmark: { blockingTotal: 10, truePositives: 10, falsePositives: 0, acceptable: 0, falsePositiveRate: 0, deafScannerDetected: false },
    cveRecall: {
      total: 20, trueCatch: 11, blindSpot: 9, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.55,
      train: { total: 15, trueCatch: 9, blindSpot: 6, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.6 },
      holdout: { total: 5, trueCatch: 2, blindSpot: 3, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.4 },
      ecosystems: {
        wordpress: { total: 10, trueCatch: 6, blindSpot: 4, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.6 },
        npm: { total: 10, trueCatch: 5, blindSpot: 5, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.5 },
      },
      crashes: 0, p95Ms: 1.5,
    },
    phase2Gates: { gapA_cveRecall: true, gapB_nonVacuousBlocking: true, gapC_canonicalGoalProof: true, waveAPacksVerified: false, allPassed: true },
    allPassed: true,
  }, null, 2) + '\n');
}

function withGitRepo(includeSdk, setupBranchFn, testFn) {
  return withTempDir((dir) => {
    git(dir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Fixture\n');
    if (includeSdk) installSdk(dir);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'chore: base']);
    git(dir, ['checkout', '-q', '-b', 'feat/pack-probe']);
    setupBranchFn(dir);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'feat: pack change']);
    writeProof(dir, git(dir, ['rev-parse', 'HEAD']));
    const res = spawnSync(process.execPath, [ENFORCER, '--mode=local', '--base=main', `--cwd=${dir}`], { encoding: 'utf8' });
    testFn(res, dir);
  });
}

describe('packs/_sdk/pack-contract.js — constants & valid control', () => {
  it('exports locked contract constants', () => {
    assert.equal(MAX_PACK_LOC, 1500);
    assert.equal(MAX_SOURCE_LINE_LENGTH, 240);
    assert.equal(MIN_STANDING_THRESHOLD, 0.95);
    assert.ok(ALLOWED_CORE_PARSERS.has('js-ts') && ALLOWED_CORE_PARSERS.has('php') && ALLOWED_CORE_PARSERS.has('cyclonedx'));
    assert.ok(ALLOWED_REPORT_FORMATS.has('sarif') && ALLOWED_REPORT_FORMATS.has('cyclonedx'));
  });

  it('accepts a valid minimal pack across validatePackDirectory, validateAllPacks, and loadValidatedPack', () => {
    withTempDir((repo) => {
      installSdk(repo);
      const packDir = writeMinimalPack(repo, 'demo-pack', {
        rules: [
          { id: 'advisory-rule', defaultVerdict: 'ADVISORY', standing: 'experimental' },
          { id: 'proven-blocker', defaultVerdict: 'BLOCKED', standing: 'proven' },
        ],
      });
      fs.writeFileSync(path.join(packDir, 'helper.js'), "'use strict';\nconst url = require('node:url');\nmodule.exports = (u) => url.pathToFileURL(u).href;\n");
      const dirAudit = validatePackDirectory(packDir);
      assert.equal(dirAudit.ok, true, dirAudit.violations.join('\n'));
      assert.equal(dirAudit.packId, 'demo-pack');
      assert.ok(dirAudit.loc > 0 && dirAudit.loc <= MAX_PACK_LOC);

      const allAudit = validateAllPacks(repo);
      assert.equal(allAudit.ok, true, allAudit.violations.join('\n'));
      assert.equal(allAudit.packs.length, 1);

      const loaded = loadValidatedPack(packDir, { parsers: { 'js-ts': true } });
      assert.equal(loaded.id, 'demo-pack');
      const out = loaded.run({ target: 'src/app.js' });
      assert.equal(out.ok, true);
      assert.equal(out.parserCount, 1);
      assert.equal(out.digest.length, 8);
    });
  });

  it('definePack rejects malformed definitions', () => {
    assert.throws(() => definePack(null), TypeError);
    assert.throws(() => definePack({ id: 'Bad_Id', run: () => {} }), TypeError);
    assert.throws(() => definePack({ id: 'good-id' }), TypeError);
  });
});

describe('packs/_sdk/pack-contract.js — manifest validation rejections', () => {
  it('rejects bad id, mismatched folder id, bad semver, short name, and bad entry', () => {
    withTempDir((repo) => {
      const packDir = writeMinimalPack(repo, 'demo-pack');
      assert.equal(validateManifest(makeManifest({ id: 'Bad_Pack' }), 'Bad_Pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ id: 'other-pack' }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ version: '1.0' }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ name: 'ab' }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ entry: '../escape.js' }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ entry: '/etc/passwd' }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ entry: 'missing.js' }), 'demo-pack', packDir).ok, false);
    });
  });

  it('rejects zeroEgress !== true, low standingThreshold, unsupported parsers/formats, bad rules, and dependencies', () => {
    withTempDir((repo) => {
      const packDir = writeMinimalPack(repo, 'demo-pack');
      assert.equal(validateManifest(makeManifest({ zeroEgress: false }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ standingThreshold: 0.94 }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ standingThreshold: 1.05 }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ requiredCoreParsers: [] }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ requiredCoreParsers: ['cobol'] }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ reportTemplates: [] }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ reportTemplates: ['docx'] }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({
        rules: [
          { id: 'dup-id', defaultVerdict: 'ADVISORY' },
          { id: 'dup-id', defaultVerdict: 'NOT CHECKED' },
        ],
      }), 'demo-pack', packDir).ok, false);
      // Phase 1: manifest standing is documentation only; it neither grants nor is required for BLOCKED
      // (the audit gate blocks only on the measured ledger), so this declaration is valid but grants nothing.
      assert.equal(validateManifest(makeManifest({
        rules: [{ id: 'unproven-block', defaultVerdict: 'BLOCKED', standing: 'advisory' }],
      }), 'demo-pack', packDir).ok, true);
      assert.equal(validateManifest(makeManifest({
        rules: [{ id: 'bad-verdict', defaultVerdict: 'FAIL' }],
      }), 'demo-pack', packDir).ok, false);
      assert.equal(validateManifest(makeManifest({ dependencies: { axios: '^1.0.0' } }), 'demo-pack', packDir).ok, false);
    });
  });
});

describe('packs/_sdk/pack-contract.js — directory & static source guards', () => {
  it('rejects nested package.json, nested node_modules, and symlinks', () => {
    withTempDir((repo) => {
      const p1 = writeMinimalPack(repo, 'has-pkg');
      fs.writeFileSync(path.join(p1, 'package.json'), '{"name":"evil"}\n');
      assert.match(validatePackDirectory(p1).violations.join('\n'), /nested package\.json/i);

      const p2 = writeMinimalPack(repo, 'has-nm');
      fs.mkdirSync(path.join(p2, 'node_modules', 'foo'), { recursive: true });
      assert.match(validatePackDirectory(p2).violations.join('\n'), /nested node_modules/i);

      const p3 = writeMinimalPack(repo, 'has-sym');
      const outside = path.join(repo, 'outside.js');
      fs.writeFileSync(outside, 'module.exports = 1;\n');
      fs.symlinkSync(outside, path.join(p3, 'link.js'));
      assert.match(validatePackDirectory(p3).violations.join('\n'), /symlink/i);
    });
  });

  it('enforces 1,500 effective LOC budget (ignoring comments/blanks) and 240-char anti-minification limit', () => {
    withTempDir((repo) => {
      const okLines = Array.from({ length: 1400 }, (_, i) => `const v${i} = ${i};`).join('\n');
      const commentPad = Array.from({ length: 300 }, (_, i) => `// comment ${i}`).join('\n');
      const okPack = writeMinimalPack(repo, 'loc-ok', {}, `'use strict';\n${commentPad}\n/* block\ncomment */\n${okLines}\nmodule.exports = { id: 'loc-ok', run: () => ({}) };\n`);
      const okAudit = validatePackDirectory(okPack);
      assert.equal(okAudit.ok, true, okAudit.violations.join('\n'));

      const overLines = Array.from({ length: 1505 }, (_, i) => `const x${i} = ${i};`).join('\n');
      const overPack = writeMinimalPack(repo, 'loc-over', {}, `'use strict';\n${overLines}\nmodule.exports = { id: 'loc-over', run: () => ({}) };\n`);
      const overAudit = validatePackDirectory(overPack);
      assert.equal(overAudit.ok, false);
      assert.match(overAudit.violations.join('\n'), /effective LOC/i);

      const minified = `'use strict';\nconst s = '${'a'.repeat(250)}';\nmodule.exports = { id: 'min-pack', run: () => s };\n`;
      const minPack = writeMinimalPack(repo, 'min-pack', {}, minified);
      const minAudit = validatePackDirectory(minPack);
      assert.equal(minAudit.ok, false);
      assert.match(minAudit.violations.join('\n'), /anti-minification/i);
    });
  });

  it('rejects forbidden runtime, egress, dynamic regex, and custom lexer patterns', () => {
    const cases = [
      { id: 'bad-eval', code: `const x = ${'ev' + 'al'}('1+1');`, expect: /dynamic eval/i },
      { id: 'bad-fn', code: `const f = new ${'Fun' + 'ction'}('return 1');`, expect: /dynamic eval/i },
      { id: 'bad-env', code: 'const k = process.env.SECRET;', expect: /process\.env/i },
      { id: 'bad-fetch', code: "const r = fetch('https://example.invalid');", expect: /network egress/i },
      { id: 'bad-xhr', code: 'const r = new XMLHttpRequest();', expect: /network egress/i },
      { id: 'bad-ws', code: "const r = new WebSocket('wss://example.invalid');", expect: /network egress/i },
      { id: 'bad-re', code: "const r = new RegExp('foo');", expect: /RegExp/i },
      { id: 'bad-char', code: "const c = 'a'.charCodeAt(0);", expect: /lexer/i },
      { id: 'bad-cp', code: "const c = 'a'.codePointAt(0);", expect: /lexer/i },
    ];
    withTempDir((repo) => {
      for (const tc of cases) {
        const packDir = writeMinimalPack(repo, tc.id, {}, `'use strict';\n${tc.code}\nmodule.exports = { id: '${tc.id}', run: () => null };\n`);
        const audit = validatePackDirectory(packDir);
        assert.equal(audit.ok, false, `${tc.id} must fail`);
        assert.match(audit.violations.join('\n'), tc.expect, tc.id);
      }
    });
  });

  it('rejects banned Node builtins, banned packages, and disallowed parent imports while allowing SDK imports', () => {
    const badImports = [
      { id: 'imp-fs', spec: 'fs', expect: /banned Node builtin/i },
      { id: 'imp-fsp', spec: 'node:fs/promises', expect: /banned Node builtin/i },
      { id: 'imp-cp', spec: 'child_process', expect: /banned Node builtin/i },
      { id: 'imp-https', spec: 'https', expect: /banned Node builtin/i },
      { id: 'imp-acorn', spec: 'acorn', expect: /banned external\/parser/i },
      { id: 'imp-axios', spec: 'axios', expect: /banned external\/parser/i },
      { id: 'imp-sentry', spec: '@sentry/node', expect: /banned external\/parser/i },
      { id: 'imp-parent', spec: '../../src/core/cfg-taint', expect: /disallowed parent import/i },
    ];
    withTempDir((repo) => {
      for (const tc of badImports) {
        const packDir = writeMinimalPack(repo, tc.id, {}, `'use strict';\nconst x = require('${tc.spec}');\nmodule.exports = { id: '${tc.id}', run: () => x };\n`);
        const audit = validatePackDirectory(packDir);
        assert.equal(audit.ok, false, `${tc.id} must fail`);
        assert.match(audit.violations.join('\n'), tc.expect, tc.id);
      }
      const allowedSrc = [
        "'use strict';",
        "const sdk = require('../_sdk/pack-contract');",
        "const inv = require('../../src/core/invariant-sdk');",
        "const rep = require('../../src/core/report-renderer');",
        "module.exports = { id: 'allow-parent', run: () => ({ sdk, inv, rep }) };",
        '',
      ].join('\n');
      const okPack = writeMinimalPack(repo, 'allow-parent', {}, allowedSrc);
      const okAudit = validatePackDirectory(okPack);
      assert.equal(okAudit.ok, true, okAudit.violations.join('\n'));
    });
  });

  it('checkCoreIsolation rejects src/ files importing from packs/ and passes clean src/', () => {
    withTempDir((repo) => {
      fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'core', 'clean.js'), "'use strict';\nconst path = require('node:path');\nmodule.exports = path.join;\n");
      assert.equal(checkCoreIsolation(repo).ok, true);

      fs.writeFileSync(path.join(repo, 'src', 'core', 'bad.js'), "'use strict';\nconst p = require('../../packs/ai-app-rescue');\nmodule.exports = p;\n");
      const iso = checkCoreIsolation(repo);
      assert.equal(iso.ok, false);
      assert.match(iso.violations.join('\n'), /src\/core\/bad\.js.*packs\//);
    });
  });
});

describe('G15:PACK-CONTRACT end-to-end via scripts/enforce-goal-guardrails.mjs', () => {
  it('passes G15:PACK-CONTRACT for a compliant pack', () => {
    withGitRepo(true, (dir) => {
      writeMinimalPack(dir, 'compliant-pack');
    }, (res) => {
      assert.equal(res.status, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`);
      assert.match(res.stdout, /\[PASS\] G15:PACK-CONTRACT/);
    });
  });

  it('blocks G15:PACK-CONTRACT when a pack imports axios', () => {
    withGitRepo(true, (dir) => {
      writeMinimalPack(dir, 'egress-pack', {}, "'use strict';\nconst axios = require('axios');\nmodule.exports = { id: 'egress-pack', run: () => axios };\n");
    }, (res) => {
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /\[BLOCKED\] G15:PACK-CONTRACT/);
      assert.match(res.stdout, /axios/);
    });
  });

  it('blocks G15:PACK-CONTRACT when a pack exceeds 1,500 effective LOC', () => {
    withGitRepo(true, (dir) => {
      const packDir = writeMinimalPack(dir, 'bloated-pack');
      for (let f = 0; f < 4; f += 1) {
        const chunk = Array.from({ length: 400 }, (_, i) => `const c${f}_${i} = ${i};`).join('\n');
        fs.writeFileSync(path.join(packDir, `part-${f}.js`), `'use strict';\n${chunk}\nmodule.exports = 1;\n`);
      }
    }, (res) => {
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /\[BLOCKED\] G15:PACK-CONTRACT/);
      assert.match(res.stdout, /effective LOC/i);
    });
  });

  it('blocks G15:PACK-CONTRACT when packs/ has user packs but packs/_sdk/pack-contract.js is missing', () => {
    withGitRepo(false, (dir) => {
      writeMinimalPack(dir, 'orphan-pack');
    }, (res) => {
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /\[BLOCKED\] G15:PACK-CONTRACT/);
      assert.match(res.stdout, /pack-contract\.js is missing/);
    });
  });
});
