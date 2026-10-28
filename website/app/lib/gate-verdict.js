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
const { budgetVerdictSentence, cutStatusOf, gradeWithheldReason, GATE_LABELS, GATE_SHAPES, BUDGET_SKIP_REASON } = require('../../../src/core/gate-status.js');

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
function partialStatusOf(scanResult) {
  // The ranking (a cut outranks report-only) is gate-status.js's, not ours.
  return cutStatusOf(scanResult && scanResult.engineMeta);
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
 * The budget cut in numbers — `{status, ran, intended, deferred, seconds}` —
 * or null for a full run. Prefers `engineMeta.budget` (runner summary.budget);
 * falls back to counting the budget entries in `engineMeta.deferred` for a
 * result recorded before that field existed.
 */
function budgetCutOf(scanResult) {
  const status = partialStatusOf(scanResult);
  if (!status) return null;
  const meta = scanResult.engineMeta;
  const b = meta.budget && typeof meta.budget === 'object' ? meta.budget : null;
  const budgetEntries = (Array.isArray(meta.deferred) ? meta.deferred : []).filter((d) => d && /^budget \d+s/.test(String(d.reason)));
  const ran = b && typeof b.ran === 'number' ? b.ran : (Array.isArray(scanResult.modules) ? scanResult.modules.length : 0);
  const deferred = b && typeof b.deferredCount === 'number' ? b.deferredCount : budgetEntries.length;
  const intended = b && typeof b.intended === 'number' ? b.intended : ran + deferred;
  const seconds = b && typeof b.seconds === 'number' ? b.seconds : null;
  return { status, ran, intended, deferred, seconds };
}

/**
 * The one sentence every text surface prints for a budget-cut scan, or null.
 * Built by src/core/gate-status.js (budgetVerdictSentence), never restated.
 */
function partialSentence(scanResult) {
  const cut = budgetCutOf(scanResult);
  if (!cut) return null;
  return budgetVerdictSentence({
    gateStatus: cut.status,
    budget: { seconds: cut.seconds === null ? undefined : cut.seconds, intended: cut.intended, ran: cut.ran, deferredCount: cut.deferred },
  });
}

/**
 * The budget cut as it is put on a customer-facing API response: the numbers
 * `budgetCutOf` reads plus the ONE sentence (`partialSentence`), or null for a
 * run that was not cut. `/api/scan/run` and `GET /api/v1/scans/:id` both
 * return this as `partial`, so the sentence a customer reads is the sentence
 * the PR comment and the commit status carry, never a second wording.
 *
 * @param {object} scanResult
 * @returns {{status:'PARTIAL'|'NOT_CHECKED', ran:number, intended:number, deferred:number, seconds:number|null, sentence:string}|null}
 */
function partialSummaryOf(scanResult) {
  const cut = budgetCutOf(scanResult);
  if (!cut) return null;
  return { ...cut, sentence: partialSentence(scanResult) };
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
 *   - results missing / not an array       cannot be told from a full scan: kept
 * The engine verdict (`engine`, `engineMeta`, `partial`) is not a column, so
 * the SQL rule needs none; the JS rule reads it only when a caller supplies it
 * (the stored row never has it). tests/gt-f90-stored-score-readers.test.js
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
  const cut = `CASE WHEN jsonb_typeof(${q}results) = 'array' THEN (jsonb_array_length(${q}results) = 0 OR ${q}results @> '${cutMark}'::jsonb) ELSE false END`;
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
  if (!partialStatusOf(scanResult)) return [];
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
  if (!cut) return [];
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
 * @param {object|null} engineMeta
 * @returns {{engineMeta: object|null, partial: object|null, checked: 'full'|'partial'|'not_checked'}}
 */
function verdictFieldsOf(engineMeta) {
  const r = { engineMeta };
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
  const fields = verdictFieldsOf(meta);
  // The row's own budget mark names the state exactly (PARTIAL or NOT_CHECKED);
  // `storedGradeWithheldOf` alone reads every null score as NOT_CHECKED.
  const gradeWithheld = meta ? meta.gateStatus : storedGradeWithheldOf(row);
  if (fields.checked === 'full' && gradeWithheld === 'NOT_CHECKED') fields.checked = 'not_checked';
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
  };
}

/**
 * The verdict and budget numbers as Stripe payment-intent metadata (the paid
 * scan's only stored result), so a cut run keeps saying it was cut after the
 * request is gone: `/api/scan/status` and the cached replay in `/api/scan/run`
 * rebuild the same `engineMeta` from these keys. Empty for a result with no
 * engine verdict.
 *
 * @param {object|undefined} engineMeta  the run's `engineMeta`
 * @returns {Record<string,string>}  keys already in `metadata[...]` form
 */
function gateMetadataParams(engineMeta) {
  const meta = budgetMetaOf({ engineMeta });
  if (!meta) return {};
  const out = { 'metadata[gate_status]': meta.gateStatus.slice(0, 20) };
  const b = meta.budget;
  if (b) {
    const fields = [['budget_ran', 'ran'], ['budget_intended', 'intended'], ['budget_deferred', 'deferredCount'], ['budget_seconds', 'seconds']];
    for (const [key, field] of fields) {
      if (typeof b[field] === 'number') out[`metadata[${key}]`] = String(b[field]);
    }
  }
  return out;
}

/**
 * The inverse of `gateMetadataParams`: the `engineMeta` slice a stored paid
 * scan's metadata describes, or null when it carries no verdict (a result
 * stored before GT-3.12, which is then not claimed to be cut).
 *
 * @param {Record<string,string>|undefined} metadata  payment-intent metadata
 * @returns {{gateStatus:string, deferred:Array, budget:object}|null}
 */
function engineMetaFromMetadata(metadata) {
  const gateStatus = metadata && metadata.gate_status;
  if (!gateStatus) return null;
  const num = (v) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
  return {
    gateStatus,
    deferred: [],
    budget: {
      ran: num(metadata.budget_ran),
      intended: num(metadata.budget_intended),
      deferredCount: num(metadata.budget_deferred),
      seconds: num(metadata.budget_seconds),
    },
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
 *   reason: string,
 * }}
 */
function computeGateVerdict(scanResult, mode = 'advisory') {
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
    return { ...base, state: 'error', reason: String((scanResult && scanResult.error) || 'no scan result') };
  }
  if (scanResult.status && scanResult.status !== 'complete') {
    return { ...base, state: 'error', reason: `scan status ${scanResult.status}` };
  }

  const counts = countBlocking(scanResult);
  const wouldFail = counts.attributed ? counts.blockingInChange > 0 : counts.blocking > 0;
  const state = enforced && wouldFail ? 'failure' : 'success';

  let reason;
  if (counts.source === 'none') reason = 'no findings';
  else if (!wouldFail && counts.blocking > 0) reason = `${counts.blocking} blocking finding(s), all pre-existing — not enforced on this change`;
  else if (!wouldFail) reason = counts.softErrors > 0 ? `${counts.softErrors} low-confidence error(s) held back` : 'no blocking findings';
  else if (counts.attributed) reason = `${counts.blockingInChange} blocking finding(s) in this change`;
  else reason = `${counts.blocking} blocking finding(s) (base unknown — whole repo enforced)`;
  if (!enforced && wouldFail) reason += ' · advisory mode, not enforced';

  // A budget-cut run keeps its state (we never block a customer for our own
  // time-out, Forbidden #25) but is never described as a pass: the reason
  // leads with the engine's own "not a pass" sentence, on every path (the
  // registry path returns before the gateStatus check in countBlocking).
  const cut = budgetCutOf(scanResult);
  const sentence = partialSentence(scanResult);
  if (sentence) reason = `${sentence} · ${reason}`;

  return { ...base, ...counts, state, wouldFail, partial: cut ? cut.status : null, cut, reason };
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

module.exports = { deferredModulesForStorage, engineMetaFromRow, verdictFieldsOf, storedVerdictOf, BUDGET_SKIP_REASON, gradeWithheldOf, storedGradeWithheldOf, storedScoreForRead, storedScoreReadableSql, scoreForStorage, ungradedBadgeText, ungradedLine, computeGateVerdict, isEngineFallback, fallbackSentence, partialSentence, budgetCutOf, partialSummaryOf, checkedOf, budgetDeferredNamesOf, budgetMetaOf, telemetryGateStatus, gateMetadataParams, engineMetaFromMetadata };
