'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MERJAX_WORKFLOWS_DIR = '.merjax/workflows';
const LEGACY_WORKFLOWS_DIR = '.gluecron/workflows'; // retired-ok: compatibility fallback during workflow directory migration

/**
 * Single source of truth for GateTest's live Merjax workflow directory.
 * Prefers `.merjax/workflows` when present on disk and falls back to the
 * legacy compatibility path until the directory move lands.
 */
function workflowDir(root = REPO_ROOT) {
  return fs.existsSync(path.join(root, MERJAX_WORKFLOWS_DIR))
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
