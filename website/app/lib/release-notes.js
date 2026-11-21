'use strict';

/**
 * Release notes for the public /changelog page, derived from the generated
 * merge log (website/app/data/changelog.json, written by
 * scripts/generate-changelog.js). Nothing here is typed: a note exists only
 * because a real merge exists, and a merge that cannot be said in customer
 * words is OMITTED (counted, never rewritten into something it was not).
 *
 * The merge log is the team's record: titles carry sibling-repository
 * references, local paths, environment-variable names and Known Issue numbers.
 * This module is the one public filter between that log and a customer:
 *   1. an entry must have touched the product (engine, website, integrations,
 *      corpus), not only tests, docs or tooling;
 *   2. the title is stripped of bracket tags, conventional-commit prefixes and
 *      trailing PR / Known Issue parentheticals;
 *   3. what is left must pass INTERNAL_REFERENCE checks, or the entry is dropped.
 * tests/release-notes.test.js lints the OUTPUT over the real data, so a new
 * internal shape that slips through fails the build, not a customer's eyes.
 */

const { namesAnAiVendor, usesRetiredPhrase } = require('./public-copy-filter');

const PRODUCT_AREAS = ['engine', 'website', 'integrations', 'corpus'];
const MAX_NOTE_LENGTH = 240;

const SECTION_ORDER = ['new', 'improved', 'fixed'];
const SECTION_LABEL = { new: 'New', improved: 'Improved', fixed: 'Fixed' };

/** Conventional-commit types that are never customer-facing. */
const INTERNAL_TYPES = new Set(['test', 'tests', 'docs', 'chore', 'ci', 'build', 'style', 'release', 'revert', 'merge']);
/** Scopes that name internal machinery, whatever the type. */
const INTERNAL_SCOPES = /^(?:box|deploy|e2e|heavy|handoff|board|medic|lint|website-lint|trainer|stats|test[\w -]*|ci[\w -]*)$/i;

