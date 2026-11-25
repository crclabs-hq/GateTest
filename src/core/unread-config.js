/**
 * Config files GateTest does not read (Doctrine #1 and #6: say what was not read).
 *
 * The engine reads `.gatetest.json` and `.gatetest/config.json` only
 * (src/core/config.js `_loadConfig`). A repo that also carries
 * `gatetest.config.json`, `.gatetestrc` and the like has settings that do
 * nothing, and nobody was told (Merjax, `severityOverrides.moneyFloat`).
 * This module finds those files and, for the JSON forms, turns a
 * `severityOverrides` map into a suggested `.gatetest.json` snippet. It never
 * applies anything from them, and never executes a `.js` file.
 */

const fs = require('fs');
const path = require('path');

// Names a person plausibly expects to work. `.gatetest.json` is NOT here: it is read.
const UNREAD_CONFIG_NAMES = Object.freeze([
  'gatetest.config.json',
  'gatetest.config.js',
  'gatetest.config.cjs',
  'gatetest.config.mjs',
  'gatetest.json',
  '.gatetestrc',
  '.gatetestrc.json',
  '.gatetestrc.js',
]);

const PLAIN_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;
const MAX_BYTES = 256 * 1024;

/** Parse a JSON-shaped unread file; null when it is code, unreadable or not an object. */
function readJsonObject(file) {
  if (/\.(c|m)?js$/.test(file)) return null;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return null;
    const v = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { // error-ok — a file we cannot parse still gets the "not read" note, only without a snippet
    return null;
  }
}

/** `severityOverrides` as `modules.<name>.severity` lines (a suggestion, never applied). */
function suggestFromSeverityOverrides(parsed) {
  const map = parsed && parsed.severityOverrides;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const modules = {};
  for (const [name, value] of Object.entries(map)) {
    if (PLAIN_KEY.test(name) && typeof value === 'string') modules[name] = { severity: value };
  }
  return Object.keys(modules).length ? { modules } : null;
}

/**
 * @param {string} projectRoot
 * @returns {Array<{file:string, message:string, suggestion:object|null}>}
 */
function findUnreadConfigFiles(projectRoot) {
  const out = [];
  for (const file of UNREAD_CONFIG_NAMES) {
    const full = path.join(projectRoot, file);
    let isFile = false;
    try { isFile = fs.statSync(full).isFile(); } catch { isFile = false; } // error-ok — absent is the normal case
    if (!isFile) continue;
    const suggestion = suggestFromSeverityOverrides(readJsonObject(full));
    let message = `${file} is not read; GateTest reads .gatetest.json (or .gatetest/config.json), so its settings have no effect on this scan`;
    if (suggestion) {
      const first = Object.entries(suggestion.modules)[0];
      message += `. Move its severityOverrides into .gatetest.json as modules.<name>.severity, for example `
        + `\`severityOverrides.${first[0]}: ${first[1].severity}\` becomes \`modules.${first[0]}.severity: ${first[1].severity}\`: `
        + JSON.stringify(suggestion);
    }
    out.push({ file, message, suggestion });
  }
  return out;
}

module.exports = { UNREAD_CONFIG_NAMES, findUnreadConfigFiles, suggestFromSeverityOverrides };
