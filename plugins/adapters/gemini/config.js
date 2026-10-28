'use strict';
// What `install.js gemini` writes: .gemini/settings.json (project) or ~/.gemini/settings.json (user). Verified, see plugins/adapters/README.md.
const path = require('path');
const { hookCommand } = require('../lib/command');
const { HOOK, SHELL_TOOL } = require('./protocol');

// An extension is copied or linked, so its hooks/hooks.json names its own directory by
// ${extensionPath}. That file is generated from the table below (extensionHooks), never typed
// twice; tests/agent-adapters-gemini.test.js fails when they differ.
const extensionCommand = (_hookJs, event) => `node "\${extensionPath}\${/}hook.js" ${event}`;

// Timeouts are milliseconds in Gemini CLI (default 60000).
const table = (hookJs = HOOK, command = hookCommand) => ({
  BeforeTool: [{ matcher: SHELL_TOOL, hooks: [{ name: 'gatetest-shell-guard', type: 'command', command: command(hookJs, 'BeforeTool'), timeout: 110000 }] }],
  AfterAgent: [{ hooks: [{ name: 'gatetest-done-check', type: 'command', command: command(hookJs, 'AfterAgent'), timeout: 90000 }] }],
});

module.exports = {
  agent: 'gemini',
  marker: 'plugins/adapters/gemini/hook.js',
  // Where the hook protocol was checked, and when. The README and the installer's output are tested against this.
  status: { state: 'verified', source: 'https://github.com/google-gemini/gemini-cli/tree/main/docs/hooks', date: '2026-10-28' },
  shape: 'nested',
  defaults: {},
  file: ({ dir, user, home }) => (user ? path.join(home, '.gemini', 'settings.json') : path.join(dir, '.gemini', 'settings.json')),
  table,
  extensionHooks: () => ({ hooks: table(HOOK, extensionCommand) }),
  after: () => ['Gemini CLI fingerprints project hooks: it will ask you to trust them, and again if the command changes. Restart Gemini CLI to load them.'],
};
