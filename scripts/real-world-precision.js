#!/usr/bin/env node
/**
 * Real-world precision gate — scan pinned third-party repos, hold the line.
 *
 * On 2026-09-04 the "known-good corpus must stay clean" job was green while
 * every real repository it had never seen was BLOCKED: express 2, flask 2,
 * fastify 6, got 20, zod 51, hono 55. The corpus meant to guarantee precision
 * held two synthetic fixtures — `empty-js-module` and `modern-node-idioms`.
 *
 * That is not a gap in coverage, it is a gap in KIND. Every rule in this
 * engine was written and tuned against this repository, so this repository is
 * the one codebase on which their false-positive rate cannot be measured. The
 * only honest test is code we did not write and cannot quietly adjust.
 *
 * Ceilings ratchet DOWN. Raising one to make a build pass is how the engine
 * goes back to blocking express, so a raise should arrive with the same
 * scrutiny as any other regression.
 *
 * TWO WRITERS, ONE RULE (2026-09-15). This script writes two files that
 * tests/precision-page-sync.test.js holds equal: reliability-corpus/
 * real-world.json (the ceilings) and website/app/data/precision.json (the
 * public table). Two writers race on them — the nightly bot's rolling PR
 * (flywheel/site-stats, .github/workflows/dogfood-nightly.yml) and any
 * branch that runs --ratchet. Regenerate on the MERGED tree; never merge a
 * stats PR over a branch that ratcheted after the PR was cut. On 2026-09-14
 * the bot's PR #491 (engine 1.61.0: got 12, django 59) was cut in the
 * morning, the integration branch ratcheted got -> 0 and django -> 46 that
 * evening, and the "update branch" merge (20531fdd) kept the bot's
 * precision.json beside the ratcheted manifest — main went red at 118331dc.
 * A rolling PR that is behind a ratchet on main is stale: close it and let
 * the next nightly re-cut it, or re-run this script on main. Never resolve
 * that conflict by hand — the numbers come from a scan, not a merge tool.
 *
 * Usage:
 *   node scripts/real-world-precision.js                  # all repos
 *   node scripts/real-world-precision.js --repo express   # one repo
 *   node scripts/real-world-precision.js --update         # print measured counts
 *   node scripts/real-world-precision.js --triage         # print each blocking finding with no verdict, as paste-ready entries for reliability-corpus/verdicts.json
 *   node scripts/real-world-precision.js --require-verdicts  # fail any repo that verdicts.json does not cover (default: print it as not covered, ceiling gates)
 *   node scripts/real-world-precision.js --ratchet        # lower any ceiling to this run's count (never raise; floors untouched)
 *   node scripts/real-world-precision.js --shard 2/3 --write-json out.json --reports-dir reports/
 *                                                         # one shard of the manifest (see shardOf); never with --ratchet or --repo
 *   node scripts/real-world-precision.js --affected [--changed-files <csv|file>] [--base-ref <ref>] [--dry-run|--list-selected] [--json]
 *                                                         # affected-only repos (GT-F.311 / KI 254); unaffected repos marked NOT_CHECKED
 *
 * SHARDS (2026-10-24). Gluecron caps a workflow step at 30 minutes and the
 * whole corpus took ~12 min on a 4-vCPU box, so .gluecron/workflows/
 * precision.yml runs it as N shard steps: `--shard i/N` scans the repos
 * shardOf() assigns to shard i (round-robin by manifest position, so every
 * repo is in exactly one shard), judges them exactly as a whole run would,
 * and writes its evidence with --write-json for scripts/ops/
 * precision-verdict.js, which joins the shards and calls any manifest repo
 * that no shard measured NOT CHECKED. A shard JSON is written even when a
 * repo could not be measured — the verdict needs to know WHICH — and never
 * carries the per-rule table or the calibration, which only a whole-corpus
 * run can measure. --ratchet needs the whole corpus and refuses --shard.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { runFreshScan } = require('./lib/fresh-scan-report');
const { startHeartbeat } = require('./lib/scan-heartbeat');
const { resolveCliPlan, formatAffectedPlan, planPayload, buildAffectedJson } = require('./lib/precision-affected');

const ROOT = path.resolve(__dirname, '..');
const MANIFEST = path.join(ROOT, 'reliability-corpus', 'real-world.json');
// The CLI with the first-party licence grant (ADR-011): licensed modules run on the corpus.
const GATETEST = path.join(ROOT, 'scripts', 'lib', 'first-party-cli.js');
const { calibrate, findingsFromReport } = require(path.join(ROOT, 'src', 'core', 'confidence-calibration'));
const { ruleIdentity } = require(path.join(ROOT, 'src', 'core', 'rule-identity'));
const { BLOCK_THRESHOLD, wouldBlockFinding } = require(path.join(ROOT, 'src', 'core', 'confidence'));
const { controlPairCounts } = require(path.join(ROOT, 'src', 'core', 'control-pairs'));
const verdictsLib = require('./corpus-verdicts');


const VALUE_FLAGS = { '--repo': 'repo', '--write-json': 'writeJson', '--shard': 'shard', '--reports-dir': 'reportsDir', '--changed-files': 'changedFiles', '--base-ref': 'baseRef' };
const BOOL_FLAGS = { '--update': 'update', '--ratchet': 'ratchet', '--triage': 'triage', '--require-verdicts': 'requireVerdicts', '--keep': 'keep', '--affected': 'affected', '--dry-run': 'dryRun', '--list-selected': 'listSelected', '--json': 'json' };

function parseArgs(argv) {
  const opts = { repo: null, update: false, keep: false, writeJson: null, ratchet: false, shard: null, reportsDir: null, triage: false, requireVerdicts: false, affected: false, changedFiles: null, baseRef: null, dryRun: false, listSelected: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (VALUE_FLAGS[argv[i]]) { opts[VALUE_FLAGS[argv[i]]] = argv[i + 1]; i += 1; }
    else if (BOOL_FLAGS[argv[i]]) opts[BOOL_FLAGS[argv[i]]] = true;
    else throw new Error(`unknown option ${argv[i]} (an unknown flag must never start a whole-corpus run by accident)`);
  }
  return opts;
}

/** Shallow-clone one commit. Fails loudly — a skipped repo must never read as a pass. */
function clone(repo, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const run = (args) => spawnSync('git', args, { cwd: dest, encoding: 'utf8', stdio: 'pipe' });
  let r = run(['init', '-q']);
  if (r.status !== 0) throw new Error(`git init failed: ${r.stderr || r.stdout}`);
  r = run(['remote', 'add', 'origin', repo.url]);
  if (r.status !== 0) throw new Error(`git remote add failed: ${r.stderr || r.stdout}`);
  r = run(['fetch', '--depth', '1', '-q', 'origin', repo.sha]);
  if (r.status !== 0) throw new Error(`git fetch of ${repo.sha.slice(0, 8)} failed: ${r.stderr || r.stdout}`);
  r = run(['checkout', '-q', 'FETCH_HEAD']);
  if (r.status !== 0) throw new Error(`git checkout failed: ${r.stderr || r.stdout}`);
}

