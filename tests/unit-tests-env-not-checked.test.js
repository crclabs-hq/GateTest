// Holdout 2026-11-24 (fastapi-template): a bun workspace with nothing installed
// ran `bun run --filter frontend test`, which fetched Playwright from the network
// and failed with `Cannot find package '@playwright/test'`; reported as a blocking
// "Unit tests failed". And lint wore [PASS] when `eslint: command not found`.
// Doctrine 1: both are NOT CHECKED. Control pairs: a real failing test still blocks;
// ESLint that ran and found errors still fails.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const UnitTestsModule = require('../src/modules/unit-tests');
const LintModule = require('../src/modules/lint');
const { dependenciesMissing, offlineEnv, environmentFailureLine } = require('../src/modules/unit-tests-env');

const makeResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });
const write = (root, rel, body) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };

function bunWorkspace(root, { installedRoot = false, memberInstalled = false } = {}) {
  write(root, 'package.json', JSON.stringify({ name: 'root', scripts: { test: 'bun run --filter frontend test' }, workspaces: ['frontend'] }));
  write(root, 'frontend/package.json', JSON.stringify({ name: 'frontend', devDependencies: { '@playwright/test': '1.0.0' } }));
  if (installedRoot) fs.mkdirSync(path.join(root, 'node_modules'));
  if (memberInstalled) fs.mkdirSync(path.join(root, 'frontend', 'node_modules'));
}

