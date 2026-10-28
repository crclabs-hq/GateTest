'use strict';
/**
 * The shell command an agent's hook config runs: `node "<hook.js>" <event>`.
 * The path sits inside "..." in a shell command (and inside a JSON string), so
 * backslashes become forward slashes (node accepts them on Windows) and the
 * characters a double-quoted shell word still interprets are escaped.
 */
function hookCommand(hookJs, event) {
  const shellSafe = String(hookJs).replace(/\\/g, '/').replace(/(["$`\\])/g, '\\$1');
  return `node "${shellSafe}" ${event}`;
}

/** Does this command line run one of ours? `marker` is e.g. "plugins/adapters/cursor/hook.js". */
const isOwnCommand = (command, marker) => typeof command === 'string'
  && command.replace(/\\/g, '/').replace(/\\(["$`])/g, '$1').includes(marker);

module.exports = { hookCommand, isOwnCommand };
