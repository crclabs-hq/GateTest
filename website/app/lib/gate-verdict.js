'use strict';

/**
 * THE gate verdict — one function, every host.
 *
 * Before this file, each host callback decided pass/fail on its own and both
 * got it wrong in opposite directions (measured 2026-09-02):
 *
 *   github-callback   read `module.checks` as an array of severities; the
 *                     engine emits `checks: <number>`, so strict mode could
 *                     NEVER go red. A dashboard light.
 *   gluecron-callback the .js failed on `totalIssues > 0`, but a sibling
 *                     `.ts` shadowed it in every bundle and posted "passed"
 *                     for any completed scan. In production the Gluecron
 *                     gate could never go red either. (Corrected
 *                     2026-09-01; the .ts is gone and
 *                     tests/lib-basename-collision.test.js guards it.)
 *
 * Neither used what the engine had already worked out: confidence-scored
 * `blocking` (doc/test/fixture/comment/string-literal multipliers against
 * BLOCK_THRESHOLD), cross-module de-duplication, `.gatetestignore`
 * suppression, and `inDiff` attribution against the base commit.
 *
 * What this verdict enforces, in strict/admin mode:
 *
 *   1. Only BLOCKING findings fail — error severity AND confident. A
 *      low-confidence error (a secret shape inside a docstring, eval() in a
 *      block comment) is shown, never enforced.
 *   2. Only findings IN THIS CHANGE fail, when the scan knew the base commit.
 *      Pre-existing blocking findings are counted and named in the comment
 *      but do not fail the check. "Old code counted as new" is the complaint
 *      every quality gate has had open for years; a gate that blocks a
 *      one-line PR for a bug in a file it never touched is blocking the wrong
 *      person. With no base (first push, force-push, unreadable base) the
 *      whole repo is enforced — that is the honest fallback, and the verdict
 *      says so in `attributed`.
 *   3. Advisory mode never fails on findings. The counts are still computed
 *      so the comment can say what strict mode WOULD have done.
 *   4. A scan that did not complete is 'error' in every mode — that is a
 *      GateTest problem, never a green tick.
 *
 * Source of truth, in order (the first available wins):
 *   registry  `findings[]` + `findingSummary`  — CLI engine; carries
 *             blocking / duplicateOf / inDiff per finding
 *   engine    `engineMeta.gateStatus`          — CLI engine, whole repo
 *   legacy    `modules[].checks[]` severities or `modules[].status`
 *             — the in-memory runTier fallback and hand-built results
 *
 * Pure. No I/O. Both host callbacks and the tests read from here.
 */

// ONE definition of the budget-cut sentence and the state names: the engine's
// own gate-status.js (the console banner and the CLI summary use the same).
const { unreadCauseText } = require('./oversize-read');
const { moduleLabel } = require('./module-label');
const { customerReason, customerCoverageCause, customerRuleId, customerNotChecked, PHRASES } = require('./not-checked-copy');
const { ruleIdentity } = require('../../../src/core/rule-identity.js');
const { budgetVerdictSentence, cutStatusOf, gradeWithheldReason, GATE_LABELS, GATE_SHAPES, BUDGET_SKIP_REASON } = require('../../../src/core/gate-status.js');

const { LICENSED_MODULE_IDS } = require('./licensed-entitlement');
const { DEFAULT_MAX_FILE_BYTES } = require('./snapshot-limits');

const ENFORCING_MODES = new Set(['strict', 'admin']);

/**
 * Was this scan cut short by its time budget? `'PARTIAL'` (some modules never
 * started), `'NOT_CHECKED'` (none did) or null. Read from the engine's own
 * verdict, `engineMeta.gateStatus`; a result without one (the in-memory
 * fallback, hand-built results) is null.
 *
 * @param {object} scanResult
 * @returns {'PARTIAL'|'NOT_CHECKED'|null}
 */
function budgetStatusOf(scanResult) {
  // The ranking (a cut outranks report-only) is gate-status.js's, not ours.
  return cutStatusOf(scanResult && scanResult.engineMeta);
}

/**
 * What a STORED paid scan remembers of a crash (Stripe metadata has no module
 * list): `engineMeta.crashed` = `{count, total, names}`, written by
 * `gateMetadataParams` and read back by `engineMetaFromMetadata`. Null for a
 * live result or a scan that stored none.
 */
function storedCrashOf(scanResult) {
  const c = scanResult && scanResult.engineMeta && scanResult.engineMeta.crashed;
  if (!c || typeof c !== 'object' || !(c.count > 0)) return null;
  return { count: c.count, total: typeof c.total === 'number' ? c.total : c.count, names: Array.isArray(c.names) ? c.names.map(String) : [] };
}

/**
 * The modules that threw or timed out and recorded no finding behind it: the
 * `crashed` stamp cli-engine-runner.js `translateResult` puts on the envelope
 * (GT-F.15 review, PR 7332). ONE definition of "did not complete": the PR
 * comment's line, the public-comment gate and the verdict below all read it
 * here, never `m.crashed` again. A result that carries no module list but a
 * stored crash (a replayed paid scan, GT-F.94) answers from that, by name.
 *
 * @param {object} scanResult
 * @returns {Array<{name: string, reason: string}>}
 */
function crashedModulesOf(scanResult) {
  const modules = Array.isArray(scanResult && scanResult.modules) ? scanResult.modules : [];
  const live = modules.filter((m) => m && m.crashed).map((m) => ({ name: String(m.name), reason: neutralReason(String(m.crashed)) }));
  if (live.length > 0) return live;
  const stored = storedCrashOf(scanResult);
  return stored ? stored.names.map((name) => ({ name, reason: 'did not complete' })) : [];
}

/**
 * The modules that could not look here, or at part of their job, whatever they found (`notChecked`, stamped by
 * cli-engine-runner.js `translateResult` from the engine's skipKind 'not_checked' and its partial markers). Not a crash (that is `crashedModulesOf`) and not a licensed module (its own sentence,
 * licensed-entitlement.js). A clean result that carries one is never read as "everything checked" (Doctrine 1, 6).
 *
 * @param {object} scanResult
 * @returns {Array<{name: string, reason: string}>}
 */
function notCheckedModulesOf(scanResult) {
  const modules = Array.isArray(scanResult && scanResult.modules) ? scanResult.modules : [];
  return modules
    .filter((m) => m && m.notChecked && !m.crashed && !LICENSED_MODULE_IDS.includes(m.name))
    .map((m) => ({ name: String(m.name), reason: neutralReason(String(m.notChecked)), skipReason: m.skipReason, ...(Array.isArray(m.notCheckedReasons) ? { notCheckedReasons: m.notCheckedReasons.map((t) => neutralReason(String(t), Infinity)) } : {}), ...(Array.isArray(m.notCheckedKinds) ? { notCheckedKinds: m.notCheckedKinds } : {}) }));
}

/** The longest a not-checked reason runs in a status line or comment before it is cut. */
const NOT_CHECKED_REASON_MAX = 160;

/**
 * THE one place a module's not-checked reason becomes customer copy (PR comment, status, Merjax summary).
 * A reason that names an AI vendor, a model or a key variable ("set ANTHROPIC_API_KEY") says only that the
 * it was not checked, whatever module wrote it (public copy is vendor-neutral). A long reason is cut at a
 * token boundary with an ellipsis, never mid-word ("lodash@4.17.20" is never "lodash@4.").
 */
function neutralReason(raw, max = NOT_CHECKED_REASON_MAX) {
  const text = raw.replace(/^NOT CHECKED:\s*/, '').replace(/\s+/g, ' ').trim();
  if (/\b(claude|anthropic|fable|sonnet|opus|haiku|openai|gpt-?\d)\b|\b[A-Z][A-Z0-9]*_API_KEY\b|\bAPI[ _]?key\b/i.test(text)) return PHRASES.unavailable;
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  // Cut at the last space only when the next character would continue a token.
  const cut = /\s/.test(text[max]) ? head : head.slice(0, Math.max(head.lastIndexOf(' '), 1));
  return `${cut.replace(/[\s,;:(]+$/, '')} …`;
}

/** One sentence naming them, or null: "Not checked: `cveFeed` (reason) — not a full pass." */
function notCheckedSentence(scanResult) {
  const list = notCheckedModulesOf(scanResult);
  if (list.length === 0) return null;
  const shown = list.slice(0, 3).map((m) => `\`${m.name}\` (${customerNotChecked(m)})`).join(', ') + (list.length > 3 ? `, +${list.length - 3} more` : '');
  return `Not checked: ${shown} — the rest ran; this is not a full pass`;
}

/**
 * How many modules did not complete, out of how many: from the module list
 * when there is one, else from the stored crash. A stored name list may be
 * truncated, so the count comes from `count`, never from the names.
 *
 * @param {object} scanResult
 * @returns {{crashed:number, total:number}}
 */
function crashCountsOf(scanResult) {
  const modules = Array.isArray(scanResult && scanResult.modules) ? scanResult.modules : [];
  const live = modules.filter((m) => m && m.crashed).length;
  if (live > 0) return { crashed: live, total: modules.length };
  const stored = storedCrashOf(scanResult);
  return stored ? { crashed: stored.count, total: stored.total } : { crashed: 0, total: modules.length };
}

/**
 * Modules that finished, of `total` listed: a module that did not complete is
 * never counted as scanned (GT-F.94).
 *
 * @param {object} scanResult
 * @param {number} total
 * @returns {number}
 */
