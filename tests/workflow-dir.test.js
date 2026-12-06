'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MERJAX_WORKFLOWS_DIR,
  LEGACY_WORKFLOWS_DIR,
  workflowDir,
  workflowPath,
} = require('../scripts/ops/workflow-dir');
const { isScoringFile } = require('../src/core/test-integrity-config');
const { backtickedRepoPaths } = require('../src/core/build-plan');
const { repoPathFor } = require('../website/app/lib/heal/repo-path');

describe('workflowDir — single source of truth for GateTest workflow directory', () => {
  it('prefers .merjax/workflows when present and falls back to the legacy dir otherwise', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wf-dir-'));
    try {
      assert.equal(workflowDir(tmp), LEGACY_WORKFLOWS_DIR);
      assert.equal(workflowPath(tmp, 'ci.yml'), path.join(tmp, LEGACY_WORKFLOWS_DIR, 'ci.yml'));

      fs.mkdirSync(path.join(tmp, MERJAX_WORKFLOWS_DIR), { recursive: true });
      assert.equal(workflowDir(tmp), MERJAX_WORKFLOWS_DIR);
      assert.equal(workflowPath(tmp, 'ci.yml'), path.join(tmp, MERJAX_WORKFLOWS_DIR, 'ci.yml'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('.merjax/workflows recognition across engine and heal denylist', () => {
  it('test-integrity-config recognizes .merjax/workflows as a CI scoring file (and ignores normal source)', () => {
    assert.equal(isScoringFile('.merjax/workflows/ci.yml'), true);
    assert.equal(isScoringFile('src/index.js'), false);
  });

  it('build-plan recognizes .merjax/ backticked repo paths', () => {
    assert.deepEqual(
      backtickedRepoPaths('`.merjax/workflows/ci.yml` and `docs/a.md`'),
      ['.merjax/workflows/ci.yml', 'docs/a.md'],
    );
  });

  it('heal repoPathFor refuses .merjax/ workflow paths (control: normal website file passes)', () => {
    assert.match(repoPathFor('.merjax/workflows/ci.yml').reason, /^file path not safe: outside website\/ or src\//);
    assert.match(repoPathFor('website/.merjax/workflows/ci.yml').reason, /^file path not allowed: CI workflow definitions/);
    assert.equal(repoPathFor('website/app/page.tsx').ok, true);
  });
});
