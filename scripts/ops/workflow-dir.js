'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MERJAX_WORKFLOWS_DIR = '.merjax/workflows';
const LEGACY_WORKFLOWS_DIR = '.gluecron/workflows'; // retired-ok: compatibility fallback during workflow directory migration

/**
 * True iff `dir` is a readable directory containing at least one `.yml` or
 * `.yaml` file or symlink. Returns false on ENOENT, ENOTDIR, permission errors,
 * or empty/non-YAML directories so callers never fail closed on a placeholder dir.
 */
function hasWorkflowYaml(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some(
      (d) => (d.isFile() || d.isSymbolicLink()) && /\.ya?ml$/i.test(d.name),
    );
  } catch {
    return false;
  }
}

/**
 * Single source of truth for GateTest's live Merjax workflow directory.
 * Prefers `.merjax/workflows` only when it is a readable directory with at
 * least one workflow YAML file, falling back to the legacy compatibility path
 * until the directory move lands.
 */
function workflowDir(root = REPO_ROOT) {
  return hasWorkflowYaml(path.join(root, MERJAX_WORKFLOWS_DIR))
    ? MERJAX_WORKFLOWS_DIR
    : LEGACY_WORKFLOWS_DIR;
}

function workflowPath(root, ...segments) {
  return path.join(root, workflowDir(root), ...segments);
}

module.exports = {
  MERJAX_WORKFLOWS_DIR,
  LEGACY_WORKFLOWS_DIR,
  workflowDir,
  workflowPath,
};