describe('dependenciesMissing — per workspace', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-ut-env-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('NOT CHECKED: bun workspace, root declares nothing, member declares deps, nothing installed', () => {
    bunWorkspace(tmp);
    assert.strictEqual(dependenciesMissing(tmp).missing, true);
  });
  it('control: the same workspace installed is not "missing"', () => {
    bunWorkspace(tmp, { installedRoot: true });
    assert.strictEqual(dependenciesMissing(tmp).missing, false);
  });
  it('npm workspaces object form with a glob', () => {
    write(tmp, 'package.json', JSON.stringify({ workspaces: { packages: ['packages/*'] } }));
    write(tmp, 'packages/a/package.json', JSON.stringify({ dependencies: { x: '1' } }));
    assert.strictEqual(dependenciesMissing(tmp).missing, true);
  });
  it('pnpm: root installed but the member has no node_modules is missing; with its own it is not', () => {
    write(tmp, 'package.json', JSON.stringify({ scripts: { test: 'pnpm --filter app test' } }));
    write(tmp, 'pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
    write(tmp, 'apps/app/package.json', JSON.stringify({ devDependencies: { vitest: '1' } }));
    fs.mkdirSync(path.join(tmp, 'node_modules'));
    assert.strictEqual(dependenciesMissing(tmp).missing, true);
    fs.mkdirSync(path.join(tmp, 'apps', 'app', 'node_modules'));
    assert.strictEqual(dependenciesMissing(tmp).missing, false);
  });
  it('a plain package with no deps and no workspaces is untouched', () => {
    write(tmp, 'package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
    assert.strictEqual(dependenciesMissing(tmp).missing, false);
  });
});

describe('unitTests — environment failure is NOT CHECKED, a real failure still FAILS', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-ut-env2-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function runWith(out, exitCode = 1) {
    const mod = new UnitTestsModule();
    let seenEnv = null;
    mod._exec = (command, opts) => { seenEnv = opts.env; return { exitCode, stdout: out, stderr: '', timedOut: false }; };
    const result = makeResult();
    await mod.run(result, { projectRoot: tmp });
    return { result, seenEnv };
  }

  it('bun workspace with nothing installed never runs the script', async () => {
    bunWorkspace(tmp);
    const mod = new UnitTestsModule();
    let ran = false;
    mod._exec = () => { ran = true; return { exitCode: 1, stdout: '', stderr: '', timedOut: false }; };
    const result = makeResult();
    await mod.run(result, { projectRoot: tmp });
    const c = result.checks.find((x) => x.name === 'unit-tests:run');
    assert.strictEqual(ran, false);
    assert.strictEqual(c.notChecked, true);
    assert.match(c.message, /workspace dependencies are not installed/);
  });

  for (const [label, out] of [
    ['Cannot find package', "error: Cannot find package '@playwright/test' from '/r/frontend/playwright.config.ts'"],
    ['command not found', 'sh: 1: playwright: command not found'],
    ['network fetch failure', 'npm ERR! code ENOTFOUND\nnpm ERR! request to https://registry.npmjs.org/x failed'],
    ['declared but not installed package', "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from /r/a.js"],
  ]) {
    it(`${label} is NOT CHECKED with the reason printed`, async () => {
      write(tmp, 'package.json', JSON.stringify({ scripts: { test: 'run-it' }, devDependencies: { 'left-pad': '1', '@playwright/test': '1' } }));
      fs.mkdirSync(path.join(tmp, 'node_modules'));
      const { result } = await runWith(out);
      const c = result.checks.find((x) => x.name === 'unit-tests:run');
      assert.strictEqual(c.notChecked, true, JSON.stringify(c));
      assert.strictEqual(c.passed, true);
      assert.match(c.message, /could not|not checked/);
    });
  }

  it('CONTROL: a genuinely failing test (TAP not ok) with the same package installed still FAILS', async () => {
    write(tmp, 'package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
    const { result } = await runWith('TAP version 13\nnot ok 1 - adds\n  ---\n  error: \'expected 3\'\n  ...\n');
    const c = result.checks.find((x) => x.passed === false && !x.notChecked);
    assert.ok(c, JSON.stringify(result.checks));
  });

  it('CONTROL: a failing assertion that also prints Cannot find package still blocks (installed tree)', async () => {
    write(tmp, 'package.json', JSON.stringify({ scripts: { test: 'run-it' }, devDependencies: { x: '1' } }));
    fs.mkdirSync(path.join(tmp, 'node_modules'));
    const { result } = await runWith("AssertionError [ERR_ASSERTION]: 1 == 2\nCannot find package 'x' imported from /r/t.js\n");
    assert.ok(result.checks.some((c) => c.passed === false && !c.notChecked), JSON.stringify(result.checks));
  });

  it('CONTROL: customer code importing an UNDECLARED package is a real defect and blocks', async () => {
    write(tmp, 'package.json', JSON.stringify({ scripts: { test: 'run-it' }, devDependencies: { other: '1' } }));
    fs.mkdirSync(path.join(tmp, 'node_modules'));
    const { result } = await runWith("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'undeclared-pkg' imported from /r/src/a.js\n");
    assert.ok(result.checks.some((c) => c.passed === false && !c.notChecked), JSON.stringify(result.checks));
  });

  it('CONTROL: a customer test failing on its own socket (no install step) is not an environment signal', () => {
    assert.strictEqual(environmentFailureLine('Error: connect ECONNREFUSED 10.0.0.5:5432', tmp), null);
  });

  it('the spawn env is offline: no registry fetch can happen (control pair c)', async () => {
    write(tmp, 'package.json', JSON.stringify({ scripts: { test: 'run-it' } }));
    const { seenEnv } = await runWith('', 0);
    assert.strictEqual(seenEnv.npm_config_offline, 'true');
    assert.match(seenEnv.npm_config_registry, /\.invalid/);
    assert.match(seenEnv.BUN_CONFIG_REGISTRY, /\.invalid/);
    assert.strictEqual(seenEnv.GOPROXY, 'off');
    assert.notStrictEqual(process.env.npm_config_registry, seenEnv.npm_config_registry, 'base env is not mutated');
  });

  it('offlineEnv does not mutate its input; a passing test named ENOTFOUND is not an env signal', () => {
    const base = { A: '1' };
    offlineEnv(base);
    assert.deepStrictEqual(base, { A: '1' });
    assert.strictEqual(environmentFailureLine('ok 1 - ENOTFOUND is handled\n# pass 1'), null);
  });
});

describe('lint — ESLint that never ran is NOT CHECKED, ESLint that ran and found errors FAILS', () => {
  const ESLINT_CONFIG = "module.exports = [\n  { languageOptions: { ecmaVersion: 2022, sourceType: 'script' }, rules: { 'no-unused-vars': 'error' } },\n];\n";
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(__dirname, '..', '.gt-lint-nc-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exit 127 "eslint: command not found" is notChecked with the reason, never a pass', async () => {
    write(tmp, 'eslint.config.js', ESLINT_CONFIG);
    write(tmp, 'src/a.js', 'module.exports = {};\n');
    const mod = new LintModule();
    mod._execFile = () => ({ exitCode: 127, stdout: '', stderr: 'eslint: command not found', timedOut: false });
    const result = makeResult();
    await mod.run(result, { projectRoot: tmp });
    const c = result.checks.find((x) => x.name === 'lint:eslint');
    assert.strictEqual(c.notChecked, true, JSON.stringify(c));
    assert.match(c.message, /exit 127.*eslint: command not found/);
  });

  it('CONTROL: real ESLint finding errors still fails and is not notChecked', async () => {
    write(tmp, 'eslint.config.js', ESLINT_CONFIG);
    write(tmp, 'src/bad.js', 'var unused = 1;\n');
    const result = makeResult();
    await new LintModule().run(result, { projectRoot: tmp });
    const c = result.checks.find((x) => x.name === 'lint:eslint' || /eslint/i.test(x.name) && x.passed === false);
    assert.ok(c && c.passed === false && !c.notChecked, JSON.stringify(result.checks));
  });
});
