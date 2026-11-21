'use strict';

/**
 * Release notes for the public /changelog page, derived from the generated
 * merge log (website/app/data/changelog.json, written by
 * scripts/generate-changelog.js). Nothing here is typed: a note exists only
 * because a real merge exists, and the page publishes by an ALLOW-LIST: a
 * merge appears only when a positive rule below says it is customer-facing.
 * Everything else is not itemised (counted, never rewritten into something it
 * was not, never hand-written).
 *
 * The positive rules (a merge must pass exactly one, then the lint):
 *   R1  conventional `feat` / `fix` / `perf` AND a scope in CUSTOMER_SCOPES
 *       (the customer surfaces: MCP, CLI, scans, hosted scan results, checkout
 *       pages, website pages).
 *   R2  the title leads with an engine module name (changelog.json
 *       `moduleNames`, from the registry) and carries no conventional type:
 *       a scanner rule or probe the customer gets.
 *   R3  the title leads with a named group of scanner rules (SCANNER_LEADS).
 * Never published, whatever they say: tooling, tests, hooks, queue and deploy
 * internals, refactors, reverts, release housekeeping, and `fix(<module>)`
 * precision tweaks (a past false alarm is not news).
 *
 * Security hardening is NOT itemised. A merge under R1 or outside every rule
 * whose title is about our own credential, session, payment, webhook, key,
 * password or rate-limit handling describes a past weakness; until the owner
 * rules on retrospective detail it collapses to one line per version,
 * "Security hardening (N changes)". R2/R3 are exempt: a new detection rule about
 * secrets is something the scanner offers, not a hole in our service.
 *
 * LAYER ZERO, the one the promise rests on: a selected line is published only if
 * it is in website/app/data/changelog-approved.json (keyed by the merge sha plus
 * the exact text) after a human or reviewer read it. A selected line that is not
 * approved is counted as not itemised and tests/release-notes.test.js fails until
 * it is added to `approved` or to `rejected` with a reason, so an unread line can
 * never reach the page. The keyword layers above are a second net, not the gate.
 *
 * tests/release-notes.test.js pins each rule with a control pair and lints the
 * OUTPUT over the real data.
 */

const { namesAnAiVendor, usesRetiredPhrase } = require('./public-copy-filter');
const { moduleLabel } = require('./module-label');

const PRODUCT_AREAS = ['engine', 'website', 'integrations', 'corpus'];
const MAX_NOTE_LENGTH = 240;
/** The npm reading in released.json is taken by hand (scripts/record-released-version.js): older than this, the page says so. */
const RELEASED_MAX_AGE_DAYS = 14;
const SECTION_ORDER = ['new', 'improved', 'fixed'];
const SECTION_LABEL = { new: 'New', improved: 'Improved', fixed: 'Fixed' };

/** R1: the customer surfaces a conventional feat/fix may name. One home; the test imports it. */
const CUSTOMER_SCOPES = new Set(['mcp', 'cli', 'scan', 'scan-status', 'hosted', 'checkout', 'website']);
const CUSTOMER_TYPES = new Set(['feat', 'fix', 'perf']);

/** R3: leads that name a group of scanner rules a customer receives. */
const SCANNER_LEADS = /^(?:security rules|webhook and retry rules|deploy rules|language rules|wordpress (?:modules|probes)|live and browser modules)$/i;

