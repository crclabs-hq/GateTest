'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseDockerfileAst, isRootUser } = require('../src/core/ast-dockerfile');
const DockerfileModule = require('../src/modules/dockerfile');

const APPLIANCE_DIR = path.join(__dirname, '..', 'infra', 'appliance');
const DOCKERFILE_PATH = path.join(APPLIANCE_DIR, 'Dockerfile');

async function scanDir(projectRoot) {
  const mod = new DockerfileModule();
  const checks = [];
  const result = {
    checks,
    addCheck(name, passed, details = {}) {
      checks.push({ name, passed, ...details });
    },
  };
  await mod.run(result, { projectRoot });
  return checks;
}

describe('Sovereign Appliance Dockerfile Hardening', () => {
  it('parses cleanly via ast-dockerfile with pinned base, non-root USER, sovereign ENV, HEALTHCHECK, and CLI ENTRYPOINT', () => {
    const content = fs.readFileSync(DOCKERFILE_PATH, 'utf8');
    const ast = parseDockerfileAst(content);

    assert.ok(ast.stages.length >= 2, 'expected multi-stage build (deps + runtime)');

    for (const stage of ast.stages) {
      if (stage.parentStage) continue;
      const img = stage.resolvedImage;
      assert.ok(img && img.includes(':'), `FROM image must be pinned with a tag: ${img}`);
      assert.ok(!/:latest$/i.test(img), `FROM image must not use :latest: ${img}`);
      assert.deepStrictEqual(stage.explicitRootUsers, [], 'no stage may switch to root');
    }

    const finalStage = ast.stages[ast.stages.length - 1];
    assert.ok(finalStage.effectiveUser, 'final stage must declare an explicit USER');
    assert.strictEqual(isRootUser(finalStage.effectiveUser), false, 'final stage USER must be non-root');

    const uid = Number.parseInt(finalStage.effectiveUser.split(':')[0], 10);
    if (!Number.isNaN(uid)) {
      assert.ok(uid >= 10001, `numeric UID must be >= 10001, got ${uid}`);
    }

    assert.strictEqual(finalStage.envs.get('GATETEST_NO_TELEMETRY'), '1');
    assert.strictEqual(finalStage.envs.get('GATETEST_ENFORCE_STANDING'), '1');
    assert.strictEqual(finalStage.envs.get('GATETEST_AIRGAP'), '1');
    assert.strictEqual(finalStage.envs.get('GATETEST_OFFLINE'), '1');
    assert.strictEqual(finalStage.envs.get('NODE_ENV'), 'production');

    const healthcheck = finalStage.instructions.find((i) => i.type === 'HEALTHCHECK');
    assert.ok(healthcheck, 'final stage must define a HEALTHCHECK instruction');

    const entrypoint = finalStage.instructions.find((i) => i.type === 'ENTRYPOINT');
    assert.deepStrictEqual(entrypoint && entrypoint.execForm, ['node', '/app/bin/gatetest.js']);
  });

  it('the image copies packs/ and website/app/data/rule-standing.json; a Dockerfile without either is detected', () => {
    const copies = (text) => text.split('\n').filter((l) => /^COPY\s+(?!--from)/.test(l)).map((l) => l.split(/\s+/)[1]);
    const df = fs.readFileSync(DOCKERFILE_PATH, 'utf8');
    assert.ok(copies(df).includes('packs'), 'Dockerfile must COPY packs');
    assert.ok(copies(df).includes('website/app/data/rule-standing.json'), 'Dockerfile must COPY website/app/data/rule-standing.json');
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'packs')), 'packs/ exists in the repo');
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'website', 'app', 'data', 'rule-standing.json')), 'rule-standing.json exists in the repo');
    assert.ok(!copies('FROM node:22\nCOPY src ./src\n').includes('packs'), 'control: missing COPY packs is detected');
    assert.ok(!copies('FROM node:22\nCOPY packs ./packs\n').includes('website/app/data/rule-standing.json'), 'control: missing COPY rule-standing.json is detected');
  });

  it('passes GateTest DockerfileModule with zero findings and catches an unhardened control Dockerfile', async () => {
    const checks = await scanDir(APPLIANCE_DIR);
    const failed = checks.filter((c) => !c.passed);
    assert.deepStrictEqual(failed, [], `expected zero DockerfileModule findings, got: ${JSON.stringify(failed)}`);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-appliance-df-ctrl-'));
    try {
      fs.writeFileSync(path.join(tmp, 'Dockerfile'), 'FROM node:latest\nCMD ["node", "index.js"]\n');
      const badChecks = await scanDir(tmp);
      const badNames = new Set(badChecks.filter((c) => !c.passed).map((c) => c.name));
      assert.ok(badNames.has('dockerfile:no-user:Dockerfile'), 'control must flag missing non-root USER');
      assert.ok([...badNames].some((n) => n.startsWith('dockerfile:latest-tag:Dockerfile:')), 'control must flag :latest');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
