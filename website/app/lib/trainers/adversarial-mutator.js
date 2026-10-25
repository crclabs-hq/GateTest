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
 * after each gate run. Before each mutant the original is written to a
 * sidecar (.gatetest/adversarial-mutator-restore.json); the gate runs
 * asynchronously, so SIGTERM / SIGINT stop it, the file is restored and the
 * run ends NOT CHECKED: terminated (exit 143) without writing another
 * mutant. SIGKILL cannot be handled: the next start, or
 * `--restore-only`, restores from the sidecar. Run it on a checkout no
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
const { spawn } = require('child_process');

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
// --project <root> --file <rel>`, run ASYNCHRONOUSLY so a SIGTERM handler
// can run while a gate is in flight (review of PR 7018: under spawnSync the
// handler could not run until the gate ended, then the signal was lost).
// Resolves { report, exitCode, why }: the parsed JSON report, or null with
// the reason it could not be had. Never rejects.
// ---------------------------------------------------------------------------

function gateArgs(gateBin, repoRoot, suite, rel) {
  const args = [gateBin, '--suite', suite, '--json', '--no-artifacts', '--project', repoRoot];
  if (rel) args.push('--file', rel);
  return args;
}

function runGate(repoRoot, suite, timeoutMs, opts = {}) {
  const limit = timeoutMs || DEFAULT_TIMEOUT_PER_RUN_MS;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, gateArgs(opts.gateBin || DEFAULT_GATE_BIN, repoRoot, suite, opts.file), {
        cwd: repoRoot,
        env: opts.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ report: null, exitCode: null, why: `the gate could not be started (${err.message})` });
      return;
    }
    if (opts.onChild) opts.onChild(child);
    const out = [];
    const err = [];
    let outBytes = 0;
    let timedOut = false;
    let startError = null;
    child.stdout.on('data', (d) => { outBytes += d.length; if (outBytes <= 50 * 1024 * 1024) out.push(d); });
    child.stderr.on('data', (d) => { if (err.length < 64) err.push(d); });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, limit);
    child.on('error', (e) => { startError = e; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (opts.onChild) opts.onChild(null);
      // The gate exits 1 on blocking findings: that is a result, not a failure.
      const report = parseJsonSafe(Buffer.concat(out).toString('utf8'));
      if (report && Array.isArray(report.issues)) {
        resolve({ report, exitCode: code, why: null });
        return;
      }
      let why;
      if (timedOut) why = `the gate did not finish within ${limit} ms`;
      else if (startError) why = `the gate could not be started (${startError.message})`;
      else {
        const e = Buffer.concat(err).toString('utf8').trim().split('\n').filter(Boolean).slice(0, 2).join(' / ');
        why = `the gate exited ${code === null ? `on signal ${signal}` : code} with no JSON report${e ? ` (${e.slice(0, 300)})` : ''}`;
      }
      resolve({ report: null, exitCode: code, why });
    });
  });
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
// Sidecar — the original of the file being mutated, written BEFORE the
// mutant. Nothing runs on SIGKILL; the next start (and the workflow's
// always-run restore step, `--restore-only`) puts the original back.
// Gitignored: under .gatetest/.
// ---------------------------------------------------------------------------

function sidecarPath(repoRoot) {
  return path.join(repoRoot, '.gatetest', 'adversarial-mutator-restore.json');
}

function writeSidecar(repoRoot, rel, original) {
  const p = sidecarPath(repoRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ file: rel, original, pid: process.pid, writtenAt: new Date().toISOString() }));
  fs.renameSync(tmp, p);
}

function clearSidecar(repoRoot) {
  try { fs.rmSync(sidecarPath(repoRoot), { force: true }); } catch { /* error-ok — a leftover sidecar is restored next start */ }
}

/**
 * Restore the file a killed run left mutated, if its sidecar is there.
 * Refuses a sidecar naming a path outside repoRoot.
 * @returns {{ restored: string[], errors: string[] }}
 */