function completedModulesOf(scanResult, total) {
  return Math.max(0, total - crashCountsOf(scanResult).crashed);
}

/**
 * Did a module fail to complete, and how much is left? Coverage the engine did
 * not vouch for is the same state as a budget cut (Doctrine #1, GT-F.94): the
 * engine's own gate reads BLOCKED for a crash, but the findings registry (what
 * the verdict reads) holds nothing, so before this a crash-only hosted scan got
 * a `success` status and a "Passed" headline. `'PARTIAL'` when some module
 * completed, `'NOT_CHECKED'` when none did, null when none crashed.
 *
 * @param {object} scanResult
 * @returns {'PARTIAL'|'NOT_CHECKED'|null}
 */
function crashStatusOf(scanResult) {
  const { crashed, total } = crashCountsOf(scanResult);
  if (crashed === 0) return null;
  return total > crashed ? 'PARTIAL' : 'NOT_CHECKED';
}

/**
 * The files the git host refused or failed to serve (429, 5xx, timeout,
 * network), after the loader's bounded retries: `scanResult.readCoverage`,
 * written by scan-executor from gluecron-client.ts `loadRepoFiles`. A refused
 * read is unread, never "absent": the verdict built on the rest is partial
 * (or not checked when nothing was read), not a pass. Null when every file
 * the scan asked for was read.
 *
 * @param {object} scanResult
 * @returns {{unread:number, intended:number, statuses:object}|null}
 */
function readCoverageOf(scanResult) {
  const rc = scanResult && scanResult.readCoverage;
  if (!rc || typeof rc !== 'object' || !(rc.unread > 0)) return null;
  const intended = Math.max(Number(rc.intended) || 0, Number(rc.unread));
  return { unread: Number(rc.unread), intended, statuses: rc.statuses && typeof rc.statuses === 'object' ? rc.statuses : {} };
}

/** `'PARTIAL'` when some files were read, `'NOT_CHECKED'` when none was, null when all were. */
function readStatusOf(scanResult) {
  const rc = readCoverageOf(scanResult);
  if (!rc) return null;
  return rc.unread >= rc.intended ? 'NOT_CHECKED' : 'PARTIAL';
}

/** The one sentence for a scan whose file reads were refused. Says partial / not checked, never passed. */
function readVerdictSentence(scanResult, opts = {}) {
  const rc = readCoverageOf(scanResult);
  if (!rc) return null;
  // The first run's unreadable files were all the deadline's: the worker has
  // re-queued the job once, so the sentence says so (the "Partial:" prefix and
  // "could not be read from the git host" are matched by the host: keep them).
  const retry = opts.retrying ? ' · retrying the unread files' : '';
  const codes = Object.entries(rc.statuses).map(([k, n]) => `${/^\d+$/.test(k) ? 'HTTP ' : ''}${k} x${n}`).join(', ');
  const why = codes ? ` (${codes})` : '';
  if (readStatusOf(scanResult) === 'NOT_CHECKED') {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: none of ${rc.intended} files could be read from the git host${why} — nothing was inspected, this is not a pass${retry}.`;
  }
  return `${GATE_SHAPES.PARTIAL} Partial: ${rc.unread} of ${rc.intended} files could not be read from the git host${why} — findings cover only the files that were read, this is not a pass${retry}.`;
}

/**
 * Is every unreadable file of this scan the deadline's (transient: a re-read can
 * succeed)? False for no read gap, and for any other status (404, too large, ...),
 * which a re-read would answer identically. The one definition the worker retries by.
 */
function isDeadlineReadPartial(scanResult) {
  const rc = readCoverageOf(scanResult);
  if (!rc) return false;
  const keys = Object.keys(rc.statuses);
  return keys.length > 0 && keys.every((k) => k === 'deadline');
}

/**
 * The structured read-partial facts the git host matches on instead of text:
 * `{cause, unread, attempted, retrying}`, or null when no file read was refused.
 * `cause` is 'deadline' when every gap was the deadline's, else the most common
 * other read status.
 */
function readPartialOf(scanResult, opts = {}) {
  const rc = readCoverageOf(scanResult);
  if (!rc) return null;
  let cause = 'deadline';
  if (!isDeadlineReadPartial(scanResult)) {
    const others = Object.entries(rc.statuses).filter(([k]) => k !== 'deadline').sort((a, b) => b[1] - a[1]);
    cause = others.length ? others[0][0] : 'unknown';
  }
  return { cause, unread: rc.unread, attempted: rc.intended, retrying: Boolean(opts.retrying) };
}

/**
 * Was this scan's coverage cut — by the time budget, or by a module that did
 * not complete? The budget's own verdict outranks a crash (it names the larger
 * gap). `'PARTIAL'`, `'NOT_CHECKED'` or null.
 *
 * @param {object} scanResult
 * @returns {'PARTIAL'|'NOT_CHECKED'|null}
 */
function partialStatusOf(scanResult) {
  return budgetStatusOf(scanResult) || crashStatusOf(scanResult) || readStatusOf(scanResult);
}

/**
 * Did the full engine NOT run this scan? The in-memory fallback runs a subset
 * of the modules, so a result from it is `engine !== 'cli'` and is never a
 * full pass. ONE definition: the PR comment, the commit status and the Gluecron
 * payload all read it from here (GT-F.15 review follow-up: the comment headlined
 * "Passed — partial scan (engine fallback)").
 *
 * @param {object} scanResult
 * @returns {boolean}
 */
function isEngineFallback(scanResult) {
  return typeof (scanResult && scanResult.engine) === 'string' && scanResult.engine !== 'cli';
}

/**
 * The one sentence for an engine-fallback scan, or null for a full-engine one.
 * It says partial and not checked — never passed.
 *
 * @param {object} scanResult
 * @param {number} [moduleCount]  modules the fallback ran (default: from `modules`)
 * @returns {string|null}
 */
function fallbackSentence(scanResult, moduleCount) {
  if (!isEngineFallback(scanResult)) return null;
  const n = typeof moduleCount === 'number' ? moduleCount : (Array.isArray(scanResult.modules) ? scanResult.modules.length : 0);
  return `Partial scan, not a pass: the full engine was unavailable, so an in-memory fallback ran ${n} module${n === 1 ? '' : 's'} and the rest were not checked. Findings are a subset.`;
}

/**
 * A changed file the capped read did not load (`changedAllRead === false`, set by
 * scan-executor.ts) means the verdict says nothing about that file: not a pass
 * (Doctrine 6). `true` (every changed path read) and `null` (no base known) are
 * not this. `changedUnread` (scan-executor.ts) carries the count and up to 20
 * paths; `count: null` means the true number is unknowable (head cut at the wide
 * cap), so the sentence says "at least one" and lists nothing. The cap's size is
 * not written here: it lives in scan-executor.ts and differs by tier, so naming a
 * number would go stale (Doctrine 7). Paths come from the customer's repository,
 * so control characters and markdown punctuation are neutralised before they reach
 * a PR comment or the host summary.
 * @returns {string|null}
 */
function unreadChangedSentence(scanResult) {
  // KI 182: a pull-request scan whose changed set is unknown (`changedAllRead === null` with the
  // executor's `changedSetUnknown`) cannot say the change was judged: not a pass, same `error` as a
  // known-unread changed file (the one state both hosts already accept). A push or full scan with
  // `null` never sets the flag and is left as it was.
  if (scanResult && scanResult.changedAllRead === null && scanResult.changedSetUnknown === true) {
    return 'Not judged: the scan read only part of the repository, so which files changed in this PR could not be established and this is not a pass for the change.';
  }
  if (!scanResult || scanResult.changedAllRead !== false) return null;
  const u = scanResult.changedUnread;
  const count = u && Number.isInteger(u.count) && u.count > 0 ? u.count : null;
  if (count === null) {
    return 'Not judged: at least one file changed in this PR was not read (the scan file cap), so this is not a pass for the change.';
  }
  const entries = unreadEntriesOf(u);
  const paths = entries.map((e) => safePathText(e.path)).filter(Boolean);
  const named = paths.slice(0, 5);
  const more = count - named.length;
  const list = named.length ? `: ${named.join(', ')}${more > 0 ? ` +${more} more` : ''}` : '';
  const what = count === 1 ? '1 file changed in this PR was' : `${count} files changed in this PR were`;
  return `Not judged: ${what} not read (${unreadCauseText(u.byReason)})${list}. This is not a pass for the change.`;
}

/** The most changed-file paths any surface lists; the rest are counted ("and N more"). One home. */
const UNREAD_CHANGED_LISTED_MAX = 20;

/** `changedUnread.paths` as bare path strings (the executor's one shape); anything else is dropped. */
function unreadEntriesOf(u) {
  const raw = u && Array.isArray(u.paths) ? u.paths : [];
  return raw.filter((x) => typeof x === 'string' && x).map((path) => ({ path }));
}

/**
 * What to do about an unread changed file, by the reasons the executor recorded for the SET
 * (`changedUnread.byReason`; the cause words are oversize-read.js `unreadCauseText`, the one home).
 * The executor records a count per reason, not one reason per path, so the cause and the action are the
 * set's and are the same on every listed path rather than a guess per path.
 */
function unreadActionText(byReason) {
  const mib = DEFAULT_MAX_FILE_BYTES / (1024 * 1024);
  const keys = Object.entries(byReason || {}).filter(([, n]) => Number.isInteger(n) && n > 0).map(([r]) => r);
  const acts = new Set();
  if (keys.length === 0 || keys.includes('file-cap')) acts.add('reduce how many files this change touches, or re-run');
  if (keys.some((r) => r === 'oversize-changed-over-cap' || r === 'not-readable')) acts.add(`text files over ${mib} MiB are not read (keep it under, or split it); binary files are never read`);
  if (keys.includes('fetch-failed')) acts.add('re-run the scan');
  return [...acts].join('; ');
}

/**
 * The changed files a verdict could not judge, named: the ONE structured definition behind the Merjax
 * payload (`changedUnread`), the PR comment on both hosts and the verdict sentence. Null unless the scan
 * says a changed file was not read (`changedAllRead === false`) with a known count. At most
 * UNREAD_CHANGED_LISTED_MAX paths; `truncated` when the count is larger than the list.
 * @returns {{count:number, paths:Array<{path:string, reason:string, action:string}>, truncated:boolean}|null}
 */
function unreadChangedFilesOf(scanResult) {
  if (!scanResult || scanResult.changedAllRead !== false) return null;
  const u = scanResult.changedUnread;
  const count = u && Number.isInteger(u.count) && u.count > 0 ? u.count : null;
  if (count === null) return null;
  const cause = unreadCauseText(u.byReason);
  const action = unreadActionText(u.byReason);
  const seen = new Set();
  const paths = [];
  for (const e of unreadEntriesOf(u)) {
    if (seen.has(e.path) || paths.length >= UNREAD_CHANGED_LISTED_MAX) continue;
    seen.add(e.path);
    paths.push({ path: e.path.slice(0, 500), reason: cause, action });
  }
  return { count, paths, truncated: count > paths.length };
}

/** A repository path as one Markdown code span: a customer's path is untrusted text, so control characters
 *  and Unicode line separators become spaces, a backtick becomes an apostrophe (it would close the span),
 *  and a long path is cut. Inside a span a mention, link, tag or pipe is literal. */
function pathCodeSpan(p) {
  const flat = String(p).replace(PATH_INVISIBLE, ' ').replace(/`/g, "'").trim();
  return `\`${cutCodePoints(flat, 120)}\``;
}

