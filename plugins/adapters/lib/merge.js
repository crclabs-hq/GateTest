'use strict';
/**
 * Merge GateTest's hook entries into an agent's existing `hooks` table
 * without touching anything the user wrote. Two shapes exist across the
 * agents (each agent's config.js says which it uses):
 *
 *   flat    { event: [ { command, ... } ] }                         Cursor, Windsurf
 *   nested  { event: [ { matcher?, hooks: [ { type, command } ] } ] }   Codex, Gemini
 *
 * Our entries are found by `marker` (the adapter's hook.js path), removed and
 * written back current, so running twice gives the same table (idempotent) and
 * a moved checkout replaces its old paths instead of stacking a second set.
 */
const { isOwnCommand } = require('./command');

function listFor(table, event) {
  const v = table[event];
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`hooks.${event} is not a list, so GateTest cannot merge into it; fix or remove it by hand`);
  return v;
}

/** The entries of one event that are not ours. */
function withoutOurs(list, shape, marker) {
  if (shape === 'flat') return list.filter((e) => !(e && isOwnCommand(e.command, marker)));
  const kept = [];
  for (const group of list) {
    if (!group || !Array.isArray(group.hooks)) { kept.push(group); continue; }
    const rest = group.hooks.filter((h) => !(h && isOwnCommand(h.command, marker)));
    if (rest.length === group.hooks.length) kept.push(group);
    else if (rest.length) kept.push({ ...group, hooks: rest });
  }
  return kept;
}

/**
 * @param {object|undefined} existing  the file's current `hooks` value
 * @param {object} ours                event -> entries (same shape); {} removes ours
 */
function mergeHooks(existing, ours, { shape, marker }) {
  if (existing !== undefined && (existing === null || typeof existing !== 'object' || Array.isArray(existing))) {
    throw new Error('"hooks" is not an object, so GateTest cannot merge into it; fix or remove it by hand');
  }
  const base = existing || {};
  const merged = {};
  for (const event of Object.keys(base)) {
    const before = listFor(base, event);
    const kept = withoutOurs(before, shape, marker);
    // An event that held only our entries goes away with them; a list the user left empty stays.
    if (kept.length || !before.length) merged[event] = kept;
  }
  for (const [event, entries] of Object.entries(ours)) merged[event] = [...(merged[event] || []), ...entries];
  return merged;
}

module.exports = { mergeHooks, withoutOurs };
