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
  function withTempDir(fn) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wf-dir-'));
    try {
      return fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  it('falls back to legacy dir when .merjax/workflows is missing', () => {
    withTempDir((tmp) => {
      assert.equal(workflowDir(tmp), LEGACY_WORKFLOWS_DIR);
      assert.equal(workflowPath(tmp, 'ci.yml'), path.join(tmp, LEGACY_WORKFLOWS_DIR, 'ci.yml'));
    });
  });

  it('falls back to legacy dir when .merjax/workflows is empty or contains only non-YAML files like .gitkeep', () => {
    withTempDir((tmp) => {
      fs.mkdirSync(path.join(tmp, LEGACY_WORKFLOWS_DIR), { recursive: true });
      fs.writeFileSync(path.join(tmp, LEGACY_WORKFLOWS_DIR, 'ci.yml'), 'on: [push]\n');

      // Empty .merjax/workflows
      fs.mkdirSync(path.join(tmp, MERJAX_WORKFLOWS_DIR), { recursive: true });
      assert.equal(workflowDir(tmp), LEGACY_WORKFLOWS_DIR);
      assert.equal(workflowPath(tmp, 'ci.yml'), path.join(tmp, LEGACY_WORKFLOWS_DIR, 'ci.yml'));

      // Placeholder .gitkeep only (no .yml/.yaml)
      fs.writeFileSync(path.join(tmp, MERJAX_WORKFLOWS_DIR, '.gitkeep'), '');
      assert.equal(workflowDir(tmp), LEGACY_WORKFLOWS_DIR);

      // Subdirectory named foo.yml does not count as a workflow file
      fs.mkdirSync(path.join(tmp, MERJAX_WORKFLOWS_DIR, 'sub.yml'));
      assert.equal(workflowDir(tmp), LEGACY_WORKFLOWS_DIR);
    });
  });

  it('falls back safely without crashing when .merjax/workflows is a regular file (ENOTDIR)', () => {
    withTempDir((tmp) => {
      fs.mkdirSync(path.join(tmp, '.merjax'), { recursive: true });
      fs.writeFileSync(path.join(tmp, MERJAX_WORKFLOWS_DIR), 'not a directory\n');
      assert.equal(workflowDir(tmp), LEGACY_WORKFLOWS_DIR);
      assert.equal(workflowPath(tmp, 'ci.yml'), path.join(tmp, LEGACY_WORKFLOWS_DIR, 'ci.yml'));
    });
  });

  it('prefers .merjax/workflows once a .yml or .yaml workflow file is present', () => {
    withTempDir((tmp) => {
      fs.mkdirSync(path.join(tmp, LEGACY_WORKFLOWS_DIR), { recursive: true });
      fs.writeFileSync(path.join(tmp, LEGACY_WORKFLOWS_DIR, 'ci.yml'), 'on: [push]\n');
      fs.mkdirSync(path.join(tmp, MERJAX_WORKFLOWS_DIR), { recursive: true });
      fs.writeFileSync(path.join(tmp, MERJAX_WORKFLOWS_DIR, 'ci.yml'), 'on: [push]\n');

      assert.equal(workflowDir(tmp), MERJAX_WORKFLOWS_DIR);
      assert.equal(workflowPath(tmp, 'ci.yml'), path.join(tmp, MERJAX_WORKFLOWS_DIR, 'ci.yml'));
    });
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
