'use strict';
// What `install.js cursor` writes: .cursor/hooks.json (project) or ~/.cursor/hooks.json (user). UNVERIFIED PROTOCOL, see plugins/adapters/README.md.
const path = require('path');
const { hookCommand } = require('../lib/command');
const { HOOK } = require('./protocol');

module.exports = {
  agent: 'cursor',
  marker: 'plugins/adapters/cursor/hook.js',
  shape: 'flat',
  defaults: { version: 1 },
  file: ({ dir, user, home }) => (user ? path.join(home, '.cursor', 'hooks.json') : path.join(dir, '.cursor', 'hooks.json')),
  table: (hookJs = HOOK) => ({
    beforeShellExecution: [{ command: hookCommand(hookJs, 'beforeShellExecution') }],
    stop: [{ command: hookCommand(hookJs, 'stop') }],
  }),
  after: () => ['Restart Cursor (or reload the window) so it reads the new hooks.json.'],
};