/** Shapes that mark a title as written for the team. One home; the lint test imports it. */
const INTERNAL_REFERENCES = [
  [/#\d+/, 'pull-request number'],
  [/\bPR\s*\d+/i, 'pull-request number'],
  [/\bKI\s*#?\d+/i, 'Known Issue number'],
  [/\bGT-[\w.]+/i, 'plan item id'],
  [/\bADR-?\d+/i, 'design-record id'],
  [/\b(?:sazvy|tallrig|vapron|zoobicon|alecrae|crontech|gluecron|coolify|traefik|vultr|neon)\b/i, 'sibling repository or infrastructure name'], // retired-ok: the filter must name the retired and sibling names it removes from public copy
  [/\bgatetest-\d+\b|\bbox\s*\d+\b/i, 'host name'],
  [/\b(?:src|bin|tests?|docs|scripts|website|app|lib|api|integrations|infra|reliability-corpus)\/[\w./-]*/i, 'file path'],
  [/(?:^|[\s(`])\.(?:local|claude|gluecron|merjax|github|gatetest)\b/i, 'dot-directory'],
  [/\b[\w-]+\.(?:js|mjs|cjs|ts|tsx|json|jsonl|md|ya?ml|sh|sql|py|env|toml|lock)(?::\d+)?\b/i, 'file name'],
  [/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, 'environment variable'],
  [/\b[0-9a-f]{7,40}\b/, 'commit hash'],
  [/\b(?:handoff|orchestrator|medic|worktree|lease|stacked on|nightly red|red main|merge gate|repair|LEAD-)/i, 'internal process word'],
  [/\badmin\b|\bworkflows?\b|\bnpm@|\bqueue-drain\b|\bgunzip\b|\bsystemd\b|\bwall clock\b|\bbackups?\b|\bflywheel\b/i, 'internal tooling word'],
  [/`/, 'code snippet'],
  [/\bstage \d|\bCI run\b|\bE2E\b|^test fix|\bour own\b|\ballow-list\b|\bskills\b|\bbatch \d/i, 'internal project wording'],
  [/\w_\w/, 'identifier with an underscore'],
];

function internalReason(text) {
  for (const [re, reason] of INTERNAL_REFERENCES) if (re.test(text)) return reason;
  return null;
}

const ACRONYMS = { mcp: 'MCP', api: 'API', ci: 'CI', pr: 'PR', sql: 'SQL', ssrf: 'SSRF', wp: 'WordPress' };
function capitalScope(scope) {
  const low = scope.toLowerCase();
  return ACRONYMS[low] || scope.replace(/^./, (c) => c.toUpperCase());
}

/** Strip bracket tags and trailing PR / KI parentheticals. */
function stripNoise(title) {
  let t = String(title || '').trim();
  t = t.replace(/^(?:\[[^\]]*\]\s*)+/, '');
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t.replace(/\s*\((?:[^()]*(?:#\d+|\bKI\b|\bPR\b|stacked on|repair)[^()]*)\)\s*$/i, '').trim();
    if (t === before) break;
  }
  return t;
}

/**
 * One customer-facing note from a merge title, or null with the reason it was
 * omitted. Pure.
 * @returns {{ section: 'new'|'improved'|'fixed', text: string } | { omitted: string }}
 */
function noteFromTitle(rawTitle) {
  let t = stripNoise(rawTitle);
  if (/^revert\b/i.test(t)) return { omitted: 'revert' };
  let section = 'improved';
  const m = /^(\w+)(?:\(([^)]*)\))?!?:\s+(.+)$/.exec(t);
  if (m) {
    const type = m[1].toLowerCase();
    if (INTERNAL_TYPES.has(type)) return { omitted: `internal type ${type}` };
    if (m[2] && INTERNAL_SCOPES.test(m[2].trim())) return { omitted: `internal scope ${m[2]}` };
    if (type === 'feat') section = 'new';
    else if (type === 'fix') section = 'fixed';
    t = m[2] ? `${capitalScope(m[2].trim())}: ${m[3]}` : m[3];
  } else if (/^fix\b/i.test(t)) {
    section = 'fixed';
  }
  t = stripNoise(t).replace(/^./, (c) => c.toUpperCase()).replace(/\.$/, '');
  if (!t || t.length > MAX_NOTE_LENGTH) return { omitted: 'empty or too long' };
  if (namesAnAiVendor(t) || usesRetiredPhrase(t)) return { omitted: 'vendor or retired phrase' };
  const reason = internalReason(t);
  if (reason) return { omitted: reason };
  return { section, text: t };
}

function touchesProduct(entry) {
  const areas = entry && entry.areas && typeof entry.areas === 'object' ? Object.keys(entry.areas) : [];
  return areas.some((a) => PRODUCT_AREAS.includes(a));
}

/**
 * Group merges into releases. An entry carrying `version` is the commit that
 * bumped it, so it and every older entry down to the next bump belong to that
 * version; entries newer than the newest bump are "since" the current release.
 * The oldest group is flagged `partial`: the merge log is cut at its limit.
 * @param {{ entries?: any[], currentVersion?: string|null }} changelog
 */
function buildReleaseNotes(changelog) {
  const entries = changelog && Array.isArray(changelog.entries) ? changelog.entries : [];
  const groups = [];
  let cur = { version: null, date: entries[0] ? entries[0].date : null, since: (changelog && changelog.currentVersion) || null, notes: [] };
  let omitted = 0;
  const seen = new Set();
  for (const e of entries) {
    if (e.version) {
      groups.push(cur);
      cur = { version: e.version, date: e.date, since: null, notes: [] };
    }
    const note = touchesProduct(e) ? noteFromTitle(e.title) : { omitted: 'no product change' };
    if ('omitted' in note) { omitted += 1; continue; }
    const key = `${note.section}|${note.text.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cur.notes.push(note);
  }
  groups.push(cur);
  const releases = groups.map((g, i) => {
    const sections = SECTION_ORDER
      .map((id) => ({ id, label: SECTION_LABEL[id], items: g.notes.filter((n) => n.section === id).map((n) => n.text) }))
      .filter((s) => s.items.length > 0);
    return {
      version: g.version, since: g.since, date: g.date, sections,
      partial: i === groups.length - 1 && g.version !== null,
    };
  }).filter((r) => r.sections.length > 0);
  return { releases, omitted, total: entries.length };
}

module.exports = { buildReleaseNotes, noteFromTitle, internalReason, INTERNAL_REFERENCES, SECTION_LABEL };