/**
 * Findings that are NOT evidence about rule precision, in one place. The
 * corpus judges GateTest's rules on pinned code; these two kinds change with
 * the day or the machine while the code does not, so they are printed per
 * repo, written into the JSON, and left out of the ceiling/floor judgement.
 * Never hidden: a reader sees "+ 1 environment finding" beside the count.
 *
 *   live — `npm audit` asks the advisory database as it is TODAY: the corpus
 *     pins got at 687eb7dc, yet on 2026-10-03 it went from 0 to 3 blocking
 *     with no engine change — a high advisory published against
 *     http-cache-semantics / cacheable-request (reproduced with the engine
 *     from before and after the PR under test: identical).
 *
 *   environment — `unit-tests:run` is the pinned project's OWN test suite,
 *     run by OUR toolchain as OUR user. On 2026-10-24 (main a4056b18) gin
 *     measured 1 blocking against a ceiling of 0: its
 *     TestSaveUploadedFileWithPermissionFailed (context_test.go:274) expects
 *     a permission error, and a root user never gets one. On a runner
 *     without `go` the same check cannot run at all. Either way the scan
 *     environment judged gin's tests; no rule judged gin's code. The
 *     module's other checks (coverage, a missing test dir, a quarantined
 *     flake) are rules about the code and stay judged — the pattern is the
 *     one check name, not the module.
 *
 * One definition, used by `evidenceKind` only; tested in
 * tests/real-world-precision-live.test.js.
 * @type {ReadonlyArray<{kind: 'live'|'environment', re: RegExp, source: string}>}
 */
const NOT_RULE_EVIDENCE = Object.freeze([
  Object.freeze({ kind: 'live', re: /^security:npm-audit(?::|$)/, source: 'npm audit' }),
  Object.freeze({ kind: 'environment', re: /^unit-tests:run(?::|$)/, source: 'unit-tests:run' }),
]);

/**
 * Which kind of not-rule evidence a rule identity is, or null for a rule
 * finding that the ceiling/floor judges. Pure.
 * @param {string} rule
 * @returns {'live'|'environment'|null}
 */
function evidenceKind(rule) {
  const hit = NOT_RULE_EVIDENCE.find((e) => e.re.test(rule || ''));
  return hit ? hit.kind : null;
}

/**
 * Is this finding in the summary line's blocking COUNT? It blocked — the
 * report's own `blocking` flag when it carries one (findingsFromReport
 * computes it with the runner's predicate: not suppressed, not overridden,
 * isBlockingFinding at BLOCK_THRESHOLD), otherwise the gate's confidence
 * rule on its own — and it was not folded into another module's report of
 * the same defect (`foldedInto`, the runner's one fold definition,
 * src/core/confidence.js foldBlockingChecks, recomputed by
 * findingsFromReport). One threshold, one fold, both imported.
 */
function blocked(f) {
  if (f.foldedInto) return false;
  if (typeof f.blocking === 'boolean') return f.blocking;
  return wouldBlockFinding({ severity: 'error', confidence: typeof f.confidence === 'number' ? f.confidence : 1 }, BLOCK_THRESHOLD);
}

/**
 * The findings a verdict is about: those in the blocking count that are rule
 * evidence (not folded, not live/environment). Pure. Null when the report
 * could not be read.
 * @param {Array<object>|null} findings
 */
function verdictFindings(findings) {
  if (!Array.isArray(findings)) return null;
  return findings.filter((f) => blocked(f) && !evidenceKind(f.rule));
}

/**
 * The folds of one repo's blocking count, for the log and the JSON: each
 * blocking report folded into another module's report of the same defect.
 * Pure. Null when the report could not be read.
 * @param {Array<{rule: string, module?: string|null, blocking?: boolean, foldedInto?: string|null, file?: string|null, line?: number|null}>|null} findings
 * @returns {Array<{module: string|null, rule: string, file: string|null, line: number|null, into: string}>|null}
 */
function foldsOf(findings) {
  if (!Array.isArray(findings)) return null;
  return findings
    .filter((f) => f.blocking === true && f.foldedInto)
    .map((f) => ({ module: f.module || null, rule: f.rule, file: f.file || null, line: f.line || null, into: f.foldedInto }));
}

