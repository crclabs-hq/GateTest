'use strict';
// What `install.js windsurf` writes: .windsurf/hooks.json (workspace) or ~/.codeium/windsurf/hooks.json (user). UNVERIFIED PROTOCOL, see plugins/adapters/README.md.
const path = require('path');
const { hookCommand } = require('../lib/command');
const { HOOK } = require('./protocol');

module.exports = {
  agent: 'windsurf',
  marker: 'plugins/adapters/windsurf/hook.js',
  shape: 'flat',
  defaults: {},
  file: ({ dir, user, home }) => (user ? path.join(home, '.codeium', 'windsurf', 'hooks.json') : path.join(dir, '.windsurf', 'hooks.json')),
  table: (hookJs = HOOK) => ({
    pre_write_code: [{ command: hookCommand(hookJs, 'pre_write_code'), show_output: true }],
    pre_run_command: [{ command: hookCommand(hookJs, 'pre_run_command'), show_output: true }],
  }),
  after: () => ['Windsurf has no end-of-turn hook, so "done" is not gated here: edits and commands are (see plugins/adapters/README.md).'],
};
