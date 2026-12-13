'use strict';

/**
 * GT-F.136 wiring & control-pair tests:
 * - Fail-closed package.json + CI workflow wiring for ui-taste-check.js
 * - Downward-only baseline ratchet (docs/design/ui-taste-baseline.json)
 * - Canonical reference screenshot manifest (docs/design/reference-screenshots.json)
 * - UI agent skill brief (.claude/skills/ui-craft/SKILL.md)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const requiredChecks = require('../scripts/ops/required-checks');
const uiTaste = require('../scripts/ops/ui-taste-check');
const uiVerify = require('../scripts/ops/ui-screenshot-verify');
const { UI_TASTE_RULES } = require('../src/core/ui-taste-rules');

const REPO_ROOT = path.resolve(__dirname, '..');
const MERGE_GATE_SPEC = Object.values(requiredChecks).find((v) => v && typeof v === 'object' && v.workflow);
const CI_PATH = path.join(REPO_ROOT, MERGE_GATE_SPEC.workflow);
const PKG_PATH = path.join(REPO_ROOT, 'package.json');
const TASTE_CLI = path.join(REPO_ROOT, 'scripts', 'ops', 'ui-taste-check.js');
const VERIFY_CLI = path.join(REPO_ROOT, 'scripts', 'ops', 'ui-screenshot-verify.js');
const BASELINE_PATH = path.join(REPO_ROOT, 'docs', 'design', 'ui-taste-baseline.json');
const MANIFEST_PATH = path.join(REPO_ROOT, 'docs', 'design', 'reference-screenshots.json');
const SKILL_DIR = path.join(REPO_ROOT, '.claude', 'skills', 'ui-craft');

function loadYaml(text) {
  let yaml;
  try {
    yaml = require(path.join(REPO_ROOT, 'node_modules', 'js-yaml'));
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') throw err;
    yaml = require('js-yaml');
  }
  return yaml.load(text);
}

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f136-wiring-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runNode(scriptPath, args, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
  let json = null;
  if (res.stdout && res.stdout.trim().startsWith('{')) {
    try { json = JSON.parse(res.stdout); } catch { json = null; }
  }
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function validateUiTasteCiWiring(wf, pkg) {
  const issues = [];
  if (!pkg || !pkg.scripts || typeof pkg.scripts['ui:taste-check'] !== 'string') {
    issues.push('package.json missing scripts["ui:taste-check"]');
  } else {
    const script = pkg.scripts['ui:taste-check'];
    if (!script.includes('scripts/ops/ui-taste-check.js')) issues.push('package.json ui:taste-check does not invoke scripts/ops/ui-taste-check.js');
    if (/\|\|\s*true\b|;\s*true\b|\|\|\s*exit\s+0\b/.test(script)) issues.push('package.json ui:taste-check contains fail-open bypass');
  }
  const steps = wf && wf.jobs && wf.jobs.gate && Array.isArray(wf.jobs.gate.steps) ? wf.jobs.gate.steps : null;
  if (!steps) return [...issues, 'workflow missing jobs.gate.steps'];
  for (const step of steps) {
    if (step && Object.prototype.hasOwnProperty.call(step, 'continue-on-error')) {
      issues.push(`workflow step "${step.name || 'unnamed'}" sets continue-on-error`);
    }
  }
  const laneStep = steps.find((s) => s && typeof s.run === 'string' && s.run.includes('scripts/ci/run-lanes.js') && s.run.includes("--lane 'ui-taste="));
  if (!laneStep) {
    issues.push('workflow missing fail-closed ui-taste lane');
    return issues;
  }
  const match = laneStep.run.match(/--lane 'ui-taste(?:@\d+)?=([^']*)'/);
  if (!match) {
    issues.push('ui-taste lane command could not be parsed');
    return issues;
  }
  const cmd = match[1];
  if (!cmd.includes('scripts/ops/ui-taste-check.js')) issues.push('ui-taste lane does not invoke scripts/ops/ui-taste-check.js');
  if (/\|\|\s*true\b|;\s*true\b|\|\|\s*exit\s+0\b/.test(cmd)) issues.push('ui-taste lane contains fail-open bypass');
  return issues;
}

function makeBaseline(target, maxByFile) {
  const maxByRule = Object.fromEntries(UI_TASTE_RULES.map((r) => [r.id, 0]));
  let maxTotalFindings = 0;
  for (const ruleCounts of Object.values(maxByFile)) {
    for (const [ruleId, count] of Object.entries(ruleCounts)) {
      maxByRule[ruleId] += count;
      maxTotalFindings += count;
    }
  }
  return {
    schemaVersion: 1,
    planRow: 'GT-F.136',
    ratchetPolicy: 'downward-only',
    target,
    recordedAt: '2026-12-13',
    filesScannedAtBaseline: Object.keys(maxByFile).length,
    maxFilesBlocked: Object.keys(maxByFile).length,
    maxTotalFindings,
    maxByRule,
    maxByFile,
  };
}

describe('GT-F.136 CI, package.json, and UI agent skill wiring', () => {
  it('wires ui-taste-check.js fail-closed in package.json and CI merge gate with control pair', () => {
    const rawCi = fs.readFileSync(CI_PATH, 'utf8');
    const wf = loadYaml(rawCi);
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));

    assert.deepEqual(validateUiTasteCiWiring(wf, pkg), []);
    assert.equal(wf['reuse-results'], true);

    const missingLane = loadYaml(rawCi.replace("--lane 'ui-taste=", "--lane 'other="));
    assert.ok(validateUiTasteCiWiring(missingLane, pkg).some((m) => m.includes('missing fail-closed ui-taste lane')));

    const failOpenLane = loadYaml(rawCi.replace('ui-taste-check.js --ratchet', 'ui-taste-check.js --ratchet || true'));
    assert.ok(validateUiTasteCiWiring(failOpenLane, pkg).some((m) => m.includes('fail-open bypass')));

    const softFail = structuredClone(wf);
    softFail.jobs.gate.steps[0]['continue-on-error'] = true;
    assert.ok(validateUiTasteCiWiring(softFail, pkg).some((m) => m.includes('continue-on-error')));

    const softPkg = { ...pkg, scripts: { ...pkg.scripts, 'ui:taste-check': 'node scripts/ops/ui-taste-check.js || true' } };
    assert.ok(validateUiTasteCiWiring(wf, softPkg).some((m) => m.includes('package.json ui:taste-check contains fail-open bypass')));
  });

  it('.claude/skills/ui-craft/SKILL.md points at DESIGN.md, ui-taste-check.js, and ui-screenshot-verify.js', () => {
    const skillPath = path.join(SKILL_DIR, 'SKILL.md');
    assert.ok(fs.existsSync(skillPath), 'missing .claude/skills/ui-craft/SKILL.md');
    const skill = fs.readFileSync(skillPath, 'utf8');
    assert.match(skill, /^---\r?\nname: ui-craft\r?\ndescription: .+\r?\n---/);
    assert.ok(skill.trim().split(/\r?\n/).length <= 80);
    for (const needle of [
      'DESIGN.md',
      'npm run ui:taste-check',
      'scripts/ops/ui-taste-check.js',
      'scripts/ops/ui-screenshot-verify.js',
      'docs/design/ui-taste-baseline.json',
      'docs/design/reference-screenshots.json',
      'NOT CHECKED',
    ]) {
      assert.ok(skill.includes(needle), `ui-craft SKILL.md missing "${needle}"`);
    }
    assert.ok(fs.readFileSync(path.join(SKILL_DIR, 'evals', 'positive.md'), 'utf8').trim().length > 0);
    assert.ok(fs.readFileSync(path.join(SKILL_DIR, 'evals', 'negative.md'), 'utf8').trim().length > 0);
    const readme = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skills', 'README.md'), 'utf8');
    assert.match(readme, /`ui-craft`.*not checked/);
  });
});

describe('GT-F.136 ui-taste-check strict & downward-only baseline ratchet control pairs', () => {
  it('control pair: clean fixture passes (exit 0); hostile taste-violation fixture fails (exit 1)', () => {
    const clean = 'export const Ok = () => <button className="transition-opacity duration-200 outline-none focus-visible:ring-2 motion-reduce:transition-none">OK</button>;\n';
    const hostileTsx = 'export const Bad = () => <button className="transition-all duration-700 outline-none animate-pulse">Bad</button>;\n';
    const hostileCss = '.card:hover { opacity: 0.9; }\n.box { transition: width 450ms; }\n';

    withTempDir({ 'Clean.tsx': clean }, (dir) => {
      const res = runNode(TASTE_CLI, ['--json', dir]);
      assert.equal(res.exitCode, 0, res.stdout + res.stderr);
      assert.equal(res.json.status, 'passed');
      assert.equal(res.json.summary.totalFindings, 0);
    });

    withTempDir({ 'Bad.tsx': hostileTsx, 'bad.css': hostileCss }, (dir) => {
      const res = runNode(TASTE_CLI, ['--json', dir]);
      assert.equal(res.exitCode, 1, res.stdout + res.stderr);
      assert.equal(res.json.status, 'blocked');
      assert.ok(res.json.summary.totalFindings >= 5);
      for (const rule of UI_TASTE_RULES) {
        assert.ok(res.json.summary.byRule[rule.id] >= 1, `expected violation for ${rule.id}`);
      }
    });
  });

  it('real repo ratchet exits 0 with zero regressions while honestly reporting baseline debt', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    assert.equal(uiTaste.validateBaselineSchema(baseline).ok, true);

    const res = runNode(TASTE_CLI, ['--ratchet', '--json']);
    assert.equal(res.exitCode, 0, res.stdout + res.stderr);
    assert.equal(res.json.mode, 'ratchet');
    assert.equal(res.json.status, 'passed');
    assert.equal(res.json.summary.notChecked, 0);
    assert.ok(res.json.summary.filesScanned >= 400);
    assert.ok(res.json.summary.totalFindings > 0, 'must report real pre-existing findings honestly');
    assert.equal(res.json.ratchet.actualTotal, res.json.summary.totalFindings);
    assert.equal(res.json.ratchet.regressions.length, 0);
  });

  it('ratchet allows decreases, blocks any new violation (same or new file), and fails closed on corrupt/unparsed input', () => {
    const cleanTsx = 'export const C = () => <button className="transition-opacity duration-200">OK</button>;\n';
    const oneViolation = 'export const A = () => <button className="transition-all">Old</button>;\n';
    const twoViolations = 'export const A = () => <button className="transition-all duration-700">Worse</button>;\n';

    withTempDir({
      'ui/A.tsx': oneViolation,
      'baseline.json': makeBaseline('ui', { 'A.tsx': { 'ui-taste:no-transition-all': 1 } }),
    }, (dir) => {
      const match = runNode(TASTE_CLI, ['--baseline', 'baseline.json', '--json'], dir);
      assert.equal(match.exitCode, 0);
      assert.equal(match.json.status, 'passed');
      assert.equal(match.json.ratchet.headroomTotal, 0);

      // Decrease allowed (downward-only shrink)
      fs.writeFileSync(path.join(dir, 'ui', 'A.tsx'), cleanTsx, 'utf8');
      const shrunk = runNode(TASTE_CLI, ['--baseline', 'baseline.json', '--json'], dir);
      assert.equal(shrunk.exitCode, 0);
      assert.equal(shrunk.json.status, 'passed');
      assert.equal(shrunk.json.ratchet.headroomTotal, 1);

      // New violation in brand-new file blocks EVEN WHEN total stays <= 1
      fs.writeFileSync(path.join(dir, 'ui', 'B.tsx'), oneViolation, 'utf8');
      const shifted = runNode(TASTE_CLI, ['--baseline', 'baseline.json', '--json'], dir);
      assert.equal(shifted.exitCode, 1);
      assert.equal(shifted.json.status, 'blocked');
      assert.ok(shifted.json.ratchet.regressions.some((r) => r.kind === 'file_rule_regression' && r.file === 'B.tsx'));

      // Adding extra violation to existing file blocks
      fs.rmSync(path.join(dir, 'ui', 'B.tsx'));
      fs.writeFileSync(path.join(dir, 'ui', 'A.tsx'), twoViolations, 'utf8');
      const grown = runNode(TASTE_CLI, ['--baseline', 'baseline.json', '--json'], dir);
      assert.equal(grown.exitCode, 1);
      assert.equal(grown.json.status, 'blocked');
      assert.ok(grown.json.ratchet.regressions.some((r) => r.kind === 'total_regression'));

      // Unparsed CSS under ratchet fails closed as NOT CHECKED (exit 2), never masked
      // (even when another file carries a baselined violation so blocked === 1 && notChecked === 1)
      fs.writeFileSync(path.join(dir, 'ui', 'A.tsx'), oneViolation, 'utf8');
      fs.writeFileSync(path.join(dir, 'ui', 'broken.css'), '.card { color: red;', 'utf8');
      const unparsedWithDebt = runNode(TASTE_CLI, ['--baseline', 'baseline.json', '--json'], dir);
      assert.equal(unparsedWithDebt.exitCode, 2);
      assert.equal(unparsedWithDebt.json.status, 'not_checked');
      assert.equal(unparsedWithDebt.json.summary.blocked, 1);
      assert.equal(unparsedWithDebt.json.summary.notChecked, 1);

      fs.writeFileSync(path.join(dir, 'ui', 'A.tsx'), cleanTsx, 'utf8');
      const unparsed = runNode(TASTE_CLI, ['--baseline', 'baseline.json', '--json'], dir);
      assert.equal(unparsed.exitCode, 2);
      assert.equal(unparsed.json.status, 'not_checked');
      assert.equal(unparsed.json.summary.notChecked, 1);
    });

    // Corrupt / inconsistent baseline and bad CLI flags exit 2
    withTempDir({
      'ui/Clean.tsx': cleanTsx,
      'bad-baseline.json': { ...makeBaseline('ui', {}), maxTotalFindings: 99 },
    }, (dir) => {
      const badSchema = runNode(TASTE_CLI, ['--baseline', 'bad-baseline.json', '--json'], dir);
      assert.equal(badSchema.exitCode, 2);
      assert.equal(badSchema.json.status, 'not_checked');
      assert.equal(badSchema.json.reason, 'invalid_baseline_schema');

      const missing = runNode(TASTE_CLI, ['--baseline', 'missing.json', '--json'], dir);
      assert.equal(missing.exitCode, 2);
      assert.equal(missing.json.reason, 'baseline_not_found');
    });

    for (const badArgs of [['--ratchet=false'], ['--json=false'], ['--baseline'], ['--unknown']]) {
      const res = runNode(TASTE_CLI, badArgs);
      assert.equal(res.exitCode, 2, `expected exit 2 for ${badArgs.join(' ')}`);
    }
  });
});

describe('GT-F.136 reference screenshot manifest & three-state honesty', () => {
  it('canonical manifest validates cleanly, matches site-inventory routes, and reports honest NOT CHECKED without live browser', () => {
    const loaded = uiVerify.loadReferenceManifest(MANIFEST_PATH, REPO_ROOT);
    assert.equal(loaded.schemaValid, true, JSON.stringify(loaded.findings));
    assert.equal(loaded.manifestStatus, 'not_captured_in_ci');
    assert.equal(loaded.status, 'not_checked');
    assert.deepEqual(loaded.viewports, [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
    ]);
    assert.ok(loaded.routes.some((r) => r.route === '/'));
    assert.ok(loaded.routes.some((r) => r.route === '/admin' && r.surface === 'admin'));

    const inventory = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'website', 'app', 'data', 'site-inventory.json'), 'utf8'));
    const validPages = new Set(inventory.entries.filter((e) => e.kind === 'page').map((e) => e.path));
    for (const entry of loaded.routes) {
      assert.ok(validPages.has(entry.route), `manifest route "${entry.route}" missing from site-inventory.json`);
    }

    withTempDir({
      'Clean.tsx': 'export const Clean = () => <button className="transition-opacity duration-200 focus-visible:ring-2 motion-reduce:transition-none">OK</button>;\n',
    }, (cleanDir) => {
      const res = runNode(VERIFY_CLI, ['--target', cleanDir, '--manifest', MANIFEST_PATH, '--json']);
      assert.equal(res.exitCode, 2, res.stdout + res.stderr);
      assert.equal(res.json.status, 'not_checked');
      assert.equal(res.json.taste.status, 'passed');
      assert.equal(res.json.manifest.schemaValid, true);
      assert.equal(res.json.manifest.manifestStatus, 'not_captured_in_ci');
      assert.equal(res.json.screenshots.status, 'not_checked');
      assert.equal(res.json.screenshots.reason, 'no_base_url');
      assert.equal(res.json.routes.length, loaded.routes.length);
    });
  });

  it('negative controls: invalid manifest schema, missing mobile viewport, and dishonest captured claim fail closed', () => {
    const base = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const missingMobile = { ...base, viewports: [{ name: 'desktop', width: 1440, height: 900 }] };
    assert.equal(uiVerify.validateReferenceManifestSchema(missingMobile, REPO_ROOT).valid, false);

    const dishonestTop = { ...base, status: 'captured' };
    const dishonestCheck = uiVerify.validateReferenceManifestSchema(dishonestTop, REPO_ROOT);
    assert.equal(dishonestCheck.valid, false);
    assert.ok(dishonestCheck.findings.some((f) => f.code === 'manifest_status_inconsistent'));

    const duplicateRoute = { ...base, routes: [base.routes[0], base.routes[0]] };
    assert.ok(uiVerify.validateReferenceManifestSchema(duplicateRoute, REPO_ROOT).findings.some((f) => f.code === 'duplicate_route'));

    withTempDir({
      'Clean.tsx': 'export const Clean = () => <button className="transition-opacity duration-200">OK</button>;\n',
      'bad-manifest.json': '{not-json',
    }, (dir) => {
      const res = runNode(VERIFY_CLI, ['--target', path.join(dir, 'Clean.tsx'), '--manifest', path.join(dir, 'bad-manifest.json'), '--json']);
      assert.equal(res.exitCode, 1);
      assert.equal(res.json.status, 'blocked');
      assert.equal(res.json.manifest.schemaValid, false);
      assert.equal(res.json.manifest.reason, 'invalid_manifest_json');
    });
  });

  it('audit #1 & #2 control pairs: missing/symlinked --manifest never downgrades to passed, and malformed --manifest CLI args exit 2', async () => {
    const stubPw = () => ({
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            newPage: async () => ({
              goto: async () => ({ status: () => 200 }),
              evaluate: async () => false,
              screenshot: async ({ path: outPath }) => { fs.writeFileSync(outPath, 'png-stub'); },
            }),
            close: async () => {},
          }),
          close: async () => {},
        }),
      },
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f136-audit-'));
    try {
      const cleanDir = path.join(dir, 'clean');
      const outDir = path.join(dir, 'out');
      fs.mkdirSync(cleanDir, { recursive: true });
      fs.writeFileSync(
        path.join(cleanDir, 'Good.tsx'),
        'export const Good = () => <button className="transition-opacity duration-200 focus-visible:ring-2 motion-reduce:transition-none">OK</button>;\n',
        'utf8',
      );
      const validManifest = path.join(dir, 'valid-manifest.json');
      fs.copyFileSync(MANIFEST_PATH, validManifest);
      const symlinkManifest = path.join(dir, 'symlink-manifest.json');
      fs.symlinkSync(validManifest, symlinkManifest);

      // Positive control: valid manifest + passing routes/screenshots passes
      const ok = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: null, manifest: validManifest },
        { loadPlaywrightFn: stubPw, repoRoot: REPO_ROOT },
      );
      assert.equal(ok.status, 'passed');
      assert.equal(uiVerify.exitCodeFor(ok.status), 0);
      assert.equal(ok.manifest.schemaValid, true);

      // Negative control 1: missing --manifest alongside passing routes/screenshots stays NOT CHECKED (exit 2)
      const missing = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: null, manifest: path.join(dir, 'does-not-exist.json') },
        { loadPlaywrightFn: stubPw, repoRoot: REPO_ROOT },
      );
      assert.equal(missing.screenshots.status, 'passed');
      assert.equal(missing.manifest.schemaValid, false);
      assert.equal(missing.manifest.reason, 'manifest_not_found');
      assert.equal(missing.status, 'not_checked');
      assert.equal(uiVerify.exitCodeFor(missing.status), 2);

      // Negative control 2: symlinked --manifest alongside passing routes/screenshots stays NOT CHECKED (exit 2)
      const sym = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: null, manifest: symlinkManifest },
        { loadPlaywrightFn: stubPw, repoRoot: REPO_ROOT },
      );
      assert.equal(sym.screenshots.status, 'passed');
      assert.equal(sym.manifest.schemaValid, false);
      assert.equal(sym.manifest.reason, 'manifest_symlink_refused');
      assert.equal(sym.status, 'not_checked');
      assert.equal(uiVerify.exitCodeFor(sym.status), 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // Audit #2: parseArgs and CLI reject empty, NUL-containing, or '-' prefixed --manifest values (exit 2)
    for (const bad of [['--manifest'], ['--manifest='], ['--manifest', '--json'], ['--manifest=--json'], ['--manifest', 'a\0b'], ['--manifest=a\0b']]) {
      assert.throws(() => uiVerify.parseArgs(bad), /--manifest/, `parseArgs should reject ${JSON.stringify(bad)}`);
    }
    for (const badCli of [['--manifest'], ['--manifest='], ['--manifest', '--json'], ['--manifest=--json']]) {
      const res = runNode(VERIFY_CLI, badCli);
      assert.equal(res.exitCode, 2, `CLI should exit 2 for ${JSON.stringify(badCli)}`);
      assert.match(res.stderr, /--manifest/);
    }
  });
});