/**
 * Every planted vulnerability of a recall repo, judged on its own line
 * (2026-10-25, the duplicate fold). A floor counts findings; a count can
 * hold while a planted vulnerability goes quiet and an unrelated finding
 * takes its place — so each planted vulnerability that blocked when the
 * list was written must still be in the blocking COUNT (blocked() above:
 * blocking and not folded away) at its own file and line, by one of the
 * rules listed for it. Pure.
 *
 * `expect: "blocks"` entries are judged; `expect: "not-blocking"` entries are
 * the recall gaps, recorded so a rule that starts catching one can be
 * promoted, and never judged. Findings null (report unreadable) → null: the
 * caller cannot judge recall and says so.
 * @param {Array<{id: string, file: string, line: number, expect: string, rules: Array<{module: string, rule: string}>}>} planted
 * @param {Array<object>|null} findings
 * @returns {{present: string[], missing: Array<{id: string, file: string, line: number, kind: string}>}|null}
 */
function plantedPresence(planted, findings) {
  if (!Array.isArray(findings)) return null;
  const present = [];
  const missing = [];
  for (const v of planted || []) {
    if (v.expect !== 'blocks') continue;
    const fires = findings.some((f) => blocked(f)
      && f.file === v.file && f.line === v.line
      && (v.rules || []).some((r) => r.module === f.module && r.rule === f.rule));
    if (fires) present.push(v.id);
    else missing.push({ id: v.id, file: v.file, line: v.line, kind: v.kind });
  }
  return { present, missing };
}

/**
 * Load a repo's planted-vulnerability list (`planted` in the manifest names
 * a file beside it). Throws — and the caller records the repo as NOT
 * CHECKED — when the file is missing, malformed, empty of judged entries,
 * or pinned to a different commit than the manifest: line numbers are only
 * true at the commit they were read at.
 * @param {{name: string, sha: string, planted?: string}} repo
 * @param {string} dir  the manifest's directory
 * @returns {Array<object>|null}  null when the repo has no planted list
 */
function loadPlanted(repo, dir) {
  if (!repo.planted) return null;
  const data = JSON.parse(fs.readFileSync(path.join(dir, repo.planted), 'utf8'));
  if (data.repo !== repo.name) throw new Error(`${repo.planted} is the planted list of ${JSON.stringify(data.repo)}, not ${repo.name}`);
  if (data.sha !== repo.sha) throw new Error(`${repo.planted} was read at ${String(data.sha).slice(0, 8)}, the manifest pins ${repo.sha.slice(0, 8)} — re-read the planted lines at the pinned commit`);
  const vulns = Array.isArray(data.vulns) ? data.vulns : [];
  for (const v of vulns) {
    if (!v || typeof v.id !== 'string' || typeof v.file !== 'string' || !Number.isInteger(v.line) || v.line < 1
      || !['blocks', 'not-blocking'].includes(v.expect)
      || (v.expect === 'blocks' && (!Array.isArray(v.rules) || v.rules.length === 0))) {
      throw new Error(`${repo.planted}: malformed entry ${JSON.stringify(v)}`);
    }
  }
  if (!vulns.some((v) => v.expect === 'blocks')) throw new Error(`${repo.planted}: no entry is judged (expect "blocks")`);
  return vulns;
}

/**
 * Split a repo's blocking count into rule findings and the two kinds of
 * not-rule evidence. Pure.
 *
 * `findings` is every error-severity finding of the report, SOFT ones
 * included (confidence under the block threshold), while `blocking` counts
 * only the ones that blocked. So only a not-rule finding that BLOCKED is
 * taken out of the count; a soft one never was in it and is counted apart
 * (softLive / softEnvironment), reported, never subtracted. PR 6974 review
 * (b51e6448): subtracting a soft unit-tests:run (0.4, a test file under
 * examples/) from `blocking` erased a real blocking rule finding.
 *
 * Not trusted, so nothing is subtracted and everything is counted (kinds
 * null = not measured — a silent pass is the one answer this file exists to
 * prevent): `findings` null (the JSON report could not be read), or a report
 * whose blocking findings do not number exactly `blocking` (the report and
 * the summary line disagree, so which findings the count is made of is
 * unknown). `mismatch` carries the report's count for the note.
 * @param {number} blocking
 * @param {Array<{rule: string, confidence?: number, blocking?: boolean}>|null} findings
 * @returns {{ruleBlocking: number, live: number|null, environment: number|null,
 *   softLive: number|null, softEnvironment: number|null, mismatch?: number}}
 */
function splitFindings(blocking, findings) {
  const untrusted = { ruleBlocking: blocking, live: null, environment: null, softLive: null, softEnvironment: null };
  if (!Array.isArray(findings)) return untrusted;
  const inReport = findings.filter(blocked).length;
  if (inReport !== blocking) return { ...untrusted, mismatch: inReport };
  const out = { ruleBlocking: blocking, live: 0, environment: 0, softLive: 0, softEnvironment: 0 };
  for (const f of findings) {
    const kind = evidenceKind(f.rule);
    if (!kind) continue;
    if (blocked(f)) {
      out[kind] += 1;
      out.ruleBlocking -= 1;
    } else {
      out[kind === 'live' ? 'softLive' : 'softEnvironment'] += 1;
    }
  }
  return out;
}

/**
 * One repo's verdict from its measurement. Pure, so the gin case and the
 * NodeGoat floor are tested without a clone (tests/real-world-precision-shard.test.js).
 * `blocking` is the RULE count after the split; `note` is the text printed
 * after the count; `failure` is the line the gate prints, or null.
 * @param {{name: string, maxBlocking?: number, minBlocking?: number}} repo
 * @param {{blocking: number, findings: Array<{rule: string}>|null}} m
 * `unjudged` is true when the repo cannot be judged at all (a floor on an
 * untrusted split): the caller records it as not measured, never as a row.
 * @returns {{blocking: number, live: number|null, environment: number|null, softLive: number|null,
 *   softEnvironment: number|null, ok: boolean, unjudged: boolean, failure: string|null, note: string, bound: string}}
 */
