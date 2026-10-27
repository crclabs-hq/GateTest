'use strict';
/**
 * The plugin's hook table (hooks/hooks.json) is the ONE definition of which
 * script runs on which event. `gatetest --init-claude-md` writes the same
 * table into a project's .claude/settings.json through this file, with
 * ${CLAUDE_PLUGIN_ROOT} replaced by the directory the scripts live in (a
 * settings.json has no plugin root to expand).
 */
const fs = require('fs');
const path = require('path');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const OWN_MARKERS = [
  'plugins/claude-code/scripts/',   // the scripts this file wires up
  'session-health-check.sh',        // the older generated session check
  'GateTest is ACTIVE',             // the older advisory PreToolUse reminder (read $TOOL_NAME, never fired)
  'fix-these.md',                   // the older advisory Stop check (never blocked)
];

/** hooks/hooks.json's event table, with the plugin root made concrete. */
function settingsHooks(pluginRoot = PLUGIN_ROOT) {
  const raw = fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8');
  // The script paths sit inside "..." in a shell command inside a JSON string:
  // escape for the shell first (backslash, quote, $, backtick), then for JSON,
  // so a directory with any of those in its name is still one word.
  const shellSafe = pluginRoot.replace(/\\/g, '/').replace(/(["$`\\])/g, '\\$1');
  const root = JSON.stringify(shellSafe).slice(1, -1);
  return JSON.parse(raw.split('${CLAUDE_PLUGIN_ROOT}').join(root)).hooks;
}

/** Is this matcher group one GateTest wrote (this version or an older one)? */
function isOwnGroup(group) {
  const commands = [];
  if (group && typeof group.command === 'string') commands.push(group.command); // the old flat, invalid shape
  for (const h of (group && Array.isArray(group.hooks)) ? group.hooks : []) {
    if (h && typeof h.command === 'string') commands.push(h.command);
  }
  const text = commands.join('\n').replace(/\\/g, '/');
  return OWN_MARKERS.some((m) => text.includes(m));
}

/**
 * existing settings `hooks` + ours -> one table. Groups the user wrote are kept
 * untouched; GateTest's own (old or new) are replaced by the current ones.
 */
function mergeHooks(existing, ours) {
  const merged = {};
  const base = existing && typeof existing === 'object' ? existing : {};
  for (const [event, groups] of Object.entries(base)) {
    merged[event] = (Array.isArray(groups) ? groups : []).filter((g) => !isOwnGroup(g));
  }
  for (const [event, groups] of Object.entries(ours)) merged[event] = [...(merged[event] || []), ...groups];
  for (const event of Object.keys(merged)) if (!merged[event].length) delete merged[event];
  return merged;
}

module.exports = { settingsHooks, mergeHooks, isOwnGroup, PLUGIN_ROOT };
