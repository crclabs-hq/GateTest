'use strict';
// What `install.js codex` writes: .codex/hooks.json (project) or ~/.codex/hooks.json (user). UNVERIFIED PROTOCOL, see plugins/adapters/README.md.
const path = require('path');
const { hookCommand } = require('../lib/command');
const { HOOK } = require('./protocol');

module.exports = {
  agent: 'codex',
  marker: 'plugins/adapters/codex/hook.js',
  shape: 'nested',
  defaults: {},
  file: ({ dir, user, home }) => (user ? path.join(home, '.codex', 'hooks.json') : path.join(dir, '.codex', 'hooks.json')),
  table: (hookJs = HOOK) => ({
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCommand(hookJs, 'PreToolUse'), timeout: 110 }] }],
    Stop: [{ hooks: [{ type: 'command', command: hookCommand(hookJs, 'Stop'), timeout: 90 }] }],
  }),
  after: () => [
    'Codex runs hooks only when the feature is on: add `codex_hooks = true` under `[features]` in config.toml, or start it with `codex -c features.codex_hooks=true` (GateTest does not edit config.toml).',
    'Codex asks you to review and trust a new hook the first time it runs: use /hooks in Codex.',
  ],
};
