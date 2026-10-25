/**
 * Adversarial mutator trainer (Wave 3).
 *
 * The "self-test the gate" trainer. Picks a sample of known-good source
 * files, applies single-operator mutations via the canonical mutation
 * engine (src/core/mutation-engine.js), then runs the gate against each
 * mutated version and asks ONE QUESTION:
 *
 *   Does the gate emit a NEW error compared to its findings against the
 *   unmutated original of the same file?
 *
 * If YES → the mutation was caught. Good — coverage holds.
 * If NO  → the mutation slipped through. That's a COVERAGE HOLE. Report.
 * A mutant the gate rejects as a SYNTAX error is neither: the engine made
 * code that does not parse (e.g. `=> ` → `=>= `), which proves nothing
 * about coverage, so it is counted as `invalidMutants`, not as caught.
 *
 * THREE STATES. A run that could not get a baseline, tried nothing, or ran
 * out of budget says NOT CHECKED with the reason (report.notChecked) and
 * never "No coverage holes detected". Measured on main 2026-10-25: the
 * nightly printed "Mutations tried: 0 ... No coverage holes detected." over
 * "baseline gate run produced no parseable output — aborting". The cause:
 * the gate was called with `--projectRoot`, which is not a flag; in CI
 * (CI=true on the runner) an unknown flag is a usage error, exit 2, nothing
 * on stdout. Fixed here: `--project`, plus `--file` (one file per run) and
 * `--no-artifacts`. Two more defects sat behind it and are fixed too:
 *   - the findings were read from `checks[]` / `findings[]`, but the
 *     --json report's list is `issues[]` (`checks` is a count object), so
 *     every mutant would have been a "hole";
 *   - hole entries read `line` / `operator` / `before` / `after`, but a
 *     candidate carries `lineNumber` / `mutation.name` / `original` /
 *     `mutated`.
 *
 * BUDGET: up to 6 files, up to 3 mutations each, `quick` suite, each gate
 * run scoped to the one file (~30 s on this repo, measured 2026-10-25;
 * a whole-repo quick scan took 60.6 s, over the old 60 s per-run timeout).
 * A wall-clock budget (default 22 min) stops the loop; what it did not
 * reach is reported NOT CHECKED. Override via opts.{maxFiles,
 * maxMutationsPerFile, suite, timeoutMs, budgetMs}.
 *
 * IMPORTANT: the mutated file is written IN PLACE in repoRoot and restored
 * after each gate run (in a finally, and on SIGTERM / SIGINT, so a step
 * timeout does not leave the checkout mutated). Run it on a checkout no
 * other job is reading.
 *
 * RESILIENCE: never throws. Per-mutation failures are counted as
 * `mutationsErrored` with the reason in errors[]; the loop continues.
 *
 * Output:
 *   tests/auto-generated/coverage-holes.json   (machine-readable holes)
 *   ~/.gatetest/trainers/adversarial-mutator-latest.json
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MutationEngine = require('../../../../src/core/mutation-engine.js');
const { notCheckedLines } = require('./not-checked.js');

const DEFAULT_MAX_FILES = 6;
const DEFAULT_MAX_MUTATIONS_PER_FILE = 3;
const DEFAULT_SUITE = 'quick';
const DEFAULT_TIMEOUT_PER_RUN_MS = 180_000;
const DEFAULT_BUDGET_MS = 22 * 60_000;
// This package's own CLI: the gate under test, whichever repo is scanned.
const DEFAULT_GATE_BIN = path.join(__dirname, '..', '..', '..', '..', 'bin', 'gatetest.js');

let _warnedOnce = false;
function warnOnce(msg) {
  if (_warnedOnce) return;
  _warnedOnce = true;
  // eslint-disable-next-line no-console
  console.warn(`[adversarial-mutator] ${msg}`);
}

// ---------------------------------------------------------------------------
// Source-file selection — pick a representative sample, not everything
// ---------------------------------------------------------------------------

const EXCLUDE_PATH_RE = /(?:^|\/)(?:node_modules|\.next|\.git|coverage|dist|build|tests?|__tests__|spec|specs|auto-generated)\/|\.(?:test|spec|min|bundle)\.[a-z]+$/i;

function listSourceFiles(repoRoot, opts = {}) {
  const max = opts.maxFiles || DEFAULT_MAX_FILES;
  const candidateDirs = ['src', 'website/app/lib'];
  const out = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
      if (EXCLUDE_PATH_RE.test('/' + rel)) continue;
      if (e.isDirectory()) {
        walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      if (!/\.(?:js|mjs|cjs|ts|mts|cts)$/.test(e.name)) continue;
      out.push(rel);
    }
  }

  for (const d of candidateDirs) {
    const abs = path.join(repoRoot, d);
    if (fs.existsSync(abs)) walk(abs);
  }

  // Sample evenly across the discovered list so we hit multiple modules.
  if (out.length <= max) return out;
  const step = Math.max(1, Math.floor(out.length / max));
  const sampled = [];
  for (let i = 0; i < out.length && sampled.length < max; i += step) {
    sampled.push(out[i]);
  }
  return sampled;
}

// ---------------------------------------------------------------------------
// Gate runner — `node bin/gatetest.js --suite <s> --json --no-artifacts
// --project <root> --file <rel>`. Returns { report, exitCode, why }: the
// parsed JSON report, or null with the reason it could not be had.
// ---------------------------------------------------------------------------

function gateArgs(gateBin, repoRoot, suite, rel) {
  const args = [gateBin, '--suite', suite, '--json', '--no-artifacts', '--project', repoRoot];
  if (rel) args.push('--file', rel);
  return args;
}

function runGate(repoRoot, suite, timeoutMs, opts = {}) {
  const r = spawnSync(process.execPath, gateArgs(opts.gateBin || DEFAULT_GATE_BIN, repoRoot, suite, opts.file), {
    encoding: 'utf8',
    cwd: repoRoot,
    env: opts.env || process.env,
    timeout: timeoutMs || DEFAULT_TIMEOUT_PER_RUN_MS,
    maxBuffer: 50 * 1024 * 1024,
  });
  // The gate exits 1 on blocking findings: that is a result, not a failure.
  const report = parseJsonSafe(r.stdout);
  if (report && Array.isArray(report.issues)) return { report, exitCode: r.status, why: null };
  let why;
  if (r.error && r.error.code === 'ETIMEDOUT') why = `the gate did not finish within ${timeoutMs || DEFAULT_TIMEOUT_PER_RUN_MS} ms`;
  else if (r.error) why = `the gate could not be started (${r.error.message})`;
  else {
    const err = String(r.stderr || '').trim().split('\n').filter(Boolean).slice(0, 2).join(' / ');
    why = `the gate exited ${r.status === null ? `on signal ${r.signal}` : r.status} with no JSON report${err ? ` (${err.slice(0, 300)})` : ''}`;
  }
  return { report: null, exitCode: r.status, why };
}

function parseJsonSafe(text) {
  if (typeof text !== 'string') return null;
  // The gate may print non-JSON banner lines before the JSON object.
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < 0 || end < start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Findings comparison — over the --json report's issues[]
// ---------------------------------------------------------------------------

function issueList(report) {
  if (!report) return [];
  if (Array.isArray(report.issues)) return report.issues;
  // Older shapes, kept for callers that hand in their own report.
  if (Array.isArray(report.checks)) return report.checks;
  if (Array.isArray(report.findings)) return report.findings;
  return [];
}

function countBy(report, wantError) {
  const out = new Map();
  for (const c of issueList(report)) {
    if (!c || typeof c !== 'object') continue;
    const severity = c.severity || (c.passed === false ? 'error' : 'info');
    if ((severity === 'error') !== wantError) continue;
    // issues[] carries module + ruleId; older shapes carry one rule name.
    const key = c.ruleId ? `${c.module || '?'}:${c.ruleId}` : (c.rule || c.ruleKey || c.module || '?');
    out.set(key, (out.get(key) || 0) + 1);
  }
  return out;
}

function errorCountByRule(report) {
  return countBy(report, true);
}

function grownKeys(before, after) {
  const out = [];
  for (const [k, n] of after.entries()) if ((before.get(k) || 0) < n) out.push(k);
  return out.sort();
}

/**
 * @returns {{ verdict: 'caught'|'invalid'|'hole', newErrors: string[], newSignals: string[] }}
 *   caught  — a new error the baseline did not have
 *   invalid — the only new errors say the mutant does not parse
 *   hole    — no new error (newSignals lists new warnings / notes, if any)
 */
