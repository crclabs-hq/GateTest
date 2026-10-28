'use strict';
// What `install.js cursor` writes: .cursor/hooks.json (project) or ~/.cursor/hooks.json (user). Verified, see plugins/adapters/README.md.
// `version: 1` is required by Cursor; `timeout` is in seconds.
const path = require('path');
const { hookCommand } = require('../lib/command');
const { HOOK } = require('./protocol');

module.exports = {
  agent: 'cursor',
  marker: 'plugins/adapters/cursor/hook.js',
  // Where the hook protocol was checked, and when. The README and the installer's output are tested against this.
  status: { state: 'verified', source: 'https://cursor.com/docs/hooks.md', date: '2026-10-28' },
  shape: 'flat',
  defaults: { version: 1 },
  file: ({ dir, user, home }) => (user ? path.join(home, '.cursor', 'hooks.json') : path.join(dir, '.cursor', 'hooks.json')),
  table: (hookJs = HOOK) => ({
    beforeShellExecution: [{ command: hookCommand(hookJs, 'beforeShellExecution'), timeout: 110 }],
    stop: [{ command: hookCommand(hookJs, 'stop'), timeout: 90 }],
  }),
  after: () => [
    'Cursor reloads hooks.json on save (restart it if the hooks do not load).',
    'Cursor also runs Claude Code hooks it finds in .claude/settings.json: do not install both the Claude Code plugin and this one in the same project, or each check runs twice.',
  ],
};