function judgeRepo(repo, m) {
  const split = splitFindings(m.blocking, m.findings);
  const { ruleBlocking, live, environment, softLive, softEnvironment } = split;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let note = '';
  if (typeof split.mismatch === 'number') {
    note = ` (live advisories and environment findings: not measured — report disagrees with the summary line (${split.mismatch} blocking in the report, ${m.blocking} in the summary), all counted)`;
  } else if (live === null) {
    note = ' (live advisories and environment findings: not measured — report unreadable)';
  } else {
    if (live) note += ` + ${plural(live, 'live-advisory finding')} (npm audit, not judged)`;
    if (environment) note += ` + ${plural(environment, 'environment finding')} (unit-tests:run, not judged)`;
    if (softLive) note += `; ${plural(softLive, 'soft live-advisory finding')} below the block threshold (npm audit, not blocking, not subtracted)`;
    if (softEnvironment) note += `; ${plural(softEnvironment, 'soft environment finding')} below the block threshold (unit-tests:run, not blocking, not subtracted)`;
  }
  let ok = true;
  let failure = null;
  let bound = '';
  if (typeof repo.maxBlocking === 'number') {
    bound = `ceiling ${repo.maxBlocking}`;
    // No readable report, no ceiling verdict (PR 7014 review). Ceilings are
    // the measured count with no headroom, so "count every blocking finding"
    // would read nest's 2 live advisories, apollo-server's 3 or gin's
    // environment finding as a rule over-firing and print "Fix the rule".
    // Like a floor, the repo is recorded as not measurable, which the
    // verdict shows as NOT CHECKED: still red, without a wrong count. (A
    // report that disagrees with the summary is still judged on everything
    // counted — the report was read; its disagreement is the failure.)
    if (!Array.isArray(m.findings)) {
      return {
        blocking: ruleBlocking, live, environment, softLive, softEnvironment, ok: false, unjudged: true, note, bound,
        failure: `${repo.name}: could not be measured — NOT CHECKED: report unreadable — the ceiling cannot be judged: the JSON report could not be read, so its live advisories and environment findings cannot be told from rule findings`,
      };
    }
    ok = ruleBlocking <= repo.maxBlocking;
    if (!ok) {
      failure = `${repo.name}: ${ruleBlocking} blocking findings, ceiling is ${repo.maxBlocking}. `
        + 'Something started over-firing on code we do not control. Fix the rule — '
        + 'do not raise the ceiling.';
    }
  } else if (typeof repo.minBlocking === 'number') {
    bound = `floor ${repo.minBlocking}`;
    // An untrusted split counts every live/environment finding: the safe
    // side for a ceiling, the UNSAFE side for a floor — NodeGoat's blocking
    // npm-audit findings would count toward recall (PR 6974 round-2 review
    // ab0ca7bb: 30 rule + 12 live, floor 40, a mismatched summary of 43 read
    // as ok). So a floor is never judged on an untrusted split: the repo is
    // recorded as not measurable, which the verdict shows as NOT CHECKED.
    if (live === null) {
      const why = typeof split.mismatch === 'number'
        ? `the report disagrees with the summary line (${split.mismatch} blocking in the report, ${m.blocking} in the summary)`
        : 'the JSON report could not be read';
      return {
        blocking: ruleBlocking, live, environment, softLive, softEnvironment, ok: false, unjudged: true, note, bound,
        failure: `${repo.name}: could not be measured — recall floor cannot be judged: ${why}, so its live and environment findings cannot be separated`,
      };
    }
    ok = ruleBlocking >= repo.minBlocking;
    if (!ok) {
      failure = `${repo.name}: only ${ruleBlocking} blocking findings, floor is ${repo.minBlocking}. `
        + 'Recall dropped — a deliberately vulnerable app stopped failing. A quieter '
        + 'scanner is not a better one.';
    }
  }
  // Per-vulnerability recall: every planted vulnerability on its own line.
  let planted = null;
  if (Array.isArray(m.planted)) {
    planted = plantedPresence(m.planted, m.findings);
    if (planted === null) {
      return {
        blocking: ruleBlocking, live, environment, softLive, softEnvironment, ok: false, unjudged: true, note, bound, planted,
        failure: `${repo.name}: could not be measured — its planted vulnerabilities cannot be judged: the JSON report could not be read`,
      };
    }
    note += `; planted ${planted.present.length}/${planted.present.length + planted.missing.length} firing on their own line`;
    if (planted.missing.length) {
      ok = false;
      const lost = `${repo.name}: ${planted.missing.length === 1 ? '1 planted vulnerability no longer fires on its own line' : `${planted.missing.length} planted vulnerabilities no longer fire on their own lines`} — `
        + planted.missing.map((v) => `${v.id} (${v.file}:${v.line}, ${v.kind})`).join('; ')
        + '. Recall dropped on a vulnerability the corpus plants on purpose; a count that still clears the floor does not excuse it.';
      failure = failure ? `${failure} ${lost}` : lost;
    }
  }
  return { blocking: ruleBlocking, live, environment, softLive, softEnvironment, ok, unjudged: false, failure, note, bound, planted };
}

/**
 * The repos of shard `index` of `of`: round-robin by manifest position
 * (shard 1 of 3 is positions 1, 4, 7, …), so the split is deterministic,
 * every repo is in exactly one shard, manifest order is kept inside a shard,
 * and the heavy repos (django, rails, prisma sit apart in the manifest)
 * are spread rather than stacked. Pure; a shard past the corpus size is
 * empty and the caller says so.
 * @template T
 * @param {T[]} repos
 * @param {number} index 1-based
 * @param {number} of
 * @returns {T[]}
 */
function shardOf(repos, index, of) {
  return repos.filter((_, i) => i % of === index - 1);
}