/** Titles about our own service's credentials, sessions, payments and patches (collapsed, not itemised). */
const HARDENING = /\b(?:auth\w*|sessions?|payments?|webhooks?|credentials?|tokens?|passwords?|keys?|rate-limit\w*|replay|ssrf|injection|csrf|xss|tenants?|traversal|bypass\w*|leak\w*|exposed|exposure|readable|disclos\w*|escalat\w*|takeover|unauthenticated|unauthori[sz]ed|spoof\w*|forg(?:e|ed|ery)|hijack\w*|ghsa-[\w-]+|cve-\d+-\d+)\b/i;
/** A scanner-rule title is about OUR service (a past weakness) when it also says something used to be wrong. */
const PAST_WEAKNESS = /\b(?:could|was|were|had|used to|no longer|fixed|patched|stopped|did not)\b/i;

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
  [/\badmin\b|\bworkflows?\b|\bnpm@|\bqueue-drain\b|\bgunzip\b|\bsystemd\b|\bwall clock\b|\bbackups?\b|\bflywheel\b|\bhooks?\b|\bqueues?\b|\bhung\b|\bworker thread\b|\bengine boot\b/i, 'internal tooling word'],
  [/`/, 'code snippet'],
  [/\bstage \d|\bCI run\b|\bE2E\b|^test fix|\bour own\b|\ballow-list\b|\bskills\b|\bbatch \d|\bscreenshots?\b|\bdefects?\b/i, 'internal project wording'],
  [/\w_\w/, 'identifier with an underscore'],
];

function internalReason(text) {
  for (const [re, reason] of INTERNAL_REFERENCES) if (re.test(text)) return reason;
  return null;
}

/** Strip bracket tags and trailing PR / KI / rule-id parentheticals. */
function stripNoise(title) {
  let t = String(title || '').trim();
  t = t.replace(/^(?:\[[^\]]*\]\s*)+/, '');
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t.replace(/\s*\((?:[^()]*(?:#\d+|\bKI\b|\bPR\b|stacked on|repair)[^()]*)\)\s*$/i, '').trim();
    t = t.replace(/\s*\([a-z]+(?:-[a-z]+)+\)\s*$/, '').trim(); // a trailing kebab-case rule id
    if (t === before) break;
  }
  return t;
}

const ACRONYMS = { mcp: 'MCP', api: 'API', cli: 'CLI', ci: 'CI', sql: 'SQL', ssrf: 'SSRF', wp: 'WordPress' };
function capitalScope(scope) {
  const low = scope.toLowerCase();
  return ACRONYMS[low] || scope.replace(/^./, (c) => c.toUpperCase());
}

/**
 * Classify one merge title. Pure.
 * @param {string} rawTitle
 * @param {{ moduleNames?: string[] }} [ctx]
 * @returns {{ section: 'new'|'improved'|'fixed', text: string, rule: 'R1'|'R2'|'R3' }
 *   | { hardening: true } | { omitted: string }}
 */
function classify(rawTitle, ctx = {}) {
  const stripped = stripNoise(rawTitle);
  if (!stripped) return { omitted: 'empty' };
  if (/^revert\b/i.test(stripped)) return { omitted: 'revert' };
  const moduleNames = new Set((ctx.moduleNames || []).map((n) => n.toLowerCase()));
  const conv = /^(\w+)(?:\(([^)]*)\))?!?:\s+(.+)$/.exec(stripped);
  const lead = /^([^:]{1,60}):\s+(.+)$/.exec(stripped);

  let rule = null;
  let section = 'improved';
  let text = stripped;
  if (conv && CUSTOMER_TYPES.has(conv[1].toLowerCase())) {
    const scope = (conv[2] || '').trim().toLowerCase();
    if (scope && moduleNames.has(scope.replace(/[^a-z0-9]/g, ''))) return { omitted: 'precision fix to a module' };
    if (scope && CUSTOMER_SCOPES.has(scope)) {
      rule = 'R1';
      section = conv[1].toLowerCase() === 'feat' ? 'new' : conv[1].toLowerCase() === 'fix' ? 'fixed' : 'improved';
      text = `${capitalScope(scope)}: ${conv[3]}`;
    }
  } else if (conv && /^(test|tests|docs|chore|ci|build|style|release|revert|merge)$/i.test(conv[1])) {
    return { omitted: `internal type ${conv[1]}` };
  } else if (lead && !conv) {
    return decideLead(lead, moduleNames);
  } else if (lead) {
    return decideLead([stripped, `${conv[1]}${conv[2] ? `(${conv[2]})` : ''}`, conv[3]], moduleNames);
  }

  if (rule === null) {
    // Not a customer-facing merge by any positive rule. Our own security fixes are counted, not itemised.
    if (HARDENING.test(stripped) && !internalReason(stripped.replace(HARDENING, '')) ) return { hardening: true };
    return { omitted: 'no positive rule' };
  }
  return finish(rule, section, text, HARDENING.test(text));
}

function decideLead(lead, moduleNames) {
  const name = lead[1].trim();
  const rest = lead[2];
  const key = name.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const aboutUs = HARDENING.test(`${name} ${rest}`) && PAST_WEAKNESS.test(rest);
  if (moduleNames.has(key) && /^[a-z]+(?:[A-Z][a-z0-9]*)*$/.test(name)) {
    return finish('R2', 'improved', `${moduleLabel(name)}: ${rest}`, aboutUs);
  }
  if (SCANNER_LEADS.test(name)) {
    return finish('R3', 'improved', `${name.replace(/^./, (c) => c.toUpperCase())}: ${rest}`, aboutUs);
  }
  if (HARDENING.test(`${name} ${rest}`) && !internalReason(`${name} ${rest}`.replace(HARDENING, ''))) return { hardening: true };
  return { omitted: 'no positive rule' };
}

function finish(rule, section, rawText, hardening) {
  let t = stripNoise(rawText).replace(/\.$/, '');
  if (!t || t.length > MAX_NOTE_LENGTH) return { omitted: 'empty or too long' };
  if (namesAnAiVendor(t) || usesRetiredPhrase(t)) return { omitted: 'vendor or retired phrase' };
  const reason = internalReason(t);
  if (reason) return { omitted: reason };
  if (hardening) return { hardening: true };
  return { section, text: t, rule };
}

/** 'approved' | 'rejected' | 'undecided' for one selected line (key: merge sha + exact text). */
function decisionFor(decisions, id, text) {
  const has = (list) => Array.isArray(list) && list.some((d) => d && d.id === id && d.text === text);
  if (decisions && has(decisions.rejected)) return 'rejected';
  if (decisions && has(decisions.approved)) return 'approved';
  return 'undecided';
}

/** Days since the npm reading was taken; null when there is none. */
function readingAgeDays(released, now) {
  const t = released && typeof released.checkedAt === 'string' ? Date.parse(released.checkedAt) : NaN;
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / 86_400_000));
}

function touchesProduct(entry) {
  const areas = entry && entry.areas && typeof entry.areas === 'object' ? Object.keys(entry.areas) : [];
  return areas.some((a) => PRODUCT_AREAS.includes(a));
}

function versionParts(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Is `version` released, by the npm reading in released.json?
 * 'released' | 'prepared' (newer than the published version) | 'unknown'
 * (no usable reading: never guessed as released).
 */
function releaseStatus(version, released) {
  const have = versionParts(released && released.version);
  const want = versionParts(version);
  if (!have || !want) return 'unknown';
  for (let i = 0; i < 3; i++) {
    if (want[i] !== have[i]) return want[i] < have[i] ? 'released' : 'prepared';
  }
  return 'released';
}

/**
 * Group merges into releases. An entry carrying `version` is the commit that
 * bumped it, so it and every older entry down to the next bump belong to that
 * version; entries newer than the newest bump are "Unreleased". The oldest group
 * is flagged `partial`: the merge log is cut at its limit.
 * @param {{ entries?: any[], currentVersion?: string|null, moduleNames?: string[] }} changelog
 * @param {{ version?: string, checkedAt?: string }|null} [released] released.json
 * @param {{ approved?: Array<{id:string,text:string}>, rejected?: Array<{id:string,text:string,reason:string}> }|null} [decisions]
 *   changelog-approved.json: without it NOTHING is itemised (fail closed).
 * @param {number} [now] epoch ms, for the age of the npm reading
 */
function buildReleaseNotes(changelog, released = null, decisions = null, now = Date.now()) {
  const entries = changelog && Array.isArray(changelog.entries) ? changelog.entries : [];
  const ctx = { moduleNames: changelog && Array.isArray(changelog.moduleNames) ? changelog.moduleNames : [] };
  const groups = [];
  let cur = { version: null, date: entries[0] ? entries[0].date : null, notes: [], hardening: 0 };
  let notItemised = 0;
  const undecided = [];
  const seen = new Set();
  for (const e of entries) {
    if (e.version) {
      groups.push(cur);
      cur = { version: e.version, date: e.date, notes: [], hardening: 0 };
    }
    const c = touchesProduct(e) ? classify(e.title, ctx) : { omitted: 'no product change' };
    if (c.hardening) { cur.hardening += 1; continue; }
    if ('omitted' in c) { notItemised += 1; continue; }
    const decided = decisionFor(decisions, e.sha, c.text);
    if (decided !== 'approved') {
      notItemised += 1;
      if (decided === 'undecided') undecided.push({ id: e.sha, text: c.text });
      continue;
    }
    const key = `${c.section}|${c.text.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cur.notes.push(c);
  }
  groups.push(cur);
  const releases = groups.map((g, i) => {
    const sections = SECTION_ORDER
      .map((id) => ({ id, label: SECTION_LABEL[id], items: g.notes.filter((n) => n.section === id).map((n) => n.text) }))
      .filter((s) => s.items.length > 0);
    return {
      version: g.version,
      status: g.version ? releaseStatus(g.version, released) : 'unreleased',
      date: g.date,
      sections,
      hardening: g.hardening,
      partial: i === groups.length - 1 && g.version !== null,
    };
  }).filter((r) => r.sections.length > 0 || r.hardening > 0);
  return {
    releases,
    notItemised,
    total: entries.length,
    releasedVersion: versionParts(released && released.version) ? released.version : null,
    releasedCheckedAt: released && typeof released.checkedAt === 'string' ? released.checkedAt : null,
    releasedAgeDays: readingAgeDays(released, now),
    releasedStale: (() => { const a = readingAgeDays(released, now); return a === null || a > RELEASED_MAX_AGE_DAYS; })(),
    undecided,
  };
}

module.exports = {
  buildReleaseNotes, classify, internalReason, releaseStatus, decisionFor, RELEASED_MAX_AGE_DAYS, PAST_WEAKNESS,
  INTERNAL_REFERENCES, CUSTOMER_SCOPES, CUSTOMER_TYPES, SCANNER_LEADS, HARDENING, SECTION_LABEL,
};
