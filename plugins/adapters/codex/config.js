'use strict';
// What `install.js codex` writes: .codex/hooks.json (project) or ~/.codex/hooks.json (user). Verified, see plugins/adapters/README.md.
// `timeout` is in seconds (Codex's default is 600).
const path = require('path');
const { hookCommand } = require('../lib/command');
const { HOOK } = require('./protocol');

module.exports = {
  agent: 'codex',
  marker: 'plugins/adapters/codex/hook.js',
  // Where the hook protocol was checked, and when. The README and the installer's output are tested against this.
  status: { state: 'verified', source: 'https://learn.chatgpt.com/docs/hooks.md', date: '2026-10-28' },
  shape: 'nested',
  defaults: {},
  file: ({ dir, user, home }) => (user ? path.join(home, '.codex', 'hooks.json') : path.join(dir, '.codex', 'hooks.json')),
  table: (hookJs = HOOK) => ({
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCommand(hookJs, 'PreToolUse'), timeout: 110 }] }],
    Stop: [{ hooks: [{ type: 'command', command: hookCommand(hookJs, 'Stop'), timeout: 90 }] }],
  }),
  after: () => [
    'Codex runs hooks that are reviewed and trusted: open /hooks in Codex and trust the new GateTest hooks (a changed hook is asked about again).',
    'Project hooks load only when the project .codex/ layer is trusted. Hooks are on by default; [features] hooks = false in config.toml turns them off.',
  ],
};