/**
 * Parse `--shard i/n`: two positive integers, 1 <= i <= n, nothing else.
 * Throws with the reason — a shard that cannot be parsed must never fall
 * back to the whole corpus, which would make a shard step do N times the
 * work and the verdict read N copies of every repo.
 * @param {string|undefined} text
 * @returns {{index: number, of: number}}
 */
function parseShard(text) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(text));
  if (!m) throw new Error(`--shard wants i/n with both positive integers, got ${JSON.stringify(text)}`);
  const index = Number(m[1]);
  const of = Number(m[2]);
  if (index > of) throw new Error(`--shard ${text}: shard ${index} does not exist in a split of ${of}`);
  return { index, of };
}

/**
 * Blocking count for one repo.
 *
 * Read from the summary line the runner prints:
 *   "  Errors:   2 blocking, 13 soft (low confidence)"  -> 2
 *   "  Errors:   0"                                      -> 0
 * Exit code is deliberately NOT used: a repo is allowed to block (NodeGoat
 * must), so the number is the signal, not pass/fail.
 */
function scan(dir, run = runFreshScan) {
  // GT-F.28: the report is read from a directory made for THIS scan
  // (scripts/lib/fresh-scan-report.js), never from the clone — a repo that
  // commits its own gatetest-report-latest.json cannot lend a crashed scan
  // its numbers.
  // cveFeed is skipped: the corpus measures rule precision on pinned bytes, and a live advisory feed answers
  // differently on each day an advisory is published (it has its own control tests, tests/cve-feed*.test.js).
  const beat = startHeartbeat(path.basename(dir));
  let r;
  try {
    r = run([GATETEST, 'scan', '--suite', 'full', '--skip-module', 'cveFeed', '--project', dir], {
      cwd: ROOT,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 20 * 60 * 1000,
    }, { label: 'realworld' });
  } finally {
    beat.stop();
  }
  if (r.crash) throw new Error(`NOT CHECKED: ${r.crash}`);
  const m = r.output.match(/^\s*Errors:\s*(\d+)\s*(?:blocking)?/m);
  if (!m) {
    throw new Error(
      'NOT CHECKED: could not read a blocking count from the scan output — the summary format may have changed.\n' +
      `Last 40 lines:\n${r.output.split('\n').slice(-40).join('\n')}`,
    );
  }
  return { blocking: Number(m[1]), findings: readFindings(r.reportText), reportText: r.reportText };
}

/**
 * Every error-severity finding of the run, with its confidence, from the
 * text of the JSON report THIS scan wrote — the input to confidence
 * calibration (the Fifty, move 09). `null` when there is no report text or
 * it cannot be read: the calibration is then reported as not measured, and
 * a ceiling / floor as NOT CHECKED, never as "no findings".
 * @param {string|null|undefined} reportText
 */
function readFindings(reportText) {
  if (typeof reportText !== 'string') return null;
  try {
    return findingsFromReport(JSON.parse(reportText), ruleIdentity);
  } catch { // error-ok — reported as calibration: null by the caller
    return null;
  }
}

/**
 * Remove the clone directory. Never throws: the verdict was computed before
 * this runs, and a cleanup failure is not a measurement. On CI a Gradle
 * daemon left behind by ktor's timed-out test run was still writing into
 * the directory, `rmSync` threw ENOTEMPTY, and a gate that had PASSED on
 * all sixteen repos exited 1 (2026-09-05). Retries cover a process that is
 * still exiting; anything else is reported and left for the runner.
 */
function removeTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 });
    return true;
  } catch (err) { // error-ok — reported below, the gate's verdict stands
    process.stderr.write(`(cleanup) could not remove ${dir}: ${err.message} — the verdict above stands\n`);
    return false;
  }
}

/**
 * Lower every ceiling above its measured count to that count. Pure: mutates
 * the manifest object it is given and returns the changes. Never raises a
 * ceiling (a higher count is a FAIL the caller must not have swallowed),
 * never touches a floor (recall is a floor, not a target).
 * @param {{repos: Array<{name:string, maxBlocking?:number, minBlocking?:number}>}} manifest
 *
 * `stamp` (optional) records WHY each lowered ceiling has its value, the way
 * NodeGoat's `floorReason` records its floor: every lowered repo gets
 * `ceilingReason` = `<stamp>: <from> -> <to> …`. A ceiling with no reason is
 * a number nobody can trace back to a run (the 2026-10-25 ratchet).
 * @param {Array<{name:string, blocking:number}>} measured
 * @param {string} [stamp] e.g. "2026-10-25, engine 1a2b3c4d, whole corpus"
 * @returns {Array<{name:string, from:number, to:number}>}
 */
function ratchetManifest(manifest, measured, stamp) {
  const byName = new Map(measured.map((m) => [m.name, m.blocking]));
  const changes = [];
  for (const repo of manifest.repos) {
    if (typeof repo.maxBlocking !== 'number') continue;
    const count = byName.get(repo.name);
    if (typeof count !== 'number' || count >= repo.maxBlocking) continue;
    changes.push({ name: repo.name, from: repo.maxBlocking, to: count });
    if (stamp) {
      repo.ceilingReason = `${stamp}: ratcheted ${repo.maxBlocking} -> ${count}, the measured blocking count (ceiling = count; never raised).`;
    }
    repo.maxBlocking = count;
  }
  return changes;
}

/**
 * Per-rule aggregate across the corpus (the Fifty, move 02): a per-repo
 * precision table proves little to a senior developer skimming for false
 * positives — a per-rule table with the corpus sha and control-pair evidence
 * is what gets checked. Built from the same `allFindings` this run already
 * collects for calibration (repo -> error-severity findings with rule,
 * confidence and module), so nothing new is measured, only aggregated.
 *
 * `onZeroCeilingRepos` counts findings (blocking OR softened) that landed on
 * a repo whose ceiling is 0 — our cleanest control repos. A rule that fires
 * only there, even softened, is the shape of a false positive; a rule that
 * never touches a zero-ceiling repo has never been wrong on code we call
 * clean. `controlPairs` comes from `src/core/control-pairs.js` — the one
 * definition of the `// control-pair: <ruleId>` marker.
 * @param {Array<{name: string, findings: Array<{rule:string, confidence:number, module:string|null}>|null}>} allFindings
 * @param {{repos: Array<{name:string, sha:string, maxBlocking?:number}>}} manifest
 * @param {Map<string, number>} controlPairsByRule
 */
