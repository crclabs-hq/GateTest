'use strict';
/**
 * INLINE SUPPRESSION MARKERS: the one predicate (AUDIT-1, review blocker 2).
 *
 * A comment in the scanned source (`// secrets-ok`, `// error-ok`, `// no-slop-ok`, ...) tells a module
 * "this line is reviewed". For the repository owner's own run that is their false-positive control. In an
 * UNTRUSTED scan the author is grading their own homework, so the marker is NOT honoured: the finding is
 * reported at its real severity and the marker is counted (`summary.trust.inlineMarkers`, named in the
 * disclosure). Every module that tests a marker passes the match through `honoured`; a module with its own
 * regex wraps it with `marker`. `tests/audit-gate-inline-markers.test.js` fails if a source file tests a
 * marker name without importing this file.
 *
 * The scope (who runs, trusted or not, the ledger) comes from trust-context's `markerScope`, set by the
 * runner around each module; outside a runner there is no scope and a marker is honoured (a unit test
 * calling a module directly, the owner's local run).
 */

const { markerScope } = require('./trust-context');
const { literalKindAt } = require('./source-strip');

/** Every module-level marker name. One home; the tripwire test reads it. Foreign markers live in foreign-markers.js. */
const INLINE_MARKERS = Object.freeze([
  'secrets-ok', 'error-ok', 'gatetest-fire-and-forget', 'no-slop-ok', 'code-quality-ok', 'quality:file-length-ok', 'hardcoded-url-ok',
  'web-headers-ok', 'gatetest-pattern-ok', 'gatetest-self-pattern', 'idor-ok', 'hallucination-ok', 'trpc-ok', 'zod-ok', 'monorepo-ok',
  'undefined-ref-ok', 'taint-ok', 'tls-ok', 'cookie-ok', 'cron-ok', 'datetime-ok', 'money-float-ok', 'redos-ok', 'flag-ok',
  'async-iteration-ok', 'claude-ok', 'forensic-ok', 'pii-ok', 'data-ok', 'delivery-ok', 'import-cycle-ok', 'error-detail-ok',
  'bun-timeout-ok', 'gatetest:swallow-ok', 'retired-ok', 'pr-size-ok', 'sql-ok', 'n-plus-one-ok', 'auth-public', 'no-auth',
]);

/**
 * Was `name` found, and may the module act on it? Records the hit in the run's ledger.
 * @param {string} name     a name from INLINE_MARKERS
 * @param {boolean} present the module's own match of the marker in the source
 * @returns {boolean} true only when the marker is present AND this scan honours it
 */
function honoured(name, present) {
  if (!present) return false;
  const s = markerScope();
  if (!s || !s.ledger) return true;
  const bucket = s.untrusted ? s.ledger.notHonoured : s.ledger.honoured;
  const byModule = bucket[s.module] || (bucket[s.module] = {});
  byModule[name] = (byModule[name] || 0) + 1;
  return !s.untrusted;
}

/**
 * A marker that must carry a reason: `// sql-ok: <reason>`. It applies to its own line, or to the line directly
 * below it when it sits on a line of its own (a trailing marker on other code never vouches for the next line).
 * A bare `// sql-ok` suppresses nothing; the caller reports it. Reasoned markers pass through `honoured`.
 * The marker counts only inside a real comment: `//` or `/*` whose position the one stripper
 * (source-strip `literalKindAt`) calls a comment, never a string, template or regex that merely contains the text.
 * @param {string} name     a name from INLINE_MARKERS
 * @param {string[]} lines  the file's raw lines
 * @param {number} idx      0-based index of the finding's line
 * @param {string[]} masked the same file through `maskSource`, line for line
 * @returns {{state: 'none'|'bare'|'reasoned', line: number}} `line` is the 1-based line of the marker
 */
function reasonedMarkerAt(name, lines, idx, masked) {
  const after = new RegExp(`\\s*${name}(?![\\w-])(?:\\s*:\\s*([^\\s*][^\\n]*))?\\s*(?:\\*/)?\\s*(?:$|\\S)`, 'y');
  let bare = { state: 'none', line: 0 };
  for (const at of [idx, idx - 1]) {
    const text = lines[at];
    if (typeof text !== 'string') continue;
    const m = commentMarker(text, at, lines, masked, after, at !== idx);
    if (!m) continue;
    if (m[1]) {
      if (honoured(name, true)) return { state: 'reasoned', line: at + 1 };
    } else if (bare.state === 'none') bare = { state: 'bare', line: at + 1 };
  }
  return bare;
}

/** The marker's match inside a real comment on line `at`, or null. `ownLine`: the comment must open the line. */
function commentMarker(text, at, lines, masked, after, ownLine) {
  const open = /\/\/|\/\*/g;
  let t;
  while ((t = open.exec(text)) !== null) {
    if (ownLine && text.slice(0, t.index).trim() !== '') return null;
    if (literalKindAt(lines, masked, at, t.index) !== 'comment') continue;
    after.lastIndex = t.index + 2;
    const m = after.exec(text);
    if (m) return m;
  }
  return null;
}

/**
 * Does the scan this code runs in honour inline markers? True outside a runner (the owner's local use), false in an
 * untrusted scan. A process-level cache whose value depends on a marker MUST key on this (import-graph fileEdgeCache).
 */
function honoursMarkers() {
  const s = markerScope();
  return !s || !s.ledger || !s.untrusted;
}

/** `marker('cookie-ok', /\bcookie-ok\b/)`: a drop-in for the module's own regex, where only `.test` is used. */
function marker(name, re) {
  return Object.freeze({ source: re.source, test: (text) => honoured(name, re.test(text)) });
}

/** A fresh ledger for one run. */
function newLedger() {
  return { honoured: {}, notHonoured: {} };
}

/** The ledger as `[{module, marker, count}]` per side. */
function tally(ledger) {
  const flat = (bucket) => Object.entries(bucket || {}).flatMap(([module, ms]) => Object.entries(ms).map(([m, count]) => ({ module, marker: m, count })));
  return { honoured: flat(ledger && ledger.honoured), notHonoured: flat(ledger && ledger.notHonoured) };
}

/**
 * A run's marker tallies: the module markers from the ledger plus the foreign markers (`gitleaks:allow`,
 * `nosec`, ...) the runner's foreign-marker pass honoured or did not honour, per module and marker.
 * @param {object} ledger  from newLedger()
 * @param {Array<{module: string, checks: Array}>} results
 */
function runTally(ledger, results) {
  const t = tally(ledger);
  const add = (list, module, name) => {
    const hit = list.find((e) => e.module === module && e.marker === name);
    if (hit) hit.count += 1; else list.push({ module, marker: name, count: 1 });
  };
  for (const r of results || []) {
    for (const c of (r && r.checks) || []) {
      const fm = c && c.foreignMarker;
      if (!fm || !Array.isArray(fm.markers)) continue;
      if (fm.status === 'honoured') for (const m of fm.markers) add(t.honoured, r.module, m);
      if (fm.status === 'not-honoured') for (const m of fm.markers) add(t.notHonoured, r.module, m);
    }
  }
  return t;
}

module.exports = { INLINE_MARKERS, honoursMarkers, honoured, marker, reasonedMarkerAt, newLedger, tally, runTally };
