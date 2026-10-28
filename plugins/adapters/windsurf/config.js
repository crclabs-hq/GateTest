'use strict';
// What `install.js windsurf` writes. Verified, see plugins/adapters/README.md.
//
// Where: the workspace file is .devin/hooks.json. The legacy .windsurf/hooks.json is read ONLY when
// .devin/hooks.json is absent or defines no hooks, so writing .devin/hooks.json over a project whose
// hooks live in the legacy file would silently switch those hooks off. The safe choice:
//   .devin/hooks.json already defines hooks       -> merge into it
//   else .windsurf/hooks.json defines hooks        -> merge into that (the file Windsurf is reading)
//   else (a fresh project, or a legacy file with no hooks) -> create .devin/hooks.json
// A legacy file that cannot be parsed counts as "has hooks": we never shadow what we cannot read.
// User level (IDE): ~/.codeium/windsurf/hooks.json.
const fs = require('fs');
const path = require('path');
const { hookCommand } = require('../lib/command');
const { HOOK } = require('./protocol');

/** Does this hooks.json exist and define at least one hook (or fail to parse, which is treated the same)? */
function definesHooks(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return false; } // error-ok — no file, no hooks
  try {
    const value = JSON.parse(raw.replace(/^﻿/, ''));
    const hooks = value && value.hooks;
    return !!hooks && typeof hooks === 'object' && Object.values(hooks).some((l) => Array.isArray(l) ? l.length > 0 : !!l);
  } catch { return true; } // error-ok — unreadable means do not shadow it
}

const workspaceFiles = (dir) => ({
  current: path.join(dir, '.devin', 'hooks.json'),
  legacy: path.join(dir, '.windsurf', 'hooks.json'),
});

function file({ dir, user, home }) {
  if (user) return path.join(home, '.codeium', 'windsurf', 'hooks.json');
  const { current, legacy } = workspaceFiles(dir);
  if (definesHooks(current)) return current;
  if (definesHooks(legacy)) return legacy;
  return current;
}

module.exports = {
  agent: 'windsurf',
  marker: 'plugins/adapters/windsurf/hook.js',
  // Where the hook protocol was checked, and when. The README and the installer's output are tested against this.
  status: { state: 'verified', source: 'https://docs.devin.ai/desktop/cascade/hooks.md', date: '2026-10-28' },
  shape: 'flat',
  defaults: {},
  file,
  // Every file an uninstall must look in (we may have written either).
  allFiles: ({ dir, user, home }) => (user ? [file({ dir, user, home })] : Object.values(workspaceFiles(dir))),
  table: (hookJs = HOOK) => ({
    pre_write_code: [{ command: hookCommand(hookJs, 'pre_write_code'), show_output: true }],
    pre_run_command: [{ command: hookCommand(hookJs, 'pre_run_command'), show_output: true }],
  }),
  after: () => ['Windsurf has no end-of-turn hook, so "done" is not gated here: edits and commands are (see plugins/adapters/README.md). Hooks do not run while a workspace is in Restricted Mode.'],
};