function aggregateRulesByCorpus(allFindings, manifest, controlPairsByRule) {
  const repoByName = new Map(manifest.repos.map((r) => [r.name, r]));
  const zeroCeilingRepos = new Set(manifest.repos.filter((r) => r.maxBlocking === 0).map((r) => r.name));
  const byRule = new Map();

  for (const repo of allFindings) {
    if (!Array.isArray(repo.findings)) continue; // not measured on this run
    const meta = repoByName.get(repo.name);
    for (const f of repo.findings) {
      if (!byRule.has(f.rule)) {
        byRule.set(f.rule, { rule: f.rule, module: f.module || null, findings: 0, onZeroCeilingRepos: 0, repos: [] });
      }
      const entry = byRule.get(f.rule);
      entry.findings += 1;
      if (zeroCeilingRepos.has(repo.name)) entry.onZeroCeilingRepos += 1;
      if (meta && !entry.repos.some((r) => r.name === meta.name)) entry.repos.push({ name: meta.name, sha: meta.sha });
    }
  }

  return [...byRule.values()]
    .map((r) => ({ ...r, controlPairs: controlPairsByRule.get(r.rule) || 0 }))
    .sort((a, b) => b.findings - a.findings);
}

/**
 * Write the JSON report THIS scan produced into `--reports-dir` as
 * `<name>.json`, so the nightly's artifact carries the evidence without
 * keeping the clone. Returns the destination, or null when the scan wrote no
 * report (said in the log; the verdict for that repo is NOT CHECKED when it
 * needed the report). Takes the report text the scan returned, never a path
 * inside the clone (GT-F.28: that file may be one the repo committed).
 * @param {string|null|undefined} reportText
 */
