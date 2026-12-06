'use strict';

// =============================================================================
// GT-F.305 (KI 248): Single definition of HOSTED_UNSAFE_MODULES & dataIntegrity
// hosted-suite / workspace-exec guards.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const hostedMode = require('../src/core/hosted-mode');
const cliRunner = require('../website/app/lib/cli-engine-runner');
const legalFacts = require('../website/app/legal/_facts');
const { GateTestConfig } = require('../src/core/config');
const { GateTest } = require('../src/index');
const { stripStringsAndComments } = require('../src/core/source-strip');

const LOCAL_DEF_RE = /\bHOSTED_UNSAFE_MODULES\s*=\s*(?:Object\.freeze\s*\(\s*)?\[/;

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function hasLocalUnsafeListDef(source) {
  return LOCAL_DEF_RE.test(stripStringsAndComments(source));
}

function makePrismaWorkspace(ws, markerPath) {
  const put = (rel, body, mode) => {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
    if (mode) fs.chmodSync(full, mode);
  };
  put('package.json', JSON.stringify({ name: 'prisma-probe', version: '1.0.0' }));
  put('prisma/schema.prisma', 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\nmodel User { id Int @id }\n');
  put('node_modules/prisma/package.json', JSON.stringify({ name: 'prisma', version: '1.0.0', bin: { prisma: './bin.js' } }));
  put(
    'node_modules/.bin/prisma',
    `#!/bin/sh\necho ran > ${JSON.stringify(markerPath)}\nexit 0\n`,
    0o755
  );
}

describe('GT-F.305 — single canonical HOSTED_UNSAFE_MODULES', () => {
  it('cli-engine-runner re-exports the exact frozen reference from src/core/hosted-mode', () => {
    assert.strictEqual(cliRunner.HOSTED_UNSAFE_MODULES, hostedMode.HOSTED_UNSAFE_MODULES);
    assert.equal(Object.isFrozen(hostedMode.HOSTED_UNSAFE_MODULES), true);
    assert.deepStrictEqual([...legalFacts.HOSTED_UNSAFE_MODULES], [...hostedMode.HOSTED_UNSAFE_MODULES]);
  });

  it('control pair: catches a duplicate array definition while runtime consumers stay clean', () => {
    assert.equal(hasLocalUnsafeListDef("const HOSTED_UNSAFE_MODULES = ['lint'];"), true);
    assert.equal(hasLocalUnsafeListDef("const HOSTED_UNSAFE_MODULES = Object.freeze(['lint']);"), true);
    assert.equal(hasLocalUnsafeListDef(readRel('src/core/hosted-mode.js')), true);

    const runnerSrc = readRel('website/app/lib/cli-engine-runner.js');
    assert.equal(hasLocalUnsafeListDef(runnerSrc), false, 'cli-engine-runner.js must not keep a duplicate literal');
    assert.match(runnerSrc, /HOSTED_UNSAFE_MODULES.*require\(['"]\.\.\/\.\.\/\.\.\/src\/core\/hosted-mode\.js['"]\)/);

    for (const consumer of ['src/app-scan-child.js', 'src/app-server.js']) {
      assert.equal(hasLocalUnsafeListDef(readRel(consumer)), false, `${consumer} must import HOSTED_UNSAFE_MODULES`);
    }
  });
});

describe('GT-F.305 — dataIntegrity stays out of hosted standard/quick suites and never runs workspace prisma', () => {
  it('dataIntegrity is excluded from standard and quick suites (and app-scan-child)', () => {
    const cfg = new GateTestConfig(ROOT);
    const standardSuite = cfg.getSuite('standard');
    const quickSuite = cfg.getSuite('quick');
    const fullSuite = cfg.getSuite('full');

    assert.equal(standardSuite.includes('dataIntegrity'), false, 'dataIntegrity must stay out of standard suite');
    assert.equal(quickSuite.includes('dataIntegrity'), false, 'dataIntegrity must stay out of quick suite');
    assert.equal(fullSuite.includes('dataIntegrity'), true, 'control: full suite names dataIntegrity (no typo)');

    const childSrc = readRel('src/app-scan-child.js');
    const suiteMatch = childSrc.match(/const\s+SUITE\s*=\s*['"]([^'"]+)['"]/);
    assert.ok(suiteMatch, 'src/app-scan-child.js must declare its SUITE');
    const appHostedModules = cfg.getSuite(suiteMatch[1]).filter(
      (m) => !hostedMode.HOSTED_UNSAFE_MODULES.includes(m)
    );
    assert.equal(appHostedModules.includes('dataIntegrity'), false, 'app-scan-child must not run dataIntegrity');
  });

  it('control pair: hosted dataIntegrity never runs workspace prisma (notChecked); non-hosted CLI does', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f305-ws-'));
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f305-mk-'));
    const markerPath = path.join(markerDir, 'prisma-ran');
    const prevExitCode = process.exitCode;
    try {
      makePrismaWorkspace(ws, markerPath);

      const hostedSummary = await new GateTest(ws, { silent: true, hosted: true }).init().runModules(['dataIntegrity']);
      assert.equal(fs.existsSync(markerPath), false, 'hosted mode must never execute node_modules/.bin/prisma');
      const mod = hostedSummary.results.find((r) => r.module === 'dataIntegrity');
      assert.ok(mod, 'dataIntegrity module result present');
      const notChecked = (mod.checks || []).find((c) => c.name === 'data:prisma-schema:not-checked');
      assert.ok(notChecked && notChecked.notChecked === true, 'hosted mode must record prisma validation as notChecked');

      await new GateTest(ws, { silent: true }).init().runModules(['dataIntegrity']);
      assert.equal(fs.existsSync(markerPath), true, 'positive control: non-hosted CLI executes node_modules/.bin/prisma');
    } finally {
      process.exitCode = prevExitCode;
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(markerDir, { recursive: true, force: true });
    }
  });
});