/**
 * The commit-status text for a verdict that could not judge a changed file (at most 140 characters): the
 * count, then as many paths as fit, then "+N more"; the full list is in the PR comment. Null when the scan
 * names no files (a count only, or an unknown changed set).
 * @returns {string|null}
 */
function unreadChangedStatusText(scanResult) {
  const f = unreadChangedFilesOf(scanResult);
  if (!f || f.paths.length === 0) return null;
  const head = `${GATE_SHAPES.PARTIAL} Not judged: ${f.count} changed file${f.count === 1 ? '' : 's'} not read`;
  const tail = ' · not a pass';
  const names = f.paths.map((x) => String(x.path).replace(PATH_INVISIBLE, ' ').replace(/[`*_[\]<>|]/g, '').trim()).filter(Boolean);
  // The tail is reserved first: it is the part that says this is not a pass, so no name may push it out.
  const room = 140 - head.length - tail.length;
  let listed = '';
  let shown = 0;
  for (const name of names) {
    const left = f.count - shown - 1;
    const more = left > 0 ? ` +${left} more` : '';
    const sep = shown === 0 ? ': ' : ', ';
    const avail = room - listed.length - sep.length - more.length;
    if (shown === 0) {
      let fitted = middleCut(name, avail);
      // The limit is in UTF-16 units: shorten until it fits (an astral character is two).
      while (fitted && fitted.length > avail) fitted = middleCut(name, Array.from(fitted).length - 1);
      if (!fitted) break;
      listed = `${sep}${fitted}`;
      shown++;
      if (fitted !== name) break;
    } else {
      if (name.length > avail) break;
      listed += `${sep}${name}`;
      shown++;
    }
  }
  const rest = f.count - shown;
  const tailMore = shown > 0 && rest > 0 ? ` +${rest} more` : '';
  if (shown > 0 && `${listed}${tailMore}`.length > room) listed = '', shown = 0;
  return `${head}${listed}${shown > 0 ? tailMore : ''}${tail}`;
}

/**
 * The PR-comment lines naming the unread changed files (empty when none): each path with why and what
 * to do, up to UNREAD_CHANGED_LISTED_MAX, then "and N more".
 * @returns {string[]}
 */
function unreadChangedLines(scanResult) {
  const f = unreadChangedFilesOf(scanResult);
  if (!f || f.paths.length === 0) return [];
  const out = [`> **Not judged — ${f.count === 1 ? 'this file' : `these ${f.count} files`} changed in this PR ${f.count === 1 ? 'was' : 'were'} not read:**`];
  for (const x of f.paths) out.push(`> - ${pathCodeSpan(x.path)} — ${x.reason}; ${x.action}`);
  if (f.truncated) out.push(`> - and ${f.count - f.paths.length} more`);
  return out;
}

/**
 * Listed files no scan could read (binary, or over the per-file read limit), counted from the
 * snapshot by the reader (`unreadFiles`, scan-executor.ts). Null when there are none: silence is
 * honest only when every listed file was read (Doctrine 6, KI 182). The one sentence every
 * surface shows (verdict reason, PR comment on both hosts, the Merjax summary); the JSON carries
 * the counts as `unreadFiles` on the result.
 * @returns {{binary:number, oversize:number, unspecified:number, total:number, sentence:string}|null}
 */
function unreadFilesOf(scanResult) {
  const u = scanResult && scanResult.unreadFiles;
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  const binary = n(u.binary), oversize = n(u.oversize), unspecified = n(u.unspecified);
  const total = binary + oversize + unspecified;
  if (total === 0) return null;
  return { binary, oversize, unspecified, total, sentence: `${total} file${total === 1 ? '' : 's'} not read (binary or over the per-file limit)` };
}

/**
 * Oversize changed files that were read but whose base version could not be (over the cap, or the fetch
 * failed): the whole file was judged as changed, so findings on lines the change did not touch may be
 * counted as new. Said wherever unread files are (Doctrine 6). Null when there are none.
 * @returns {{count:number, sentence:string}|null}
 */
function baseUnreadOf(scanResult) {
  const b = scanResult && scanResult.baseUnread;
  const count = b && Number.isInteger(b.count) && b.count > 0 ? b.count : 0;
  if (count === 0) return null;
  return { count, sentence: `${count} file${count === 1 ? "'s" : "s'"} base could not be read; the whole file was judged as changed` };
}

/** One line of display text for a repository path: control characters and Unicode line
 *  separators (U+0085, U+2028, U+2029) become spaces,
 *  markdown punctuation is dropped, and the result is capped at 120 characters. */
function safePathText(p) {
  const flat = String(p).replace(PATH_INVISIBLE, ' ').replace(/[`*_[\]<>|]/g, '').trim();
  return cutCodePoints(flat, 120);
}

// Control characters, line separators, and the bidi and zero-width characters a path could use to spoof
// how it reads (`a<RLO>exe.js`): all become a space.
const PATH_INVISIBLE = /[\u0000-\u001f\u007f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]+/g;

/** `s` cut to at most `max` code points (never inside a surrogate pair), with an ellipsis when cut. */
function cutCodePoints(s, max) {
  const cps = Array.from(s);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : s;
}

/** Middle-truncate to `max` code points, keeping the end (the basename) whole where it can. */
function middleCut(s, max) {
  const cps = Array.from(s);
  if (cps.length <= max) return s;
  if (max < 4) return '';
  const tail = Math.min(cps.length, Math.max(1, Math.floor((max - 1) / 2)));
  const head = max - 1 - tail;
  return `${cps.slice(0, head).join('')}…${cps.slice(cps.length - tail).join('')}`;
}

/**
 * Did this scan run less than the full engine over every intended module?
 * `null` for a full-engine, complete scan; otherwise `{kind, sentence}`:
 * `fallback` (the in-memory subset ran) or `cut` (time budget or a module that
 * did not complete), with the one sentence a customer reads. A host that shows
 * a green tick for success must not show it for these (Doctrine 6, KI 169).
 * It does not change `computeGateVerdict`; callers decide what to post.
 *
 * @param {object} scanResult
 * @param {object} [verdict]  the `computeGateVerdict` result, if already computed
 * @returns {{kind:'fallback'|'cut', sentence:string}|null}
 */
function incompleteRun(scanResult, verdict) {
  const fb = fallbackSentence(scanResult);
  if (fb) return { kind: 'fallback', sentence: fb };
  const unread = unreadChangedSentence(scanResult);
  if (unread) return { kind: 'unread-changed', sentence: unread };
  const cut = verdict && verdict.cut ? verdict.cut : budgetCutOf(scanResult);
  if (!cut) return null;
  return { kind: 'cut', sentence: partialSentence(scanResult) || 'Partial scan, not a pass.' };
}

/**
 * The ONE definition of the commit state a host shows for a verdict (GitHub
 * commit status, Merjax commit status). `verdict.state` says whether a blocker
 * was found; this says whether the commit may wear the green tick. A run that
 * did not fully run (engine fallback, budget cut, crashed module, unread
 * changed file) with nothing blocking is `error` (could not judge), never
 * `success`: Doctrine 1/6, KI 169. `failure` and `pending` pass through, so a
 * blocker keeps its red and the read-retry its interim state. The Merjax
 * verdict payload maps the same cases to `error` (gluecron-callback.js).
 *
 * @param {object} scanResult
 * @param {object} verdict  the `computeGateVerdict` result for this scan
 * @returns {'success'|'failure'|'error'|'pending'}
 */
function commitStateOf(scanResult, verdict) {
  if (verdict.state === 'success' && incompleteRun(scanResult, verdict)) return 'error';
  return verdict.state;
}

/**
 * The cut in numbers — `{status, ran, intended, deferred, seconds, crashed,
 * byBudget}` — or null for a full run. A budget cut prefers
 * `engineMeta.budget` (runner summary.budget) and falls back to counting the
 * budget entries in `engineMeta.deferred` for a result recorded before that
 * field existed; `crashed` names the modules that did not complete (also on a
 * budget-cut run); a run cut only by a crash has `byBudget: false`, and its
 * `ran` counts the modules that completed.
 */
function budgetCutOf(scanResult) {
  const status = partialStatusOf(scanResult);
  if (!status) return null;
  const crashed = crashedModulesOf(scanResult).map((c) => c.name);
  const counts = crashCountsOf(scanResult);
  const modules = Array.isArray(scanResult.modules) ? scanResult.modules : [];
  if (!budgetStatusOf(scanResult) && !crashStatusOf(scanResult)) {
    // Only unread files cut this run (no module crashed): the modules all ran,
    // over fewer files than the repo has.
    return { status, ran: modules.length, intended: modules.length, deferred: 0, seconds: null, crashed: [], crashedCount: 0, byBudget: false, byRead: true, unread: readCoverageOf(scanResult).unread };
  }
  if (!budgetStatusOf(scanResult)) {
    return { status, ran: counts.total - counts.crashed, intended: counts.total, deferred: 0, seconds: null, crashed, crashedCount: counts.crashed, byBudget: false };
  }
  const meta = scanResult.engineMeta;
  const b = meta.budget && typeof meta.budget === 'object' ? meta.budget : null;
  const budgetEntries = (Array.isArray(meta.deferred) ? meta.deferred : []).filter((d) => d && /^budget \d+s/.test(String(d.reason)));
  const ran = b && typeof b.ran === 'number' ? b.ran : modules.length;
  const deferred = b && typeof b.deferredCount === 'number' ? b.deferredCount : budgetEntries.length;
  const intended = b && typeof b.intended === 'number' ? b.intended : ran + deferred;
  const seconds = b && typeof b.seconds === 'number' ? b.seconds : null;
  return { status, ran, intended, deferred, seconds, crashed, crashedCount: counts.crashed, byBudget: true };
}

/**
 * The sentence for a run cut only by modules that did not complete. Says
 * partial or not checked, never passed, and does not claim "none blocked":
 * the findings the other modules produced are shown beside it.
 */
function crashVerdictSentence(cut) {
  // The customer label, never the raw engine id.
  const shown = cut.crashed.slice(0, 3).map((n) => moduleLabel(n));
  const names = shown.join(', ') + (cut.crashedCount > shown.length ? `${shown.length ? ', ' : ''}+${cut.crashedCount - shown.length} more` : '');
  if (cut.status === 'NOT_CHECKED') {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: no module completed (${names} did not complete) — nothing was inspected, this is not a pass.`;
  }
  return `${GATE_SHAPES.PARTIAL} Partial: ${cut.ran} of ${cut.intended} modules completed; ${cut.crashedCount} did not complete (${names}) — this is not a pass.`;
}

/**
 * The one sentence every text surface prints for a budget-cut scan, or null.
 * Built by src/core/gate-status.js (budgetVerdictSentence), never restated.
 */
function partialSentence(scanResult) {
  const cut = budgetCutOf(scanResult);
  if (!cut) return null;
  if (cut.byRead) return readVerdictSentence(scanResult);
  const base = cut.byBudget
    ? budgetVerdictSentence({
      // The engine's own verdict, not the cut's: a run that was cut AND has a blocking
      // finding must say it blocked (budgetVerdictSentence reads gateStatus for that).
      gateStatus: (scanResult.engineMeta && scanResult.engineMeta.gateStatus) || cut.status,
      budget: { seconds: cut.seconds === null ? undefined : cut.seconds, intended: cut.intended, ran: cut.ran, deferredCount: cut.deferred },
    })
    : crashVerdictSentence(cut);
  // A budget or crash cut that ALSO lost file reads says both.
  const unread = readVerdictSentence(scanResult);
  return unread ? `${base} ${unread}` : base;
}

/**
 * The budget cut as it is put on a customer-facing API response: the numbers
 * `budgetCutOf` reads plus the ONE sentence (`partialSentence`), or null for a
 * run that was not cut. `/api/scan/run` and `GET /api/v1/scans/:id` both
 * return this as `partial`, so the sentence a customer reads is the sentence
 * the PR comment and the commit status carry, never a second wording.
 *
 * @param {object} scanResult
 * @returns {{status:'PARTIAL'|'NOT_CHECKED', ran:number, intended:number, deferred:number, seconds:number|null, crashed?:string[], sentence:string}|null}
 */
function partialSummaryOf(scanResult) {
  const cut = budgetCutOf(scanResult);
  if (!cut) return null;
  const { status, ran, intended, deferred, seconds, crashed } = cut;
  return { status, ran, intended, deferred, seconds, ...(crashed.length ? { crashed } : {}), sentence: partialSentence(scanResult) };
}

/**
 * Why this scan may not wear a letter grade or a score, or null when it may
 * (GT-F.15). A grade is a health score over a full, enforced scan: a scan the
 * budget cut (`'PARTIAL'` / `'NOT_CHECKED'`), one the in-memory fallback ran a
 * subset of (`'PARTIAL'`), and a report-only one (`'REPORT_ONLY'`) get none.
 * The ranking is gate-status.js's (`gradeWithheldReason`); this only adds the
 * two result shapes it does not see — the fallback engine, and the `partial`
 * object a result carries over the wire (v1 API, Slack).
 *
 * @param {object} scanResult  a ScanResult, or an API payload carrying `partial`
 * @returns {'PARTIAL'|'NOT_CHECKED'|'REPORT_ONLY'|null}
 */
function gradeWithheldOf(scanResult) {
  if (!scanResult) return null;
  if (isEngineFallback(scanResult)) return 'PARTIAL';
  const fromMeta = gradeWithheldReason(scanResult.engineMeta);
  if (fromMeta === 'PARTIAL' || fromMeta === 'NOT_CHECKED') return fromMeta;
  // A module that did not complete is a cut like the budget's: no grade over
  // coverage the engine did not vouch for (GT-F.94); it outranks report-only.
  const crash = crashStatusOf(scanResult);
  if (crash) return crash;
  // Files the host refused: a grade over the rest would score a subset.
  const unread = readStatusOf(scanResult);
  if (unread) return unread;
  if (fromMeta) return fromMeta;
  const p = scanResult.partial;
  return p && (p.status === 'PARTIAL' || p.status === 'NOT_CHECKED') ? p.status : null;
}

/**
 * The score a scan stores in `scans.score`: the health number for a full
 * enforced scan, **null** for one that may not wear a grade. Both badge routes
 * read that column, so a null score is what keeps a letter off a cut scan
 * (before GT-F.15 every completed scan stored `100 - 5 * issues`, and a cut
 * scan with no findings in the modules that ran was an A+).
 *
 * @param {object} scanResult
 * @returns {number|null}
 */
function scoreForStorage(scanResult) {
  if (gradeWithheldOf(scanResult)) return null;
  const issues = Number(scanResult && scanResult.totalIssues) || 0;
  return issues === 0 ? 100 : Math.max(0, 100 - issues * 5);
}

/**
 * Why a STORED scan row may not wear a letter grade or a score, or null when
 * it may (GT-F.84). GT-F.15 made the write path store `score = null` for a cut,
 * report-only or fallback scan; a row stored BEFORE that kept the number
 * (`100 - 5 * issues`) and so kept its letter on every badge until the next
 * scan. The read path asks this instead of trusting the number alone.
 *
 * What a `scans` row stores is `score`, `results` (each module's envelope) and
 * `modules_run` — not the engine's verdict (`engineMeta` lives in Stripe
 * metadata and the queue, never on the row). So an old row is judged by what
 * survives in it, and only by that:
 *   - `score` null            the write path withheld it (GT-F.15 and later)
 *   - the row carries a verdict (`engine`, `engineMeta`, `partial`) -> the one
 *                              `gradeWithheldOf` answer
 *   - `results` is an empty array  zero modules ran: nothing was checked,
 *                              whatever number was stored (an empty scan was 100)
 *   - a module skipped for BUDGET_SKIP_REASON  the time budget cut it; all of
 *                              them is NOT_CHECKED, some is PARTIAL
 * Pass `status` when the row has one: a pending or failed row is never "cut".
 * A row whose `results` is missing or unreadable, or whose modules all ran,
 * cannot be told from a full scan and keeps its grade: an old in-memory-
 * fallback or `engine: cli` budget cut that stored no skip mark is not
 * recoverable from the row, and withholding every old grade would be wrong in
 * the other direction (the full scan's letter is unchanged).
 *
 * @param {{status?: string, score?: number|null, results?: unknown, engine?: string, engineMeta?: object, partial?: object}} row
 * @returns {'PARTIAL'|'NOT_CHECKED'|'REPORT_ONLY'|null}
 */
function storedGradeWithheldOf(row) {
  if (!row) return null;
  // A pending or failed scan has no score because it has no result, not because
  // it was cut: only a completed row can be a cut one.
  if (row.status !== undefined && row.status !== 'completed') return null;
  const fromVerdict = gradeWithheldOf(row);
  if (fromVerdict) return fromVerdict;
  // A stored module envelope keeps its `crashed` stamp (GT-F.94): some completed
  // is PARTIAL, none is NOT_CHECKED, whatever score an older write stored.
  const stampedCrashed = Array.isArray(row.results) ? row.results.filter((m) => m && m.crashed).length : 0;
  if (stampedCrashed > 0) return stampedCrashed === row.results.length ? 'NOT_CHECKED' : 'PARTIAL';
  if (row.score === null || row.score === undefined) return 'NOT_CHECKED';
  if (!Array.isArray(row.results)) return null;
  if (row.results.length === 0) return 'NOT_CHECKED';
  const cut = row.results.filter((m) => m && m.skipped === BUDGET_SKIP_REASON).length;
  if (cut === 0) return null;
  return cut === row.results.length ? 'NOT_CHECKED' : 'PARTIAL';
}

/**
 * The score a surface may show for a stored scan row: the stored number, or
 * null when `storedGradeWithheldOf` says the row may not wear one.
 *
 * @param {{status?: string, score?: number|null, results?: unknown}} row
 * @returns {number|null}
 */
function storedScoreForRead(row) {
  if (!row || storedGradeWithheldOf(row)) return null;
  return typeof row.score === 'number' ? row.score : null;
}

// The JSON values JS reads as falsy for a module's `crashed` stamp, as jsonb
// literals (storedScoreReadableSql). A constant: nothing here is ever input.
const CRASHED_FALSY_JSON = ['null', 'false', '0', '""'];

/**
 * The SQL twin of `storedScoreForRead` (GT-F.90): a boolean expression that is
 * true for a `scans` row whose stored score may be READ (or averaged) and false
 * for one that may not. An aggregate that reads `scans.score` puts this in its
 * WHERE or FILTER instead of fetching every row to ask the JS rule; it is the
 * ONE place the withhold rule exists as SQL, so no route writes a second copy
 * (Doctrine 4). Embed it with the Neon driver's `sql.unsafe(...)`: the text is
 * built here from a constant, never from input.
 *
 * It is exactly `storedScoreForRead(row) !== null` for a row as the table
 * stores it (`status`, `score`, `results`):
 *   - score is NULL                        withheld (the write path stored none)
 *   - status is not 'completed'            never "cut": readable if it has a score
 *   - results is a JSON array that is empty, or holds an object whose
 *     `skipped` equals BUDGET_SKIP_REASON  withheld (nothing ran, or the
 *                                          time budget cut a module)
 *   - results is a JSON array holding an object with a truthy `crashed`
 *                                          withheld (GT-F.94: a module that
 *                                          threw is neither a pass nor a
 *                                          score; some crashed is PARTIAL, all
 *                                          is NOT_CHECKED, both unreadable)
 *   - results missing / not an array       cannot be told from a full scan: kept
 * The engine verdict (`engine`, `engineMeta`, `partial`) is not a column, so
 * the SQL rule needs none; the JS rule reads it only when a caller supplies it
 * (the stored row never has it).
 *
 * `crashed` is matched with JS truthiness, element by element, because the JS
 * rule is `m && m.crashed`: the writer stamps a reason STRING (at most 200
 * characters, never empty), but an old or hand-built row may carry anything,
 * and the two rules must agree on every value. Falsy in both: absent, null,
 * false, 0 (0.0, -0 included: jsonb compares numerics by value) and the empty
 * string. Truthy in both: true, any other number, any non-empty string, and
 * any object or array (an empty {} or [] is truthy in JS). Only an object
 * element can carry the stamp: `'x'.crashed`, `7.crashed` and `[].crashed` are
 * undefined in JS and `->` on a non-object is NULL in SQL.
 * tests/gt-f90-stored-score-readers.test.js
 * runs both over one fixture list, and tests/heavy/stored-score-sql-pg.test.js
 * runs this text on a real PostgreSQL.
 *
 * @param {string} [alias] the table alias the query gives `scans` ('' for none)
 * @returns {string}
 */
function storedScoreReadableSql(alias = '') {
  if (alias !== '' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('storedScoreReadableSql: alias must be a plain identifier');
  const q = alias === '' ? '' : `${alias}.`;
  const cutMark = JSON.stringify([{ skipped: BUDGET_SKIP_REASON }]).replace(/'/g, "''");
  const falsy = CRASHED_FALSY_JSON.map((v) => `'${v}'::jsonb`).join(', ');
  const crashed = `EXISTS (SELECT 1 FROM jsonb_array_elements(${q}results) AS gt_el(gt_v) WHERE jsonb_typeof(gt_el.gt_v) = 'object' AND gt_el.gt_v -> 'crashed' IS NOT NULL AND gt_el.gt_v -> 'crashed' NOT IN (${falsy}))`;
  const cut = `CASE WHEN jsonb_typeof(${q}results) = 'array' THEN (jsonb_array_length(${q}results) = 0 OR ${q}results @> '${cutMark}'::jsonb OR ${crashed}) ELSE false END`;
  return `(${q}score IS NOT NULL AND (${q}status IS DISTINCT FROM 'completed' OR NOT ${cut}))`;
}

/**
 * The words a badge shows for a scan with no score — "partial / not checked",
 * from the engine's own labels, never a letter and never a pass.
 *
 * @returns {string}
 */
function ungradedBadgeText() {
  return `${GATE_LABELS.PARTIAL.toLowerCase()} / ${GATE_LABELS.NOT_CHECKED.toLowerCase()}`;
}

/**
 * The one line a text surface (Slack) prints for a scan that may not wear a
 * grade, or null for a graded one. A cut run reads the engine's own sentence;
 * a report-only run says the gate was not applied. Never "Clean".
 *
 * @param {object} scanResult
 * @returns {string|null}
 */
function ungradedLine(scanResult) {
  const reason = gradeWithheldOf(scanResult);
  if (!reason) return null;
  if (reason === 'REPORT_ONLY') {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: the gate was not applied (report only) — this is not a pass.`;
  }
  return partialSentence(scanResult)
    || (scanResult.partial && scanResult.partial.sentence)
    || fallbackSentence(scanResult)
    || `${GATE_SHAPES[reason]} ${GATE_LABELS[reason]}: not every module ran — this is not a pass.`;
}

/**
 * The modules the budget stopped before they started (`engineMeta.deferred`
 * entries whose reason is the budget), or [] for a run that was not cut. A
 * surface that lists the modules a run did not return (the free suite's
 * "unlock with a paid scan" chips) must not list these: they were not held
 * back for being paid, they were not reached.
 *
 * @param {object} scanResult
 * @returns {string[]}
 */
function budgetDeferredNamesOf(scanResult) {
  if (!budgetStatusOf(scanResult)) return [];
  const deferred = Array.isArray(scanResult.engineMeta.deferred) ? scanResult.engineMeta.deferred : [];
  return deferred
    .filter((d) => d && typeof d.module === 'string' && /^budget \d+s/.test(String(d.reason)))
    .map((d) => d.module);
}

/**
 * The modules the budget never started, as module envelopes a stored scan row
 * keeps beside the ones that ran: `skipped` is BUDGET_SKIP_REASON, the one mark
 * of a cut that survives in `scans.results` (the same mark GT-F.84's
 * `storedGradeWithheldOf` reads), so a paid scan's DB row says "partial" or
 * "not checked" on its own. [] for a run that was not cut. Write path: runScanJob.
 * Without these a run that started nothing stored `results = []`, and the status
 * page read it as a completed scan with no findings.
 *
 * @param {object} scanResult
 * @returns {Array<{name:string, status:'skipped', checks:0, issues:0, duration:0, skipped:string, budgetSeconds?:number}>}
 */
function deferredModulesForStorage(scanResult) {
  const cut = budgetCutOf(scanResult);
  if (!cut || !cut.byBudget) return [];
  const names = budgetDeferredNamesOf(scanResult);
  return names.map((name) => ({
    name, status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: BUDGET_SKIP_REASON,
    ...(typeof cut.seconds === 'number' ? { budgetSeconds: cut.seconds } : {}),
  }));
}

/**
 * The `engineMeta` slice a STORED `scans` row describes (read side of
 * `deferredModulesForStorage`), or null when its `results` carry no budget
 * mark. `gateStatus` is NOT_CHECKED when every stored module is a cut one, else
 * PARTIAL; `budget` is rebuilt from the row's own counts. A pending or failed
 * row is never cut.
 *
 * @param {{status?: string, results?: unknown}} row
 * @returns {{gateStatus:'PARTIAL'|'NOT_CHECKED', deferred:Array<{module:string, reason:string}>, budget:{seconds?:number, intended:number, ran:number, deferredCount:number}}|null}
 */
function engineMetaFromRow(row) {
  if (!row || (row.status !== undefined && row.status !== 'completed')) return null;
  if (!Array.isArray(row.results)) return null;
  const cut = row.results.filter((m) => m && m.skipped === BUDGET_SKIP_REASON);
  if (cut.length === 0) return null;
  const ran = row.results.length - cut.length;
  const withSeconds = cut.find((m) => typeof m.budgetSeconds === 'number');
  return {
    gateStatus: ran === 0 ? 'NOT_CHECKED' : 'PARTIAL',
    deferred: cut.map((m) => ({ module: String(m.name), reason: BUDGET_SKIP_REASON })),
    budget: { ...(withSeconds ? { seconds: withSeconds.budgetSeconds } : {}), intended: row.results.length, ran, deferredCount: cut.length },
  };
}

/**
 * The verdict fields every paid-scan read returns — `engineMeta`, `partial`,
 * `checked` — from an `engineMeta` slice. ONE function for both stored shapes
 * of a paid scan: the `scans` row (`engineMetaFromRow`) and the Stripe metadata
 * fallback (`engineMetaFromMetadata`), so the two branches of
 * /api/scan/status cannot answer differently for the same scan.
 *
 * `modules` is the stored module list when the shape has one (a `scans` row's
 * `results`), so a module stamped `crashed` reads as partial (GT-F.94); the
 * metadata shape has none and carries `engineMeta.crashed` instead.
 *
 * @param {object|null} engineMeta
 * @param {Array<object>} [modules]
 * @returns {{engineMeta: object|null, partial: object|null, checked: 'full'|'partial'|'not_checked'}}
 */
function verdictFieldsOf(engineMeta, modules) {
  const r = { engineMeta, ...(Array.isArray(modules) ? { modules } : {}) };
  return { engineMeta: engineMeta ? budgetMetaOf(r) : null, partial: partialSummaryOf(r), checked: checkedOf(r) };
}

/**
 * The verdict a stored `scans` row reads as: `verdictFieldsOf` over the row's
 * own budget marks, plus `gradeWithheld` (GT-F.84's reason, or the mark's own
 * state). A row GT-F.84 says may not
 * wear a grade because nothing in it ran (`score` null, or `results` empty)
 * reads `not_checked` even though it has no budget mark to name numbers from.
 *
 * @param {{status?: string, score?: unknown, results?: unknown}} row
 */
function storedVerdictOf(row) {
  const meta = engineMetaFromRow(row);
  // A pending or failed row is never cut (engineMetaFromRow), so it is never
  // crashed either; a completed row's modules carry the `crashed` stamp, and
  // `partialSummaryOf` names them (GT-F.94), never the time budget.
  const completed = row && (row.status === undefined || row.status === 'completed') && Array.isArray(row.results);
  const fields = verdictFieldsOf(meta, completed ? row.results : undefined);
  // The row's own budget mark names the state exactly (PARTIAL or NOT_CHECKED);
  // `storedGradeWithheldOf` alone reads every null score as NOT_CHECKED.
  const gradeWithheld = meta ? meta.gateStatus : storedGradeWithheldOf(row);
  if (fields.checked === 'full' && gradeWithheld === 'NOT_CHECKED') fields.checked = 'not_checked';
  if (fields.checked === 'full' && gradeWithheld === 'PARTIAL') fields.checked = 'partial';
  return { ...fields, gradeWithheld };
}

/**
 * How much of the intended engine this result vouches for, as the three
 * states of Doctrine #1: `'full'` (nothing was cut for budget), `'partial'`
 * (some modules never started) or `'not_checked'` (none did). Never says
 * `'full'` for a cut run, whatever the finding count.
 *
 * @param {object} scanResult
 * @returns {'full'|'partial'|'not_checked'}
 */
function checkedOf(scanResult) {
  const status = partialStatusOf(scanResult);
  if (status === 'NOT_CHECKED') return 'not_checked';
  return status === 'PARTIAL' ? 'partial' : 'full';
}

/**
 * The slice of `engineMeta` a response or a stored result carries so every
 * consumer can render the cut: the engine's verdict, what it held back, and
 * the budget in numbers. Null when the run had no engine verdict (the
 * in-memory fallback), so a consumer never reads a missing field as a pass.
 *
 * @param {object} scanResult
 * @returns {{gateStatus:string, deferred:Array, budget:object|null}|null}
 */
function budgetMetaOf(scanResult) {
  const meta = scanResult && scanResult.engineMeta;
  if (!meta || typeof meta !== 'object' || typeof meta.gateStatus !== 'string') return null;
  return {
    gateStatus: meta.gateStatus,
    deferred: Array.isArray(meta.deferred) ? meta.deferred : [],
    budget: meta.budget && typeof meta.budget === 'object' ? meta.budget : null,
    // ADR-020: a stored or returned result of a diff-scoped scan keeps saying so.
    ...(meta.diffScope && typeof meta.diffScope === 'object' ? { diffScope: meta.diffScope } : {}),
  };
}

/**
 * The verdict and budget numbers as Stripe payment-intent metadata (the paid
 * scan's only stored result), so a cut run keeps saying it was cut after the
 * request is gone: `/api/scan/status` and the cached replay in `/api/scan/run`
 * rebuild the same `engineMeta` from these keys. A module that did not
 * complete is stored the same way (`crashed_*`, GT-F.94), because a crash is
 * stored as a skipped module and the metadata keeps no module list. Empty for a
 * result with no engine verdict and no crash.
 *
 * @param {object|undefined} engineMeta  the run's `engineMeta`
 * @param {Array<object>} [modules]  the run's module envelopes (their `crashed` stamps, GT-F.94)
 * @returns {Record<string,string>}  keys already in `metadata[...]` form
 */
function gateMetadataParams(engineMeta, modules) {
  const meta = budgetMetaOf({ engineMeta });
  const out = { ...crashMetadataParams(modules) };
  if (!meta) return out;
  out['metadata[gate_status]'] = meta.gateStatus.slice(0, 20);
  const b = meta.budget;
  if (b) {
    const fields = [['budget_ran', 'ran'], ['budget_intended', 'intended'], ['budget_deferred', 'deferredCount'], ['budget_seconds', 'seconds']];
    for (const [key, field] of fields) {
      if (typeof b[field] === 'number') out[`metadata[${key}]`] = String(b[field]);
    }
  }
  return out;
}

/** Stripe's limit on one metadata value is 500 characters; names stay under it. */
const METADATA_VALUE_MAX = 490;

/**
 * The crash as metadata, written beside `gate_status` and the budget keys: how
 * many modules did not complete (`crashed_count`), of how many (`crashed_total`)
 * and which (`crashed_modules`, comma-joined, cut at a whole name to fit one
 * value; the count stays exact). Empty when nothing crashed, so a clean scan's
 * metadata is what it always was.
 *
 * @param {Array<object>|undefined} modules  the run's module envelopes
 * @returns {Record<string,string>}
 */
function crashMetadataParams(modules) {
  const list = Array.isArray(modules) ? modules : [];
  const names = crashedModulesOf({ modules: list }).map((c) => c.name.replace(/[,|]/g, ' '));
  if (names.length === 0) return {};
  const kept = [];
  let len = 0;
  for (const n of names) {
    len += n.length + (kept.length ? 1 : 0);
    if (len > METADATA_VALUE_MAX) break;
    kept.push(n);
  }
  return {
    'metadata[crashed_count]': String(names.length),
    'metadata[crashed_total]': String(list.length),
    'metadata[crashed_modules]': kept.join(','),
  };
}

/**
 * The inverse of `gateMetadataParams`: the `engineMeta` slice a stored paid
 * scan's metadata describes, or null when it carries no verdict and no crash
 * (a result stored before GT-3.12, which is then not claimed to be cut).
 * `crashed` is present only when the metadata recorded a crash; the verdict
 * functions read it through `crashedModulesOf` like a live module list.
 *
 * @param {Record<string,string>|undefined} metadata  payment-intent metadata
 * @returns {{gateStatus:string, deferred:Array, budget:object, crashed?:{count:number,total:number,names:string[]}}|null}
 */
function engineMetaFromMetadata(metadata) {
  const gateStatus = metadata && metadata.gate_status;
  const num = (v) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const count = metadata ? num(metadata.crashed_count) : undefined;
  if (!gateStatus && !(count > 0)) return null;
  const total = num(metadata.crashed_total);
  const names = String(metadata.crashed_modules || '').split(',').filter(Boolean);
  return {
    gateStatus,
    deferred: [],
    budget: {
      ran: num(metadata.budget_ran),
      intended: num(metadata.budget_intended),
      deferredCount: num(metadata.budget_deferred),
      seconds: num(metadata.budget_seconds),
    },
    ...(count > 0 ? { crashed: { count, total: total === undefined ? count : total, names } } : {}),
  };
}

/**
 * What the flywheel records as this scan's gate verdict. The engine's own
 * verdict wins whenever it gave one (PASSED / BLOCKED / REPORT_ONLY / PARTIAL
 * / NOT_CHECKED); the issue count is only the fallback for a result with no
 * engine verdict, which is never reported as PASSED when the scan errored.
 * Until GT-3.12 the paid route derived it from the issue count alone, so a
 * budget-cut run with no findings was recorded PASSED and a clean run with
 * warnings was recorded BLOCKED.
 *
 * @param {object} scanResult
 * @returns {string}
 */
function telemetryGateStatus(scanResult) {
  if (!scanResult || scanResult.error) return 'BLOCKED';
  const meta = budgetMetaOf(scanResult);
  if (meta) return meta.gateStatus;
  return scanResult.totalIssues === 0 ? 'PASSED' : 'BLOCKED';
}

/**
 * The tree-coverage fact of a hosted result (the executor's `coverageTruncated` / `filesAnalysed` /
 * `filesInRepo`, the same fact the engine was handed as `coverage`): non-null only when the file read
 * was capped. The engine then reported every "X is absent" check as NOT CHECKED
 * (src/core/tree-coverage.js), so this verdict is for the files read, not the repository.
 */
const CHANGED_READ_CLAUSE = 'including every text file this change touched';
// A text file over the per-file limit on both sides has no digest, so it is in no changed set and
// `changedAllRead` stays true: the full clause is only true when no listed file was left unread for size.
const CHANGED_READ_CLAUSE_UNDER_LIMIT = 'including every changed text file under the per-file read limit';

/** The one choice between the two clauses, from the reader's `unreadFiles` split (null when none). */
function changedReadClauseFor(unreadFiles) {
  const oversize = unreadFiles && Number.isInteger(unreadFiles.oversize) && unreadFiles.oversize > 0;
  const unspecified = unreadFiles && Number.isInteger(unreadFiles.unspecified) && unreadFiles.unspecified > 0;
  return oversize || unspecified ? CHANGED_READ_CLAUSE_UNDER_LIMIT : CHANGED_READ_CLAUSE;
}

function treeCoverageOf(scanResult) {
  if (!scanResult || scanResult.coverageTruncated !== true) return null;
  // Only a proven `true` says it; false, null and undefined (no changed set) add nothing here.
  const changedRead = scanResult.changedAllRead === true ? changedReadClauseFor(scanResult.unreadFiles) : null;
  const read = typeof scanResult.filesAnalysed === 'number' ? scanResult.filesAnalysed : null;
  const total = typeof scanResult.filesInRepo === 'number' ? scanResult.filesInRepo : null;
  const counts = (read !== null && total !== null ? `${read} of ${total} files read` : 'only part of the repository was read') + (changedRead ? `, ${changedRead}` : '');
  const cc = customerCoverageCause(scanResult), why = cc ? ` (${cc.cause})` : '';
  if (scanResult.coverageReasonKind === 'result-trim') return { truncated: true, trimmed: true, filesAnalysed: read, filesInRepo: total, reason: cc && cc.text, short: cc && cc.short, cause: cc && cc.cause, sentence: 'every finding is counted, but the result was over the size limit, so some details are not shown', changedRead: null };
  return { truncated: true, filesAnalysed: read, filesInRepo: total, reason: cc ? cc.text : null, short: cc ? cc.short : null, cause: cc ? cc.cause : null, sentence: `${counts}${why} — a verdict on those files; checks that a file, entry or route is missing were not made`, changedRead };
}

/**
 * ADR-020: the scope fact of a diff-scoped scan (`engineMeta.diffScope`, written by cli-engine-runner.js),
 * or null for a full scan. A scope, never a failed read: it is not `readPartial`, and its sentence must
 * never read like the host's "could not be read" wording (that wording makes the host refuse to judge).
 * @returns {{scope:'diff', base:string, filesChecked:number, changedFiles:number, neighbourFiles:number, filesNotChecked:number, repoWideChecks:{ranWholeTree:string[], notRun:string[]}, sentence:string}|null}
 */
function diffScopeLead(verdict) {
  const d = verdict && verdict.diffScope;
  return d ? `Diff-scoped: ${d.changedFiles} changed file${d.changedFiles === 1 ? '' : 's'} · ` : '';
}

function diffScopeOf(scanResult) {
  const d = scanResult && scanResult.engineMeta && scanResult.engineMeta.diffScope;
  if (!d || d.scope !== 'diff' || typeof d.sentence !== 'string') return null;
  return d;
}

/**
 * @param {object} scanResult
 * @param {'advisory'|'strict'|'admin'} [mode='advisory']
 * @returns {{
 *   state: 'success'|'failure'|'error',
 *   enforced: boolean,
 *   source: 'registry'|'engine'|'legacy'|'none',
 *   attributed: boolean,
 *   blocking: number,
 *   blockingInChange: number,
 *   blockingPreExisting: number,
 *   softErrors: number,
 *   wouldFail: boolean,
 *   partial: 'PARTIAL'|'NOT_CHECKED'|null,
 *   cut: {status:string, ran:number, intended:number, deferred:number, seconds:number|null}|null,
 *   coverage: {truncated:true, filesAnalysed:number|null, filesInRepo:number|null, sentence:string}|null,
 *   reason: string,
 * }}
 */
function computeGateVerdict(scanResult, mode = 'advisory', opts = {}) {
  const enforced = ENFORCING_MODES.has(mode);
  const base = {
    enforced,
    source: 'none',
    attributed: false,
    blocking: 0,
    blockingInChange: 0,
    blockingPreExisting: 0,
    softErrors: 0,
    wouldFail: false,
  };

  if (!scanResult || scanResult.error) {
    return { ...base, state: 'error', reason: customerReason((scanResult && scanResult.error) || 'no scan result', undefined, 'failed') };
  }
  if (scanResult.status && scanResult.status !== 'complete') {
    return { ...base, state: 'error', reason: `scan status ${scanResult.status}` };
  }

  // The git host refused ANY file read the scan intended: the verdict covers only
  // the files that were read. The receiver's contract is passed / failed / error
  // and the host merges on "passed", so success-with-words would be a false pass
  // at the one place the verdict is enforced. It is `error` (a GateTest problem,
  // never a block on the customer's code, Forbidden #25), and transient: the next
  // push or a re-run reads again. Files beyond the maxBlobReads cap are NOT here:
  // they were never intended reads (`coverageTruncated`, declared separately).
  if (readStatusOf(scanResult)) {
    // While the worker's single read-retry is pending the verdict is `pending`
    // (not checked yet), never a terminal `error`: the retry's own run decides.
    const retrying = Boolean(opts && opts.readRetrying) && isDeadlineReadPartial(scanResult);
    return { ...base, state: retrying ? 'pending' : 'error', reason: readVerdictSentence(scanResult, { retrying }), partial: readStatusOf(scanResult), cut: budgetCutOf(scanResult), readPartial: readPartialOf(scanResult, { retrying }) };
  }

  const counts = countBlocking(scanResult);

  // A diff-eligible scan (a pull request or branch head) that fell back to the whole repository AND
  // could not attribute findings to the change has nothing to judge the change by: its blockers are
  // the standing backlog. That is "not checked" (host: error), never "failed" on someone else's code
  // (Doctrine 1/6, Forbidden #25). Attributed fallbacks (base readable) still fail on in-change blockers.
  const fallbackReason = scanResult.engineMeta && typeof scanResult.engineMeta.diffScopeFallback === 'string' ? scanResult.engineMeta.diffScopeFallback : '';
  if (fallbackReason && !counts.attributed && counts.blocking > 0) {
    return {
      ...base, ...counts, state: 'error', diffScopeFallback: fallbackReason,
      reason: `Not checked: the diff scope fell back to the whole repository (${fallbackReason}) and findings could not be attributed to this change, so ${counts.blocking} blocking finding(s) cannot be judged as new — not a pass, not a block`,
    };
  }
  const wouldFail = counts.attributed ? counts.blockingInChange > 0 : counts.blocking > 0;
  const state = enforced && wouldFail ? 'failure' : 'success';

  const blockers = wouldFail ? blockingFindingsOf(scanResult, counts) : [];
  const blockedModules = wouldFail && blockers.length === 0 ? failedModuleNames(scanResult) : [];
  const blockerHeadline = wouldFail ? headlineOf(blockers, blockedModules) : '';
  const named = blockerHeadline ? `: ${blockerHeadline}` : '';
  let reason;
  if (counts.source === 'none') reason = 'no findings';
  else if (!wouldFail && counts.blocking > 0) reason = `${counts.blocking} blocking finding(s), all pre-existing — not enforced on this change`;
  else if (!wouldFail) reason = counts.softErrors > 0 ? `${counts.softErrors} low-confidence error(s) held back` : 'no blocking findings';
  else if (counts.attributed) reason = `${counts.blockingInChange} blocking finding(s) in this change${named}`;
  else reason = `${counts.blocking} blocking finding(s) (base unknown — whole repo enforced)${named}`;
  if (!enforced && wouldFail) reason += ' · advisory mode, not enforced';

  // A budget-cut run keeps its state (we never block a customer for our own
  // time-out, Forbidden #25) but is never described as a pass: the reason
  // leads with the engine's own "not a pass" sentence, on every path (the
  // registry path returns before the gateStatus check in countBlocking).
  const cut = budgetCutOf(scanResult);
  const sentence = partialSentence(scanResult);
  if (sentence) reason = `${sentence} · ${reason}`;
  const coverage = treeCoverageOf(scanResult);
  if (coverage) reason += ` · ${coverage.sentence}`;
  const diffScope = diffScopeOf(scanResult);
  if (diffScope) reason += ` · ${diffScope.sentence}`;
  const unreadFiles = unreadFilesOf(scanResult);
  if (unreadFiles) reason += ` · ${unreadFiles.sentence}`;
  const baseUnread = baseUnreadOf(scanResult);
  if (baseUnread) reason += ` · ${baseUnread.sentence}`;
  const notChecked = notCheckedSentence(scanResult);
  if (notChecked) reason += ` · ${notChecked}`;

  // A changed file that was never read: a clean verdict becomes "could not judge"
  // (error, never the green tick). A real blocker keeps its failure; the words lead.
  const unread = unreadChangedSentence(scanResult);
  if (unread) reason = `${unread} · ${reason}`;
  const finalState = unread && state === 'success' ? 'error' : state;

  return { ...base, ...counts, blockers, blockedModules, blockerHeadline, state: finalState, wouldFail, partial: cut ? cut.status : null, cut, coverage, diffScope, unreadChanged: Boolean(unread), unreadFiles, baseUnread, reason };
}

/**
 * The one short naming of what made a verdict red, used by every status line
 * (GitHub commit status, Merjax status, the gate_runs summary). Never empty
 * for a failing verdict (KI 147: "1 blocking finding" naming nothing made
 * authors ask a human): the first blocker (`rule file:line`, +N more); with no
 * finding list, the module(s) that failed; with neither, says it is not named.
 */
function headlineOf(blockers, blockedModules) {
  if (blockers.length > 0) return namedBlockers(blockers, { names: BLOCKERS_NAMED_MAX, more: 'full list in the scan report' });
  if (blockedModules.length > 0) return `module ${blockedModules[0]}${blockedModules.length > 1 ? ` +${blockedModules.length - 1} more` : ''} (no finding list; see the full report)`;
  return 'not named (no finding list; see the full report)';
}

/** How many blockers a verdict sentence names, and how many a list (comment, callback payload) carries. */
const BLOCKERS_NAMED_MAX = 5;
const BLOCKERS_LISTED_MAX = 25;

/**
 * `rule file:line, rule file:line +N more`: up to `names` blockers, fewer when `room`
 * characters would be exceeded (a commit status is 140 long), never fewer than one.
 * `more` is an optional note after the "+N more".
 */
function namedBlockers(blockers, { names = BLOCKERS_NAMED_MAX, room = Infinity, more = '' } = {}) {
  const note = more ? ` (${more})` : '';
  let shown = Math.min(names, blockers.length);
  const render = (k) => `${blockers.slice(0, k).map(blockerBrief).join(', ')}${blockers.length > k ? ` +${blockers.length - k} more${note}` : ''}`;
  while (shown > 1 && render(shown).length > room) shown -= 1;
  return render(shown);
}

/**
 * The blockers IN THIS CHANGE of a stored scan result, for the host to show and for the
 * callback payload: `blocking === true && inDiff === true`, the filter that reproduces the
 * verdict counts. Sorted by file then line, capped at BLOCKERS_LISTED_MAX with the cap
 * stated (`truncated`, `total`), never silent. Carries no evidence and no file content.
 * @returns {{total:number, shown:number, truncated:boolean, findings:{module:string, rule:string, file:string, line:number|null, message:string, ignoreLine:string|null}[]}}
 */
function inChangeBlockersOf(scanResult) {
  const all = scanResult && Array.isArray(scanResult.findings) ? scanResult.findings : [];
  const mine = all
    .filter((f) => f && !f.duplicateOf && f.blocking === true && f.inDiff === true)
    .map((f) => ({
      module: String(f.module || ''),
      rule: customerRuleId(f.rule, f.module) || 'unknown',
      file: typeof f.file === 'string' ? f.file : '',
      line: Number.isInteger(f.line) ? f.line : null,
      message: String(f.message || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      ignoreLine: typeof f.ignoreLine === 'string' && f.ignoreLine ? f.ignoreLine.replace(/[\r\n]+/g, ' ').slice(0, 300) : null,
    }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : (a.line ?? 0) - (b.line ?? 0)));
  const findings = mine.slice(0, BLOCKERS_LISTED_MAX);
  return { total: mine.length, shown: findings.length, truncated: mine.length > findings.length, findings };
}

/** Names of the modules a scan reported as failed, for a red verdict that has no finding list. */
function failedModuleNames(scanResult) {
  const modules = scanResult && Array.isArray(scanResult.modules) ? scanResult.modules : [];
  return modules.filter((m) => m && m.status === 'failed' && typeof m.name === 'string' && m.name).map((m) => m.name);
}

/** The one rendering of a blocker's location and name: `rule file:line`. */
function blockerBrief(b) {
  return `${b.rule}${b.where ? ` ${b.where}` : ''}`;
}

/**
 * The blocking findings behind a failing verdict, named (Doctrine 1/6: a red
 * check that does not say what made it red makes the author ask a human).
 * Same set countBlocking counted: registry findings that block (only those in
 * the change when attributed), or the legacy checks of severity error. An engine
 * BLOCKED verdict without a finding list yields [] and the caller says so.
 * @returns {{rule:string, where:string, message:string}[]}
 */
function blockingFindingsOf(scanResult, counts) {
  if (!scanResult || !counts) return [];
  if (counts.source === 'registry') {
    return scanResult.findings
      .filter((f) => f && !f.duplicateOf && f.blocking === true && (!counts.attributed || f.inDiff))
      .map((f) => ({ src: f, rule: customerRuleId(f.rule, f.module) || 'unknown', where: f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '', message: String(f.message || '') }));
  }
  if (counts.source !== 'legacy') return [];
  const out = [];
  for (const m of Array.isArray(scanResult.modules) ? scanResult.modules : []) {
    if (!m || !Array.isArray(m.checks)) continue;
    for (const c of m.checks) {
      if (!c || c.severity !== 'error' || c.passed === true) continue;
      const file = c.file || c.filePath || '';
      out.push({ rule: ruleIdentity(c) || m.name || 'unknown', where: file ? `${file}${c.line ? `:${c.line}` : ''}` : '', message: String(c.message || '') });
    }
  }
  return out;
}

function countBlocking(scanResult) {
  const findings = Array.isArray(scanResult.findings) ? scanResult.findings : null;
  const hasRegistry = findings && scanResult.findingSummary && typeof scanResult.findingSummary === 'object';

  if (hasRegistry) {
    const live = findings.filter((f) => f && !f.duplicateOf);
    const blockingList = live.filter((f) => f.blocking === true);
    const attributed = typeof scanResult.changedFiles === 'number'
      && live.some((f) => typeof f.inDiff === 'boolean');
    const blockingInChange = attributed ? blockingList.filter((f) => f.inDiff).length : blockingList.length;
    return {
      source: 'registry',
      attributed,
      blocking: blockingList.length,
      blockingInChange,
      blockingPreExisting: attributed ? blockingList.length - blockingInChange : 0,
      // An accepted-risk override (`f.overriddenBy`, engine
      // finding-registry) is a recorded decision, not low confidence — it
      // is never reported as "held back".
      softErrors: live.filter((f) => f.severity === 'error' && !f.blocking && !f.overriddenBy).length,
    };
  }

  const gateStatus = scanResult.engineMeta && scanResult.engineMeta.gateStatus;
  // REPORT_ONLY (engine #842 DR-a): the gate was not applied; nothing blocked.
  // PARTIAL / NOT_CHECKED: the budget cut the run; nothing that ran blocked.
  if (gateStatus === 'PASSED' || gateStatus === 'BLOCKED' || gateStatus === 'REPORT_ONLY' || gateStatus === 'PARTIAL' || gateStatus === 'NOT_CHECKED') {
    const blocking = gateStatus === 'BLOCKED' ? 1 : 0;
    return { source: 'engine', attributed: false, blocking, blockingInChange: blocking, blockingPreExisting: 0, softErrors: 0 };
  }

  // Legacy: the in-memory runTier fallback (checks as an array of
  // {severity}) or a module that only reports status. No confidence data
  // exists here, so error severity is the best available signal.
  const modules = Array.isArray(scanResult.modules) ? scanResult.modules : [];
  let blocking = 0;
  let sawAnything = false;
  for (const m of modules) {
    if (!m) continue;
    if (Array.isArray(m.checks)) {
      sawAnything = true;
      blocking += m.checks.filter((c) => c && c.severity === 'error' && c.passed !== true).length;
    } else if (m.status === 'failed') {
      sawAnything = true;
      blocking += 1;
    } else if (m.status) {
      sawAnything = true;
    }
  }
  return {
    source: sawAnything ? 'legacy' : 'none',
    attributed: false,
    blocking,
    blockingInChange: blocking,
    blockingPreExisting: 0,
    softErrors: 0,
  };
}

module.exports = { unreadChangedStatusText, unreadChangedFilesOf, unreadChangedLines, pathCodeSpan, UNREAD_CHANGED_LISTED_MAX, readCoverageOf, readStatusOf, readVerdictSentence, isDeadlineReadPartial, readPartialOf, crashedModulesOf, crashCountsOf, completedModulesOf, crashMetadataParams, deferredModulesForStorage, engineMetaFromRow, verdictFieldsOf, storedVerdictOf, BUDGET_SKIP_REASON, gradeWithheldOf, storedGradeWithheldOf, storedScoreForRead, scoreForStorage, ungradedBadgeText, ungradedLine, computeGateVerdict, blockingFindingsOf, blockerBrief, namedBlockers, inChangeBlockersOf, BLOCKERS_LISTED_MAX, BLOCKERS_NAMED_MAX, treeCoverageOf, CHANGED_READ_CLAUSE, CHANGED_READ_CLAUSE_UNDER_LIMIT, changedReadClauseFor, diffScopeOf, diffScopeLead, isEngineFallback, fallbackSentence, partialSentence, incompleteRun, commitStateOf, unreadChangedSentence, unreadFilesOf, baseUnreadOf, budgetCutOf, partialSummaryOf, checkedOf, budgetDeferredNamesOf, budgetMetaOf, telemetryGateStatus, gateMetadataParams, engineMetaFromMetadata, storedScoreReadableSql, notCheckedModulesOf, notCheckedSentence, neutralReason };