function restoreFromSidecar(repoRoot) {
  const out = { restored: [], errors: [] };
  const p = sidecarPath(repoRoot);
  if (!fs.existsSync(p)) return out;
  let side;
  try {
    side = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    out.errors.push(`sidecar ${p} is unreadable (${err.message}); left in place for a human`);
    return out;
  }
  const rel = side && typeof side.file === 'string' ? side.file : '';
  const abs = path.resolve(repoRoot, rel);
  const inside = rel && !path.isAbsolute(rel) && abs.startsWith(path.resolve(repoRoot) + path.sep);
  if (!inside || typeof side.original !== 'string') {
    out.errors.push(`sidecar ${p} names "${rel}", which is not a file inside ${repoRoot}; not restored, left in place`);
    return out;
  }
  try {
    fs.writeFileSync(abs, side.original, 'utf8');
    out.restored.push(rel);
    clearSidecar(repoRoot);
  } catch (err) {
    out.errors.push(`could not restore ${rel} from ${p} (${err.message})`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Findings comparison — over the --json report's issues[]
// ---------------------------------------------------------------------------

// Modules whose findings are about the code's form, not its behaviour. A
// mutant they flag (run #10: a lint useless-escape on a mutated regex) is
// counted as `caughtByLint`, apart from a real catch.
const LINT_STYLE_MODULES = new Set(['lint', 'codeQuality']);

function issueList(report) {
  if (!report) return [];
  if (Array.isArray(report.issues)) return report.issues;
  // Older shapes, kept for callers that hand in their own report.
  if (Array.isArray(report.checks)) return report.checks;
  if (Array.isArray(report.findings)) return report.findings;
  return [];
}

function issueKey(c) {
  // issues[] carries module + ruleId; older shapes carry one rule name.
  return c.ruleId ? `${c.module || '?'}:${c.ruleId}` : (c.rule || c.ruleKey || c.module || '?');
}

function countBy(report, wantError) {
  const out = new Map();
  for (const c of issueList(report)) {
    if (!c || typeof c !== 'object') continue;
    const severity = c.severity || (c.passed === false ? 'error' : 'info');
    if ((severity === 'error') !== wantError) continue;
    const key = issueKey(c);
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
 * @param {object} baseline  the gate's report on the unmutated file
 * @param {object} mutated   the gate's report on the mutant
 * @param {number} [line]    the mutated line (1-based)
 * @returns {{ verdict: 'caught'|'caught-by-lint'|'invalid'|'hole', newErrors: string[], newSignals: string[] }}
 *   caught         — a new error from a behaviour module, on the mutated line
 *   caught-by-lint — new errors, but only lint-style ones (form, not behaviour)
 *   invalid        — a new syntax error: the mutant does not parse
 *   hole           — no new error on the mutated line from a behaviour module
 *                    (newErrors lists any that landed elsewhere)
 */
function classifyMutant(baseline, mutated, line) {
  const newErrors = grownKeys(countBy(baseline, true), countBy(mutated, true));
  const newSignals = grownKeys(countBy(baseline, false), countBy(mutated, false));
  if (newErrors.length === 0) return { verdict: 'hole', newErrors, newSignals };
  // A new syntax error means the mutant does not parse: the engine's fault,
  // not a catch (other modules then fail on it too, so look for it first).
  if (newErrors.some((k) => k.startsWith('syntax:'))) return { verdict: 'invalid', newErrors, newSignals };
  const grown = new Set(newErrors);
  const fresh = issueList(mutated).filter((c) => c && c.severity === 'error' && grown.has(issueKey(c)));
  const semantic = fresh.filter((c) => !LINT_STYLE_MODULES.has(c.module));
  if (semantic.some((c) => line == null || c.line === line)) return { verdict: 'caught', newErrors, newSignals };
  if (semantic.length === 0) return { verdict: 'caught-by-lint', newErrors, newSignals };
  return { verdict: 'hole', newErrors, newSignals };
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

  const result = {
    generatedAt: new Date().toISOString(),
    repoRoot,
    suite,
    files: 0,
    notChecked: [],
    terminated: null,
    recoveredFromSidecar: [],
    gateRuns: 0,
    mutationsTried: 0,
    mutationsCaught: 0,
    caughtByLint: 0,
    invalidMutants: 0,
    mutationsErrored: 0,
    caught: [],
    lintCaught: [],
    coverageHoles: [],
    errors: [],
  };

  // A run killed with SIGKILL left its file mutated: put it back first.
  const recovered = restoreFromSidecar(repoRoot);
  result.recoveredFromSidecar = recovered.restored;
  for (const e of recovered.errors) result.errors.push(e);
  if (recovered.errors.length > 0) {
    result.notChecked.push({ input: 'sidecar', reason: `a previous run's sidecar could not be restored (${recovered.errors[0]}), so nothing was mutated` });
    return result;
  }

  const files = listSourceFiles(repoRoot, { maxFiles });
  result.files = files.length;
  if (files.length === 0) {
    result.notChecked.push({ input: 'source-files', reason: `no source files found under src/ or website/app/lib/ in ${repoRoot}` });
    return result;
  }

  // SIGTERM / SIGINT (a step timeout, a cancelled job): stop the gate in
  // flight, let the loop restore the file, and end NOT CHECKED. The flag is
  // checked after every restore, so no further mutant is ever written.
  let current = null;
  const onSignal = (sig) => {
    if (!result.terminated) result.terminated = sig;
    if (current) { try { current.kill('SIGTERM'); } catch { /* error-ok — already gone */ } }
  };
  const gateOpts = { gateBin: opts.gateBin, env: opts.env, onChild: (c) => { current = c; } };
  if (!dryRun) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  const filesNotReached = [];
  let mutantsNotReached = 0;
  try {
    for (const rel of files) {
      if (!dryRun && (result.terminated || Date.now() - startedAt > budgetMs)) {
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
      const base = await runGate(repoRoot, suite, timeoutMs, { ...gateOpts, file: rel });
      if (result.terminated) { filesNotReached.push(rel); continue; }
      if (!base.report) {
        result.errors.push(`${rel}: baseline gate run failed: ${base.why}`);
        result.notChecked.push({ input: 'gate-baseline', reason: `${rel}: ${base.why}, so none of its mutations were tried` });
        continue;
      }

      let reached = 0;
      for (const candidate of candidates) {
        if (result.terminated || Date.now() - startedAt > budgetMs) break;
        reached++;
        const mutated = MutationEngine.applyCandidate(source, candidate);
        if (mutated === source) continue;
        result.mutationsTried++;
        const at = `${rel}:${candidate.lineNumber}`;
        const operator = (candidate.mutation && candidate.mutation.name) || '?';

        let mut;
        try {
          writeSidecar(repoRoot, rel, source);
          fs.writeFileSync(abs, mutated, 'utf8');
          result.gateRuns++;
          mut = await runGate(repoRoot, suite, timeoutMs, { ...gateOpts, file: rel });
        } catch (err) {
          mut = { report: null, why: `write failed: ${err.message}` };
        } finally {
          // ALWAYS restore the file — and if the restore itself fails the
          // checkout is left mutated, which is the one outcome this trainer
          // must never hide (self-scan 2026-09-13). The sidecar stays then.
          try {
            fs.writeFileSync(abs, source, 'utf8');
            clearSidecar(repoRoot);
          } catch (restoreErr) {
            result.errors.push(`${at}: could not restore the original after mutation — ${restoreErr.message}; the original is in ${sidecarPath(repoRoot)}`);
          }
        }
        if (result.terminated) {
          result.mutationsTried--; // ended mid-scan: no verdict, not a try
          reached--;
          break;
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
        const { verdict, newErrors, newSignals } = classifyMutant(base.report, mut.report, candidate.lineNumber);
        if (verdict === 'caught') {
          result.mutationsCaught++;
          result.caught.push({ ...entry, newErrors });
        } else if (verdict === 'caught-by-lint') {
          result.caughtByLint++;
          result.lintCaught.push({ ...entry, newErrors });
        } else if (verdict === 'invalid') {
          result.invalidMutants++;
        } else {
          result.coverageHoles.push({
            ...entry,
            newErrors,
            newSignals,
            note: 'Mutation slipped through — the gate emitted no new behaviour error on the mutated line vs its baseline',
          });
        }
      }
      mutantsNotReached += candidates.length - reached;
    }
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }

  if (result.terminated) {
    result.notChecked.push({
      input: 'terminated',
      reason: `the run received ${result.terminated} and stopped; the file being mutated was restored, and ${mutantsNotReached} mutant(s) plus ${filesNotReached.length} file(s) were not tried`,
    });
  } else if (filesNotReached.length > 0 || mutantsNotReached > 0) {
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

function mdCell(s) {
  return String(s || '').replace(/\|/g, '\\|');
}

function renderMarkdown(report) {
  const lines = [];
  const nc = reportNotChecked(report);
  lines.push('# Adversarial Mutator — Nightly Self-Test');
  lines.push('');
  lines.push(`_Generated ${report.generatedAt}_`);
  lines.push('');
  const lint = report.caughtByLint ? ` Caught by lint only (form, not behaviour): ${report.caughtByLint}.` : '';
  const invalid = report.invalidMutants ? ` Invalid (do not parse, not counted): ${report.invalidMutants}.` : '';
  const errored = report.mutationsErrored ? ` No verdict: ${report.mutationsErrored}.` : '';
  lines.push(`Suite: \`${report.suite}\`. Files sampled: ${report.files}. Mutations tried: ${report.mutationsTried}. Caught: **${report.mutationsCaught}**. Holes: **${report.coverageHoles.length}**.${lint}${invalid}${errored}`);
  lines.push('');
  if ((report.recoveredFromSidecar || []).length > 0) {
    lines.push(`Restored at start from a killed run's sidecar: ${report.recoveredFromSidecar.map((f) => `\`${f}\``).join(', ')}.`);
    lines.push('');
  }
  lines.push(...notCheckedLines(nc));
  if (report.coverageHoles.length === 0) {
    if (nc.length === 0) lines.push('_No coverage holes detected. (Sample only — not exhaustive.)_');
  } else {
    lines.push('## Coverage holes');
    lines.push('');
    lines.push('| File | Line | Operator | Before → After |');
    lines.push('| --- | --- | --- | --- |');
    for (const h of report.coverageHoles.slice(0, 50)) {
      lines.push(`| \`${h.file}\` | ${h.line} | ${h.operator} | \`${mdCell((h.before || '').slice(0, 40))}\` → \`${mdCell((h.after || '').slice(0, 40))}\` |`);
    }
  }
  for (const [title, rows] of [['Caught', report.caught || []], ['Caught by lint only (form, not behaviour)', report.lintCaught || []]]) {
    if (rows.length === 0) continue;
    lines.push('');
    lines.push(`## ${title}`);
    lines.push('');
    lines.push('| File | Line | Operator | New error(s) |');
    lines.push('| --- | --- | --- | --- |');
    for (const c of rows.slice(0, 50)) {
      lines.push(`| \`${c.file}\` | ${c.line} | ${c.operator} | ${mdCell((c.newErrors || []).join(', '))} |`);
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

/**
 * Run, print the markdown, write the JSON copies. A terminated run writes
 * its NOT CHECKED report and exits 143 (130 for SIGINT).
 */
async function runCli(opts = {}) {
  const report = await run(opts);
  // eslint-disable-next-line no-console
  console.log(renderMarkdown(report)); // code-quality-ok — CLI trainer prints markdown report to stdout
  const json = JSON.stringify(report, null, 2);
  if (opts.reportPath) {
    try { fs.writeFileSync(opts.reportPath, json); } catch { /* error-ok — stdout carries the report */ }
  } else {
    const outDir = path.join(os.homedir(), '.gatetest', 'trainers');
    try {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'adversarial-mutator-latest.json'), json);
    } catch { /* error-ok — the latest-report file is a convenience copy; the report is already returned */ }
    // Also write a machine-readable holes file under tests/auto-generated/
    // so the nightly workflow can include it in the trainer PR.
    try {
      const holesDir = path.join(opts.repoRoot || process.cwd(), 'tests', 'auto-generated');
      fs.mkdirSync(holesDir, { recursive: true });
      fs.writeFileSync(path.join(holesDir, 'coverage-holes.json'), JSON.stringify({
        generatedAt: report.generatedAt,
        coverageHoles: report.coverageHoles,
      }, null, 2));
    } catch { /* error-ok — the holes file is a convenience copy for the nightly PR; the report is already returned */ }
  }
  if (report.terminated) process.exit(report.terminated === 'SIGINT' ? 130 : 143);
  return report;
}

/** `--restore-only [--repo <dir>]`: put back a killed run's file, nothing else. */
function restoreOnlyCli(argv) {
  const i = argv.indexOf('--repo');
  const repoRoot = i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : process.cwd();
  const r = restoreFromSidecar(repoRoot);
  for (const f of r.restored) process.stdout.write(`restored ${f} from ${sidecarPath(repoRoot)}\n`);
  for (const e of r.errors) process.stderr.write(`${e}\n`);
  if (!r.restored.length && !r.errors.length) process.stdout.write('no mutator sidecar: nothing to restore\n');
  return r.errors.length ? 1 : 0;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--restore-only')) {
    process.exit(restoreOnlyCli(argv));
  }
  runCli({}).catch((err) => {
    warnOnce(`fatal: ${err && err.message}`);
    process.exit(0);
  });
}

module.exports = {
  run,
  runCli,
  renderMarkdown,
  restoreFromSidecar,
  sidecarPath,
  _listSourceFiles: listSourceFiles,
  _errorCountByRule: errorCountByRule,
  _mutationWasCaught: mutationWasCaught,
  _classifyMutant: classifyMutant,
  _gateArgs: gateArgs,
  _parseJsonSafe: parseJsonSafe,
  reportNotChecked,
  LINT_STYLE_MODULES,
};