function keepReport(reportText, repo, reportsDir) {
  if (typeof reportText !== 'string') return null;
  fs.mkdirSync(reportsDir, { recursive: true });
  const dest = path.join(reportsDir, `${repo.name}.json`);
  fs.writeFileSync(dest, reportText);
  return dest;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(2); }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

  // Refusals come BEFORE the first clone.
  let shard = null;
  if (opts.shard !== null) {
    if (opts.ratchet) { console.error('--ratchet needs the whole corpus: a ceiling lowered from one shard is a ceiling nobody measured the rest against. Run the ratchet on the merged tree without --shard.'); process.exit(2); }
    if (opts.repo) { console.error('--shard cannot be combined with --repo: a shard is a split of the whole manifest, not of a filter.'); process.exit(2); }
    try { shard = parseShard(opts.shard); } catch (err) { console.error(err.message); process.exit(2); }
  }

  let affectedPlan = null;
  if (opts.affected || opts.changedFiles !== null || opts.baseRef !== null) {
    try { affectedPlan = resolveCliPlan(opts, manifest, ROOT); } catch (err) { console.error(err.message); process.exit(2); }
  }

  let repos = affectedPlan ? affectedPlan.selected.map((s) => s.repo) : manifest.repos;
  if (!affectedPlan && opts.repo) repos = repos.filter((r) => r.name === opts.repo);
  if (!affectedPlan && shard) repos = shardOf(manifest.repos, shard.index, shard.of);

  const writeJsonFile = (dest, data) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, `${JSON.stringify(data, null, 2)}\n`); };
  const engineMeta = () => ({ engineVersion: require(path.join(ROOT, 'package.json')).version, engineCommit: engineCommit() });

  if (opts.dryRun || opts.listSelected) {
    const plan = affectedPlan || resolveCliPlan({ ...opts, affected: false, changedFiles: null, baseRef: null }, { repos }, ROOT);
    console.log(formatAffectedPlan(plan, { json: opts.json || opts.listSelected }));
    if (opts.writeJson) writeJsonFile(opts.writeJson, planPayload(plan));
    return;
  }
  if (affectedPlan && repos.length === 0) {
    console.log(formatAffectedPlan(affectedPlan, { json: opts.json }));
    if (opts.writeJson) writeJsonFile(opts.writeJson, buildAffectedJson(affectedPlan, engineMeta(), [], []));
    return;
  }
  if (repos.length === 0) {
    console.error(shard
      ? `Shard ${shard.index}/${shard.of} holds no repo: the manifest has ${manifest.repos.length} repos, so at most ${manifest.repos.length} shards can hold one.`
      : `No repo named "${opts.repo}" in ${path.relative(ROOT, MANIFEST)}`);
    process.exit(2);
  }
  if (shard) console.log(`Shard ${shard.index}/${shard.of}: ${repos.map((r) => r.name).join(', ')}`);
  if (affectedPlan) console.log(`Affected (${affectedPlan.classification}): ${repos.length}/${manifest.repos.length} selected, ${affectedPlan.skipped.length} NOT_CHECKED — ${affectedPlan.reason}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-realworld-'));
  const failures = [];
  const triage = [];
  let verdictsDoc;
  try {
    verdictsDoc = verdictsLib.loadVerdicts();
    const problems = verdictsLib.validateVerdicts(verdictsDoc, manifest);
    if (problems.length) throw new Error(`malformed:\n  - ${problems.join('\n  - ')}`);
  } catch (err) {
    // No readable verdict list is a gate that silently went back to counting.
    console.error(`Cannot load reliability-corpus/verdicts.json - ${err.message}`);
    process.exit(2);
  }
  const measured = [];
  const allFindings = [];

  // --shard with --write-json: evidence for scripts/ops/precision-verdict.js,
  // rewritten after EVERY repo, so a shard the 30-minute step cap kills
  // mid-corpus still leaves the repos it did measure on disk — the verdict
  // then names only the ones it never reached as NOT CHECKED, instead of
  // the whole shard. `complete` is false until the last repo is in.
  const writeShard = () => {
    if (!opts.writeJson || !shard) return;
    const out = {
      generatedAt: new Date().toISOString(),
      source: 'scripts/real-world-precision.js',
      note: 'One shard of the real-world corpus, written for scripts/ops/precision-verdict.js. A repo absent from `repos` was NOT measured by this shard; `failures` says why. Not the public precision table.',
      engineVersion: require(path.join(ROOT, 'package.json')).version,
      engineCommit: engineCommit(),
      shard: { index: shard.index, of: shard.of },
      expected: repos.map((r) => r.name),
      repos: measured,
      failures,
      complete: measured.length + failures.filter((f) => /could not be measured/.test(f)).length === repos.length,
    };
    fs.mkdirSync(path.dirname(opts.writeJson), { recursive: true });
    fs.writeFileSync(opts.writeJson, `${JSON.stringify(out, null, 2)}\n`);
  };

  try {
    for (const repo of repos) {
      const dest = path.join(tmp, repo.name);
      process.stdout.write(`\n--- ${repo.name} @ ${repo.sha.slice(0, 8)}\n    ${repo.why}\n`);
      let blocking;
      let findings;
      let reportText;
      let planted;
      try {
        planted = loadPlanted(repo, path.dirname(MANIFEST));
        clone(repo, dest);
        ({ blocking, findings, reportText } = scan(dest));
      } catch (err) {
        // A repo we could not measure is a failure, never a silent pass —
        // that confusion is the whole reason this file exists.
        failures.push(`${repo.name}: could not be measured — ${err.message}`);
        console.log(`    ERROR  ${err.message}`);
        writeShard();
        continue;
      }
      if (opts.reportsDir) {
        const kept = keepReport(reportText, repo, opts.reportsDir);
        console.log(kept ? `    report ${path.relative(ROOT, kept)}` : '    report: none written by the scan');
      }

      // Judge rules, not today's advisory feed and not the project's own
      // test suite under our toolchain (NOT_RULE_EVIDENCE).
      const v = judgeRepo(repo, { blocking, findings, ...(planted ? { planted } : {}) });
      const folds = foldsOf(findings);
      if (v.unjudged) {
        // Same path as a failed clone: not a row, a "could not be measured"
        // failure — so the shard JSON stays complete, the verdict shows NOT
        // CHECKED, and no ratchet or public table is written from it.
        failures.push(v.failure);
        console.log(`    NOT CHECKED  ${v.blocking} blocking (${v.bound})${v.note} — the ${v.bound.split(' ')[0]} cannot be judged`);
        writeShard();
        continue;
      }
      measured.push({
        name: repo.name, url: repo.url, sha: repo.sha, why: repo.why, blocking: v.blocking,
        // Live-advisory findings (npm audit against today's database); null = not measured.
        liveAdvisories: v.live,
        // Environment findings (unit-tests:run: the project's own suite under our toolchain); null = not measured.
        environmentFindings: v.environment,
        // Soft (below the block threshold) not-rule findings: never in the blocking count, so never subtracted; null = not measured.
        softLiveAdvisories: v.softLive,
        softEnvironmentFindings: v.softEnvironment,
        ...(typeof repo.maxBlocking === 'number' ? { ceiling: repo.maxBlocking } : {}),
        ...(typeof repo.minBlocking === 'number' ? { floor: repo.minBlocking } : {}),
        ok: v.ok,
        // The duplicate fold: blocking reports folded into another module's
        // report of the same defect (src/core/confidence.js
        // foldBlockingChecks); `blocking` above counts each defect once.
        // null = the report could not be read.
        folds,
        // Planted vulnerabilities (recall repos with a `planted` list):
        // which fire on their own line, which do not. Absent otherwise.
        ...(v.planted ? { planted: v.planted } : {}),
        // Error findings the confidence signals kept off the gate (null:
        // the JSON report could not be read, so not measured).
        softened: findings ? findings.length - blocking : null,
      });
      allFindings.push({
        name: repo.name,
        kind: typeof repo.minBlocking === 'number' ? 'recall' : 'precision',
        ...(typeof repo.minBlocking === 'number' ? { floor: repo.minBlocking } : {}),
        findings,
      });

      console.log(`    ${v.ok ? 'ok  ' : 'FAIL'}   ${v.blocking} blocking (${v.bound})${v.note}`);
      for (const f of folds || []) console.log(`    fold   ${f.file}:${f.line} [${f.module}] ${f.rule} -> ${f.into}`);
      if (v.planted) for (const id of v.planted.present) console.log(`    planted ok   ${id}`);
      if (v.planted) for (const x of v.planted.missing) console.log(`    planted MISSING ${x.id} (${x.file}:${x.line}, ${x.kind})`);
      if (v.failure) failures.push(v.failure);
      const vd = verdictsLib.judgeForGate({ repo, found: verdictFindings(findings), doc: verdictsDoc, requireVerdicts: opts.requireVerdicts });
      console.log(`    ${vd.failures.length ? 'FAIL' : 'info'}   ${vd.line}`);
      failures.push(...vd.failures);
      triage.push(...verdictsLib.triageEntries(repo.name, vd.judged ? vd.judged.unlisted : verdictFindings(findings)));
      writeShard();
    }
  } finally {
    if (!opts.keep) removeTmp(tmp);
  }

  if (opts.triage) {
    console.log('\nTriage - blocking findings with no verdict (set `verdict`, a real `reason`, and `fixRef` for a false positive; add the repo to `repos`):');
    console.log(JSON.stringify(triage, null, 2));
  }

  if (opts.update) {
    console.log('\nMeasured counts (for updating the manifest deliberately):');
    for (const m of measured) console.log(`  ${m.name.padEnd(10)} ${m.blocking}`);
  }

  // --ratchet: the Fifty, move 06. Ceilings only go down, and a run that
  // measured every repo and breached nothing is the evidence. Lower each
  // ceiling to this run's count, never raise one, never touch a floor, and
  // write the manifest — the nightly ships it on the rolling PR so a human
  // still names each drop before it merges. (Refused with --shard above.)
  if (opts.ratchet) {
    if (measured.length !== repos.length || failures.length) {
      console.log('\nNOT ratcheting: a repo could not be measured or a ceiling/floor was breached.');
    } else {
      const changes = ratchetManifest(manifest, measured, `${new Date().toISOString().slice(0, 10)}, scripts/real-world-precision.js --ratchet, whole corpus, engine ${engineCommit()}`);
      if (changes.length === 0) {
        console.log('\nRatchet: every ceiling already equals its measured count.');
      } else {
        fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
        console.log(`\nRatchet: ${changes.length} ceiling(s) lowered in ${path.relative(ROOT, MANIFEST)}:`);
        for (const c of changes) console.log(`  ${c.name.padEnd(18)} ${c.from} -> ${c.to}`);
        for (const m of measured) if (typeof m.ceiling === 'number') m.ceiling = manifest.repos.find((r) => r.name === m.name).maxBlocking;
      }
    }
  }

  // --write-json <path>: whole corpus writes the public table when every repo was measured;
  // --shard writes shard evidence for precision-verdict.js; --affected writes affected + NOT_CHECKED status.
  if (opts.writeJson && shard) {
    writeShard();
    console.log(`\nWrote ${path.relative(ROOT, opts.writeJson)} (shard ${shard.index}/${shard.of}: ${measured.length} of ${repos.length} repos measured, engine ${require(path.join(ROOT, 'package.json')).version}@${engineCommit()})`);
  } else if (opts.writeJson && affectedPlan) {
    const out = buildAffectedJson(affectedPlan, engineMeta(), measured, failures);
    writeJsonFile(opts.writeJson, out);
    console.log(`\nWrote ${path.relative(ROOT, opts.writeJson)} (affected: ${measured.length} measured, ${affectedPlan.skipped.length} NOT_CHECKED, engine ${out.engineVersion}@${out.engineCommit})`);
  } else if (opts.writeJson) {
    if (measured.length !== repos.length) {
      console.log(`\nNOT writing ${opts.writeJson}: ${repos.length - measured.length} repo(s) could not be measured.`);
    } else {
      const { engineVersion, engineCommit: commit } = engineMeta();
      const allReadable = allFindings.every((r) => Array.isArray(r.findings));
      const out = {
        generatedAt: new Date().toISOString(),
        source: 'scripts/real-world-precision.js',
        note: 'Measured on every run against pinned commits of repositories we do not control. Ceilings only ratchet down. Do not hand-edit — run the script.',
        engineVersion, engineCommit: commit, repos: measured,
        rules: aggregateRulesByCorpus(allFindings, manifest, controlPairCounts(path.join(ROOT, 'tests'))),
        rulesNote: 'Per-rule findings across the corpus, with the count on repositories held to a zero ceiling (our cleanest controls) and how many tests under tests/ are tagged as that rule\'s control pair. Same run as the table above; regenerated by the nightly dogfood scan, not on every merge.',
        calibration: allReadable ? calibrate({ repos: allFindings, threshold: BLOCK_THRESHOLD }) : null,
        calibrationNote: allReadable ? `Every error-severity finding of this run, by confidence, against the shipped block threshold ${BLOCK_THRESHOLD}. Written by the same run as the table above.` : 'Not measured: a JSON report could not be read on this run.',
      };
      writeJsonFile(opts.writeJson, out);
      console.log(`\nWrote ${path.relative(ROOT, opts.writeJson)} (${measured.length} repos, engine ${out.engineVersion}@${commit})`);
    }
  }

  if (affectedPlan && affectedPlan.skipped.length) {
    console.log(`\nUnaffected repos (${affectedPlan.skipped.length} NOT_CHECKED):`);
    for (const s of affectedPlan.skipped) console.log(`  - ${s.name} [NOT_CHECKED]: ${s.reason}`);
  }

  console.log('');
  if (failures.length) {
    console.log(`REAL-WORLD PRECISION GATE: FAILED${shard ? ` (shard ${shard.index}/${shard.of})` : ''}\n`);
    for (const f of failures) console.log(`  - ${f}`);
    console.log('');
    process.exit(1);
  }
  const suffix = shard ? `, shard ${shard.index}/${shard.of}` : (affectedPlan && affectedPlan.skipped.length ? `; ${affectedPlan.skipped.length} unaffected repo(s) NOT CHECKED` : '');
  console.log(`REAL-WORLD PRECISION GATE: PASSED (${measured.length} repo(s)${suffix})\n`);
}

/** The engine's short commit, or 'unknown' — a missing .git only costs the label. */
function engineCommit() {
  try {
    return require('child_process').execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch { // error-ok: the label on the page, nothing judged
    return 'unknown';
  }
}

if (require.main === module) main();

// `clone` is shared with scripts/head-to-head.js so the comparison table is
// measured on the same bytes as the gate — one clone routine, imported.
module.exports = {
  scan, clone, removeTmp, ratchetManifest, aggregateRulesByCorpus, MANIFEST,
  NOT_RULE_EVIDENCE, evidenceKind, splitFindings, judgeRepo, shardOf, parseShard, keepReport,
  verdictFindings, foldsOf, plantedPresence, loadPlanted, readFindings,
};
