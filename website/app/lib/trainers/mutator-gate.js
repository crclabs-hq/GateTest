/**
 * The adversarial-mutator's gate runner, restore sidecar and verdicts —
 * split out of adversarial-mutator.js so each file stays reviewable.
 * See that file's header for why each piece exists.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_TIMEOUT_PER_RUN_MS = 180_000;
// This package's own CLI: the gate under test, whichever repo is scanned.
const DEFAULT_GATE_BIN = path.join(__dirname, '..', '..', '..', '..', 'bin', 'gatetest.js');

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
  const baseEnv = opts.env || process.env;
  const childEnv = {
    ...baseEnv,
    ...(baseEnv.GATETEST_NO_TELEMETRY === undefined ? { GATETEST_NO_TELEMETRY: '1' } : {}),
    ...(baseEnv.GATETEST_ENFORCE_STANDING === undefined ? { GATETEST_ENFORCE_STANDING: '0' } : {}),
  };
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, gateArgs(opts.gateBin || DEFAULT_GATE_BIN, repoRoot, suite, opts.file), {
        cwd: repoRoot,
        env: childEnv,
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
// Parse check — a mutant that does not parse is the engine's fault, not a
// gate result. Checked BEFORE the gate runs so such a mutant is classified
// `invalid` with a reason; a gate crash on a mutant that DOES parse stays an
// error (NOT CHECKED). Only JavaScript is checkable here (`node --check`);
// anything else answers 'unchecked' and goes to the gate as before.
// ---------------------------------------------------------------------------

const JS_EXT = new Set(['.js', '.cjs', '.mjs']);

function parsesAs(source, ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutator-parse-'));
  const file = path.join(dir, `candidate${ext}`);
  try {
    fs.writeFileSync(file, source, 'utf8');
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'ignore', 'pipe'] });
    return r.status === 0 ? { ok: true } : { ok: false, why: String(r.stderr || '').split('\n').find((l) => /Error/.test(l)) || 'does not parse' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** @returns {{ state: 'ok'|'invalid'|'unchecked', why?: string }} */
function parseCheck(source, rel) {
  const ext = path.extname(rel).toLowerCase();
  if (!JS_EXT.has(ext)) return { state: 'unchecked', why: `${ext || 'this file type'} is not parse-checked` };
  const exts = ext === '.js' ? ['.js', '.mjs'] : [ext];
  let last = null;
  for (const e of exts) {
    last = parsesAs(source, e);
    if (last.ok) return { state: 'ok' };
  }
  return { state: 'invalid', why: last.why };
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

const SKIPPED = 'file changed since the mutator was killed — restore skipped';

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Record the original before the mutant is written, with the sha256 of
 * both: a restore later writes the original back ONLY over the exact mutant
 * (review of PR 7018, c3cecb67: without the hashes a restore overwrote a
 * person's edit and newer content with a stale original).
 */
function writeSidecar(repoRoot, rel, original, mutant) {
  const p = sidecarPath(repoRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    file: rel,
    original,
    originalSha256: sha256(original),
    mutantSha256: sha256(mutant),
    pid: process.pid,
    writtenAt: new Date().toISOString(),
  }));
  fs.renameSync(tmp, p);
}

function clearSidecar(repoRoot) {
  try { fs.rmSync(sidecarPath(repoRoot), { force: true }); } catch { /* error-ok — a leftover sidecar is handled next start */ }
}

/**
 * Settle a sidecar a killed run left behind:
 *   - the file holds the exact mutant      → write the original back, remove the sidecar (restored)
 *   - the file already holds the original  → remove the sidecar (cleared)
 *   - anything else (an edit, newer content, the file gone, a sidecar
 *     without hashes or naming a path outside the repo) → touch nothing,
 *     keep the sidecar, and say so (skipped / errors)
 * @returns {{ restored: string[], cleared: string[], skipped: string[], errors: string[] }}
 */
function restoreFromSidecar(repoRoot) {
  const out = { restored: [], cleared: [], skipped: [], errors: [] };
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
  if (typeof side.originalSha256 !== 'string' || typeof side.mutantSha256 !== 'string') {
    out.skipped.push(rel);
    out.errors.push(`${rel}: ${SKIPPED} (sidecar ${p} has no hashes, so what the file holds cannot be checked); sidecar kept`);
    return out;
  }
  let current;
  try {
    current = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    out.skipped.push(rel);
    out.errors.push(`${rel}: ${SKIPPED} (it cannot be read: ${err.message}); sidecar ${p} kept`);
    return out;
  }
  const now = sha256(current);
  if (now === side.originalSha256) {
    clearSidecar(repoRoot);
    out.cleared.push(rel);
    return out;
  }
  if (now !== side.mutantSha256) {
    out.skipped.push(rel);
    out.errors.push(`${rel}: ${SKIPPED} (it is neither the mutant nor the original); sidecar ${p} kept for a human`);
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

/**
 * Why the gate's lint step produced no verdict in `report`, or null when it ran. ESLint that could not start or ran out of
 * time (a loaded runner, a missing thread) is reported by the gate as one WARNING, never an error, so a mutant run in that state
 * looks exactly like a lint miss: counting it as a coverage hole reports a measurement that was never taken.
 */
function lintDidNotRun(report) {
  const hit = issueList(report).find((c) => c && c.module === 'lint' && c.ruleId === 'lint:eslint' && /^ESLint (could not run|timed out)/.test(String(c.message || '')));
  return hit ? String(hit.message).split('\n')[0].slice(0, 200) : null;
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

module.exports = {
  DEFAULT_TIMEOUT_PER_RUN_MS,
  gateArgs,
  runGate,
  parseJsonSafe,
  sidecarPath,
  writeSidecar,
  clearSidecar,
  restoreFromSidecar,
  SIDECAR_SKIPPED: SKIPPED,
  LINT_STYLE_MODULES,
  errorCountByRule,
  lintDidNotRun,
  classifyMutant,
  mutationWasCaught,
  parseCheck,
};