function classifyMutant(baseline, mutated) {
  const newErrors = grownKeys(countBy(baseline, true), countBy(mutated, true));
  const newSignals = grownKeys(countBy(baseline, false), countBy(mutated, false));
  if (newErrors.length === 0) return { verdict: 'hole', newErrors, newSignals };
  // A new syntax error means the mutant does not parse: the engine's fault,
  // not a catch (other modules then fail on it too, so look for it first).
  if (newErrors.some((k) => k.startsWith('syntax:'))) return { verdict: 'invalid', newErrors, newSignals };
  return { verdict: 'caught', newErrors, newSignals };
}

/**
 * @returns true if `mutated` introduces a new error rule OR raises the
 *          error count for a rule already present in `baseline`.
 */
function mutationWasCaught(baseline, mutated) {
  return grownKeys(errorCountByRule(baseline), errorCountByRule(mutated)).length > 0;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run the adversarial mutator against the repo.
 *
 * @param {object} [opts]
 * @param {string} [opts.repoRoot=process.cwd()]
 * @param {number} [opts.maxFiles]
 * @param {number} [opts.maxMutationsPerFile]
 * @param {string} [opts.suite]            'quick' | 'full' | …
 * @param {boolean} [opts.dryRun=false]    if true, do not run gate; just
 *                                         enumerate would-be mutations.
 * @param {number} [opts.timeoutMs]        per gate run
 * @param {number} [opts.budgetMs]         wall clock for the whole run
 * @param {string} [opts.gateBin]          the CLI to run (default: this package's)
 * @param {object} [opts.env]              env for the gate (default process.env)
 * @returns {Promise<object>}
 */
async function run(opts = {}) {
  const repoRoot = opts.repoRoot || process.cwd();
  const maxFiles = opts.maxFiles || DEFAULT_MAX_FILES;
  const maxMutationsPerFile = opts.maxMutationsPerFile || DEFAULT_MAX_MUTATIONS_PER_FILE;
  const suite = opts.suite || DEFAULT_SUITE;
  const dryRun = !!opts.dryRun;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_PER_RUN_MS;
  const budgetMs = opts.budgetMs || DEFAULT_BUDGET_MS;
  const startedAt = Date.now();
  const gateOpts = { gateBin: opts.gateBin, env: opts.env };

  const files = listSourceFiles(repoRoot, { maxFiles });
  const result = {
    generatedAt: new Date().toISOString(),
    repoRoot,
    suite,
    files: files.length,
    notChecked: [],
    gateRuns: 0,
    mutationsTried: 0,
    mutationsCaught: 0,
    invalidMutants: 0,
    mutationsErrored: 0,
    caught: [],
    coverageHoles: [],
    errors: [],
  };
  if (files.length === 0) {
    result.notChecked.push({ input: 'source-files', reason: `no source files found under src/ or website/app/lib/ in ${repoRoot}` });
    return result;
  }

  const filesNotReached = [];
  let mutantsNotReached = 0;
  for (const rel of files) {
    if (!dryRun && Date.now() - startedAt > budgetMs) {
      filesNotReached.push(rel);
      continue;
    }
    const abs = path.join(repoRoot, rel);
    let source;
    try {
      source = fs.readFileSync(abs, 'utf8');
    } catch (err) {
      result.errors.push(`${rel}: read failed: ${err.message}`);
      continue;
    }

    let candidates;
    try {
      candidates = MutationEngine.generateMutations(source).slice(0, maxMutationsPerFile);
    } catch (err) {
      result.errors.push(`${rel}: generateMutations crashed: ${err.message}`);
      continue;
    }
    if (candidates.length === 0) continue;

    if (dryRun) {
      result.mutationsTried += candidates.length;
      continue;
    }

    // Baseline: the same file, unmutated, same scope.
    result.gateRuns++;
    const base = runGate(repoRoot, suite, timeoutMs, { ...gateOpts, file: rel });
    if (!base.report) {
      result.errors.push(`${rel}: baseline gate run failed: ${base.why}`);
      result.notChecked.push({ input: 'gate-baseline', reason: `${rel}: ${base.why}, so none of its mutations were tried` });
      continue;
    }

    let reached = 0;
    for (const candidate of candidates) {
      if (Date.now() - startedAt > budgetMs) break;
      reached++;
      const mutated = MutationEngine.applyCandidate(source, candidate);
      if (mutated === source) continue;
      result.mutationsTried++;
      const at = `${rel}:${candidate.lineNumber}`;
      const operator = (candidate.mutation && candidate.mutation.name) || '?';

      const restore = () => {
        try {
          fs.writeFileSync(abs, source, 'utf8');
          return true;
        } catch (restoreErr) {
          result.errors.push(`${at}: could not restore the original after mutation — ${restoreErr.message}`);
          return false;
        }
      };
      // A step timeout sends SIGTERM: put the file back before going.
      const onSignal = (sig) => { restore(); process.exit(sig === 'SIGINT' ? 130 : 143); };
      process.once('SIGTERM', onSignal);
      process.once('SIGINT', onSignal);
      let mut;
      try {
        fs.writeFileSync(abs, mutated, 'utf8');
        result.gateRuns++;
        mut = runGate(repoRoot, suite, timeoutMs, { ...gateOpts, file: rel });
      } catch (err) {
        mut = { report: null, why: `write failed: ${err.message}` };
      } finally {
        // ALWAYS restore the file even if the gate run threw — and if the
        // restore itself fails the checkout is left mutated, which is the
        // one outcome this trainer must never hide (self-scan 2026-09-13).
        restore();
        process.removeListener('SIGTERM', onSignal);
        process.removeListener('SIGINT', onSignal);
      }
      if (!mut.report) {
        result.mutationsErrored++;
        result.errors.push(`${at}: gate run on the mutant failed: ${mut.why}`);
        continue;
      }
      const entry = {
        file: rel,
        line: candidate.lineNumber,
        operator,
        before: typeof candidate.original === 'string' ? candidate.original.trim() : null,
        after: typeof candidate.mutated === 'string' ? candidate.mutated.trim() : null,
      };
      const { verdict, newErrors, newSignals } = classifyMutant(base.report, mut.report);
      if (verdict === 'caught') {
        result.mutationsCaught++;
        result.caught.push({ ...entry, newErrors });
      } else if (verdict === 'invalid') {
        result.invalidMutants++;
      } else {
        result.coverageHoles.push({
          ...entry,
          newSignals,
          note: 'Mutation slipped through — the gate emitted no new error for this file vs its baseline',
        });
      }
    }
    mutantsNotReached += candidates.length - reached;
  }

  if (filesNotReached.length > 0 || mutantsNotReached > 0) {
    const parts = [];
    if (mutantsNotReached > 0) parts.push(`${mutantsNotReached} mutant(s) of files already started`);
    if (filesNotReached.length > 0) parts.push(`${filesNotReached.length} of ${files.length} sampled file(s): ${filesNotReached.join(', ')}`);
    result.notChecked.push({
      input: 'budget',
      reason: `the wall budget (${Math.round(budgetMs / 1000)} s) ran out before ${parts.join(' and ')}`,
    });
  }
  if (result.mutationsErrored > 0) {
    result.notChecked.push({ input: 'gate-runs', reason: `${result.mutationsErrored} mutant(s) got no gate verdict (errors below), so they are neither caught nor holes` });
  }
  if (result.mutationsTried === 0 && result.notChecked.length === 0) {
    result.notChecked.push({ input: 'mutations', reason: 'no mutation was tried (the sampled files produced no candidates)' });
  }
  return result;
}

/**
 * NOT CHECKED for a report, including reports written before notChecked
 * existed (docs/trainer/2026-10-25-adversarial-mutator.json): tried nothing
 * means checked nothing, whatever the errors say.
 */
function reportNotChecked(report) {
  const list = Array.isArray(report.notChecked) ? report.notChecked.slice() : [];
  if (list.length === 0 && !report.mutationsTried) {
    const why = (report.errors || [])[0];
    list.push({ input: 'mutations', reason: why ? `no mutation was tried: ${why}` : 'no mutation was tried' });
  }
  return list;
}

function renderMarkdown(report) {
  const lines = [];
  const nc = reportNotChecked(report);
  lines.push('# Adversarial Mutator — Nightly Self-Test');
  lines.push('');
  lines.push(`_Generated ${report.generatedAt}_`);
  lines.push('');
  const invalid = report.invalidMutants ? ` Invalid (do not parse, not counted): ${report.invalidMutants}.` : '';
  const errored = report.mutationsErrored ? ` No verdict: ${report.mutationsErrored}.` : '';
  lines.push(`Suite: \`${report.suite}\`. Files sampled: ${report.files}. Mutations tried: ${report.mutationsTried}. Caught: **${report.mutationsCaught}**. Holes: **${report.coverageHoles.length}**.${invalid}${errored}`);
  lines.push('');
  lines.push(...notCheckedLines(nc));
  if (report.coverageHoles.length === 0) {
    if (nc.length === 0) lines.push('_No coverage holes detected. (Sample only — not exhaustive.)_');
  } else {
    lines.push('## Coverage holes');
    lines.push('');
    lines.push('| File | Line | Operator | Before → After |');
    lines.push('| --- | --- | --- | --- |');
    for (const h of report.coverageHoles.slice(0, 50)) {
      const before = (h.before || '').slice(0, 40).replace(/\|/g, '\\|');
      const after  = (h.after  || '').slice(0, 40).replace(/\|/g, '\\|');
      lines.push(`| \`${h.file}\` | ${h.line} | ${h.operator} | \`${before}\` → \`${after}\` |`);
    }
  }
  if ((report.caught || []).length > 0) {
    lines.push('');
    lines.push('## Caught');
    lines.push('');
    lines.push('| File | Line | Operator | New error(s) |');
    lines.push('| --- | --- | --- | --- |');
    for (const c of report.caught.slice(0, 50)) {
      lines.push(`| \`${c.file}\` | ${c.line} | ${c.operator} | ${(c.newErrors || []).join(', ').replace(/\|/g, '\\|')} |`);
    }
  }
  if (report.errors.length > 0) {
    lines.push('');
    lines.push('## Errors during run');
    lines.push('');
    for (const e of report.errors.slice(0, 20)) lines.push(`- ${e}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main() {
  const report = await run({});
  // eslint-disable-next-line no-console
  console.log(renderMarkdown(report)); // code-quality-ok — CLI trainer prints markdown report to stdout
  const outDir = path.join(os.homedir(), '.gatetest', 'trainers');
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'adversarial-mutator-latest.json'), JSON.stringify(report, null, 2));
  } catch { /* error-ok — the latest-report file is a convenience copy; the report is already returned */ }
  // Also write a machine-readable holes file under tests/auto-generated/
  // so the nightly workflow can include it in the trainer PR.
  try {
    const holesDir = path.join(process.cwd(), 'tests', 'auto-generated');
    fs.mkdirSync(holesDir, { recursive: true });
    fs.writeFileSync(path.join(holesDir, 'coverage-holes.json'), JSON.stringify({
      generatedAt: report.generatedAt,
      coverageHoles: report.coverageHoles,
    }, null, 2));
  } catch { /* error-ok — the holes file is a convenience copy for the nightly PR; the report is already returned */ }
}

if (require.main === module) {
  main().catch((err) => {
    warnOnce(`fatal: ${err && err.message}`);
    process.exit(0);
  });
}

module.exports = {
  run,
  renderMarkdown,
  _listSourceFiles: listSourceFiles,
  _errorCountByRule: errorCountByRule,
  _mutationWasCaught: mutationWasCaught,
  _classifyMutant: classifyMutant,
  _gateArgs: gateArgs,
  _parseJsonSafe: parseJsonSafe,
  reportNotChecked,
};
