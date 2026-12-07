#!/usr/bin/env node
'use strict';
/**
 * The test runner that cannot report success while doing nothing.
 *
 * `node --test --test-force-exit` was adopted (180bf7c) because one test file
 * left a handle open and the bare runner then hung for hours. Measured
 * 2026-09-05: the flag exits the runner as soon as the tests it has HEARD OF
 * are done — a child still streaming its later suites is cut off, its tests
 * are never counted, and the exit code is 0. Four files, three runs of the
 * same tree: 50, 77, 61 tests. One file alone: 63, 40, 33, 63 names. Every
 * `# fail 0` produced that way was evidence about the tests that happened to
 * finish first, not about the suite (Doctrine §1).
 *
 * This runner spawns one plain `node --test` per file (no force-exit), reads
 * its TAP stream, and ends the child only after the final summary line has
 * been read — so a leaked handle is killed on OUR terms, after every result
 * is in. A file whose stream ends without that summary (crash, `process.exit`
 * mid-run, the per-file wall clock) is a FAILURE, never a silent zero.
 *
 * A leaked handle looks different by Node version. Node ≤22 applies
 * --test-timeout to the file itself: the file is cancelled, the summary is
 * printed, the child is ended after it. Node 24 applies the timeout only to
 * the tests inside the file (measured 2026-09-14: a leaked `setInterval`
 * kept `node --test` alive with no summary, ever), so the file runs into
 * the file timeout. Silence is not a usable signal for it — a module's
 * synchronous execSync can hold a file quiet for minutes — so the runner
 * waits the file timeout out, then ends the TEST process (the grandchild
 * `node --test` spawned, where the leak lives) rather than the parent: the
 * parent then reports the file as failed and prints its summary with every
 * result it had, and the runner reads that summary before ending it. Only
 * a parent that still prints nothing is killed outright, as "did not finish".
 *
 * Every file also runs with its OWN temp dir (TMPDIR / TMP / TEMP point at a
 * fresh directory under one runner-owned root). When the file is done, that
 * directory must be empty: anything left in it is a temp dir or file the
 * test (or a CLI it spawned) never removed, and the file FAILS with the
 * names listed. The runner then deletes the directory either way, so a
 * leaking test cannot pile entries up in the real /tmp. Measured 2026-10-25:
 * one full run left 307 entries in a fresh TMPDIR, and ~55,000 had piled up
 * in /tmp across runs and once filled the disk. TMP_ALLOW lists the names a
 * file may legitimately leave, each with its reason. `--shared-tmp` turns
 * the isolation and the check off (the files then share the caller's TMPDIR).
 *
 * A skip is never silent either. Every result line carrying a TAP `# SKIP`
 * directive is listed under the totals with its file, its test path and its
 * reason — Node's own `# skipped` count leaves out skipped SUITES (a
 * `describe(…, { skip })` hides every test in it and counts 0), and the
 * count alone never said WHICH tests did not run. Measured 2026-10-25: the
 * Gluecron merge gate (run 453) reported `# skipped 5` and the same tree
 * with a browser `# skipped 2`; the three real-browser tests had skipped on
 * every gate run, and no log said so.
 *
 * Timings are opt-in. `--timings <path>` writes one JSON record per file,
 * `{ file, ms, status }` (wall clock from spawn to the end of its stream;
 * status `pass`, `fail` or `unfinished`), and `--slowest <n>` prints the n
 * slowest files under the totals. Neither changes a verdict or the exit code;
 * they are how the gate's cost is measured (docs/ops/CI-NUMBERS.md) and how
 * shards will be cut. A timings file that could not be written is reported on
 * stderr as NOT CHECKED, never as a file that was written.
 *
 * Progress heartbeat. The suite prints nothing while files run, and the
 * merge gate's runner kills a step that is silent for 10 minutes (PR 8591:
 * "Hung: no output for 10 min", exit 143, no verdict). While files run, a line
 * goes to STDERR every `--heartbeat` ms (default 30000, 0 turns it off):
 *   # runner: heartbeat 412/1093 files done, 4 running, slowest running: tests/x.test.js 41 s
 * stderr, so stdout (the TAP, the `# files …` totals, the SUITE line, and
 * anything teeing or parsing them) is byte-for-byte what it was.
 *
 * Usage: node scripts/run-tests.js [--timeout ms] [--file-timeout ms]
 *          [--concurrency n] [--out path] [--shared-tmp] [--timings path]
 *          [--slowest n] [--heartbeat ms] <files or globs…>
 * Globs are expanded here: cmd.exe hands `tests/*.test.js` to node as a
 * literal, and Node's own `--test` then ran all 486 files as ONE file of
 * this runner (`# files 1`) — every per-file verdict gone on Windows.
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SUMMARY_RE = /^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/;
const END_RE = /^# duration_ms /;
const RESULT_RE = /^\s*(not )?ok \d+ - (.*)$/;
const ERROR_RE = /^\s+error: (.*)$/;
const DIRECTIVE_RE = /(?<!\\) # (?:SKIP|TODO)\b/i;
const GLOB_RE = /[*?]/;
const WIN = process.platform === 'win32';
const SUMMARY_GRACE_MS = 5000;
const HEARTBEAT_MS = 30000;

/**
 * Names a test file may leave in its temp dir without failing. Each entry is
 * something that is meant to outlive the process that made it — never a
 * scratch dir a test forgot. The runner still deletes them with the file's
 * temp dir.
 */
const TMP_ALLOW = new Map([
  ['node-compile-cache', "Node's module.enableCompileCache() default location (TypeScript's tsc turns it on): a shared cache keyed by content, reused across processes by design"],
]);

/**
 * A literal path is kept as it is. A pattern with `*` / `?` in its last
 * segment is matched over that directory here — no dependency, no
 * ExperimentalWarning — and anything richer (`**`, a wildcard directory)
 * goes to fs.globSync where Node has it (22+). A pattern matching nothing is
 * an error: a glob that silently expands to no files is a green empty run.
 */
function expandGlob(arg) {
  if (!GLOB_RE.test(arg) || fs.existsSync(arg)) return [arg];
  const dir = path.dirname(arg);
  const base = path.basename(arg);
  let matches;
  if (!GLOB_RE.test(dir) && !base.includes('**')) {
    const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*').replace(/\?/g, '[^/\\\\]')}$`);
    matches = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => path.join(dir, f)) : [];
  } else if (typeof fs.globSync === 'function') {
    matches = fs.globSync(arg);
  } else {
    throw new Error(`cannot expand ${arg}: wildcards outside the last path segment need fs.globSync (Node 22+), this is ${process.version}`);
  }
  if (!matches.length) throw new Error(`${arg} matched no files`);
  return matches.map((m) => m.split(path.sep).join('/')).sort();
}

function parseArgs(argv) {
  const opts = { timeout: 60000, fileTimeout: 15 * 60 * 1000, concurrency: Math.max(1, Math.min(4, os.cpus().length)), out: null, sharedTmp: false, timings: null, timingsIn: null, slowest: 0, heartbeat: HEARTBEAT_MS, deadlineMs: null, shard: null, exclude: [], files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--timings') { opts.timings = argv[++i]; if (!opts.timings || opts.timings.startsWith('--')) throw new Error('--timings needs a path to write'); }
    else if (a === '--timings-in') { opts.timingsIn = argv[++i]; if (!opts.timingsIn || opts.timingsIn.startsWith('--')) throw new Error('--timings-in needs a path to read'); }
    else if (a === '--slowest') { opts.slowest = Number(argv[++i]); if (!Number.isInteger(opts.slowest) || opts.slowest < 1) throw new Error('--slowest needs a whole number of files, 1 or more'); }
    else if (a === '--heartbeat') { opts.heartbeat = Number(argv[++i]); if (!Number.isInteger(opts.heartbeat) || opts.heartbeat < 0) throw new Error('--heartbeat needs a whole number of milliseconds, 0 or more (0 = off)'); }
    else if (a === '--deadline-ms') { opts.deadlineMs = Number(argv[++i]); if (!Number.isInteger(opts.deadlineMs) || opts.deadlineMs < 1) throw new Error('--deadline-ms needs a positive whole number of milliseconds'); }
    else if (a === '--timeout') opts.timeout = Number(argv[++i]);
    else if (a === '--file-timeout') opts.fileTimeout = Number(argv[++i]);
    else if (a === '--concurrency') opts.concurrency = Number(argv[++i]);
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--shared-tmp') opts.sharedTmp = true;
    else if (a === '--shard') opts.shard = require('./lib/test-shards').parseShardSpec(argv[++i]);
    else if (a === '--exclude') { const ex = argv[++i]; if (!ex || ex.startsWith('--')) throw new Error('--exclude needs a file path'); opts.exclude.push(ex); }
    else opts.files.push(...expandGlob(a));
  }
  if (!opts.files.length) opts.files = fs.readdirSync('tests').filter((f) => f.endsWith('.test.js')).map((f) => path.join('tests', f)).sort();
  if (opts.exclude.length) opts.files = require('./lib/test-shards').excludeFiles(opts.files, opts.exclude);
  if (opts.shard) opts.files = require('./lib/test-shards').selectShard(opts.files, opts.shard, { timingsByFile: opts.timingsIn ? require('./lib/sweep-deadline').loadTimingsMap(opts.timingsIn) : undefined });
  return opts;
}

/**
 * The TAP reporter escapes `\` and `#` in a test name, so the file's own
 * entry reads `C:\\dev\\x.test.js` on Windows; compared raw it never matched
 * and an empty file counted its own entry as a named test (2026-09-14).
 */
const tapUnescape = (name) => name.replace(/\\([\\#])/g, '$1');
const pathKey = (p) => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));

/** One TAP line from the child: totals, named results, and the end marker. */
function absorbLine(res, line, child) {
  res.lines.push(line);
  const m = SUMMARY_RE.exec(line);
  if (m) res[m[1]] = Number(m[2]);
  // Node reports the FILE as a test of its own when it has no tests (or
  // when its event loop never drained) — a file with nothing in it says
  // `# tests 1 / # pass 1`. Count results that are not the file itself.
  const r = RESULT_RE.exec(line);
  if (r && pathKey(tapUnescape(r[2].trim())) !== res.selfKey) {
    res.named += 1;
    // A `not ok` that is not a TODO/SKIP is a failure whatever the summary counts say: a describe that
    // THROWS prints `not ok N - <suite>` (type: 'suite') yet Node's `# fail` stays 0 and its exit code 0
    // (measured 2026-11-14: one throwing describe beside a passing one was reported SUITE: PASSED).
    res.pendingNotOk = r[1] && !DIRECTIVE_RE.test(line) ? { name: tapUnescape(r[2].trim()), error: null } : null;
    if (res.pendingNotOk) res.notOk.push(res.pendingNotOk);
  } else if (r) res.pendingNotOk = null;
  const e = ERROR_RE.exec(line);
  if (e && res.pendingNotOk && res.pendingNotOk.error === null) res.pendingNotOk.error = e[1];
  if (END_RE.test(line)) {
    // Every result is in. A leaked timer / socket / child in the test
    // process is the runner's problem no longer — end it now.
    res.finished = true;
    child.kill('SIGTERM');
    setTimeout(() => killTree(child), 2000).unref();
  }
}

/**
 * Kill the child AND what it spawned. `node --test` runs the file in a
 * grandchild; ending only the parent orphans it, leak and all (neither
 * platform forwards the signal). Windows walks the tree with taskkill;
 * POSIX children are spawned as their own process group so one signal
 * reaches every member.
 */
function killTree(child) {
  if (child.exitCode !== null || child.signalCode) return;
  if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

/**
 * End the TEST process under a `node --test` parent and leave the parent to
 * report it. POSIX: SIGTERM to the parent — Node's runner handles it by
 * killing its child and printing the summary (measured: the file is
 * reported `not ok … exitCode 143`, its earlier results kept). Windows has
 * no signal to hand a parent, so the parent's direct children are found
 * and force-killed; the parent then sees its child die and reports the same.
 */
function endTestProcess(child) {
  if (child.exitCode !== null || child.signalCode) return;
  if (!WIN) { child.kill('SIGTERM'); return; }
  const q = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${child.pid}').ProcessId`], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
  for (const pid of String(q.stdout || '').split(/\s+/).filter((p) => /^\d+$/.test(p))) {
    spawnSync('taskkill', ['/pid', pid, '/t', '/f'], { stdio: 'ignore' });
  }
}

/** Spawn one plain `node --test` for a file, TAP on stdout. */
function spawnTestFile(file, opts, tmpDir, telemetryDir, compileCacheDir) {
  // NODE_TEST_CONTEXT is what a `node --test` parent stamps on its children;
  // inherited here it makes the child refuse to run ("called recursively").
  // Dropping it lets this runner be invoked from inside a test.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  if (tmpDir) { env.TMPDIR = tmpDir; env.TMP = tmpDir; env.TEMP = tmpDir; }
  // The flywheel telemetry a test writes (fix attempts, session fixes, fix
  // events, the MCP tool log) goes to a directory of this file's own, never
  // to ~/.gatetest: the nightly trainer reads that store, and on 2026-10-25
  // its top rule keys were this suite's fixtures (src/core/telemetry-home.js).
  // A sibling of tmpDir, not inside it, so a telemetry write is not a leak.
  if (telemetryDir) env.GATETEST_TELEMETRY_DIR = telemetryDir;
  // Share one runner-owned V8 compile cache beside per-file tmpDir under tmpRoot
  // (cleaned on exit; skipped when NODE_DISABLE_COMPILE_CACHE=1 or caller set it).
  if (compileCacheDir && !env.NODE_COMPILE_CACHE) env.NODE_COMPILE_CACHE = compileCacheDir;
  return spawn(process.execPath, ['--test', `--test-timeout=${opts.timeout}`, '--test-reporter=tap', file], {
    stdio: ['ignore', 'pipe', 'pipe'], env, detached: !WIN,
  });
}

// Children in flight — an interrupted runner takes them down with it, since
// a detached process group would otherwise outlive it.
const live = new Set();
// file -> start time of every file running now, for the heartbeat.
const running = new Map();
// The runner-owned root every file's temp dir lives under (null with
// --shared-tmp). Removed when the runner ends, however it ends.
let tmpRoot = null;
// Shared V8 compile cache dir under tmpRoot (cleaned up with tmpRoot on exit).
let compileCacheDir = null;
// mkdtemp makes 0700 dirs. A test that runs a helper as another account
// (tests/heavy/support-store-pg.test.js runs initdb as `postgres` when the
// suite runs as root) must be able to pass through them to its own subdir:
// 0711 grants traverse, not listing.
const TMP_DIR_MODE = 0o711;
function makeTmp(parent, prefix) {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  try { fs.chmodSync(dir, TMP_DIR_MODE); } catch { /* error-ok — no POSIX modes (Windows); nothing to widen */ }
  return dir;
}
function removeTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* error-ok — a handle still open on Windows; the root sweep at exit retries */ }
}
let activeRun = null;
process.on('exit', () => { if (tmpRoot) removeTmp(tmpRoot); });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    const inFlight = [...running.keys()];
    for (const c of live) killTree(c);
    if (activeRun) { try { require('./lib/sweep-deadline').emitPartialSweepReport(activeRun, inFlight, verdict, null); } catch { /* error-ok — standalone copy of run-tests.js without scripts/lib */ } }
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}

/** What a file left in its temp dir, minus TMP_ALLOW. */
function tmpLeftovers(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => !TMP_ALLOW.has(n)).sort();
}

/** Run one file; resolve with its parsed result. Never rejects. */
function runFile(file, opts) {
  return new Promise((resolve) => {
    const res = { file, tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, named: 0, notOk: [], pendingNotOk: null, finished: false, exitCode: null, lines: [], selfKey: pathKey(file), tmpLeft: [] };
    const tmpDir = tmpRoot ? makeTmp(tmpRoot, 'f') : null;
    const telemetryDir = tmpRoot ? makeTmp(tmpRoot, 't') : null;
    const startedAt = Date.now();
    const child = spawnTestFile(file, opts, tmpDir, telemetryDir, compileCacheDir);
    live.add(child);
    running.set(file, startedAt);
    let buf = '';
    let done = false;
    let grace = null;
    const finish = (why) => {
      if (done) return;
      done = true;
      live.delete(child);
      running.delete(file);
      clearTimeout(timer);
      clearTimeout(grace);
      res.why = why;
      res.ms = Date.now() - startedAt;
      if (tmpDir) { res.tmpLeft = tmpLeftovers(tmpDir); removeTmp(tmpDir); }
      if (telemetryDir) removeTmp(telemetryDir);
      resolve(res);
    };
    const timer = setTimeout(() => {
      res.timedOut = true;
      res.lines.push(`# runner: still running at the file timeout (${opts.fileTimeout}ms) — ending the test process so the summary can be read`);
      endTestProcess(child);
      grace = setTimeout(() => killTree(child), SUMMARY_GRACE_MS);
    }, opts.fileTimeout);
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { absorbLine(res, buf.slice(0, nl), child); buf = buf.slice(nl + 1); }
    });
    child.stderr.on('data', (d) => { for (const l of String(d).split('\n')) if (l) res.lines.push(`stderr: ${l}`); });
    child.on('error', (err) => { res.lines.push(`spawn error: ${err.message}`); finish('spawn-error'); });
    child.on('close', (code, signal) => {
      if (buf) absorbLine(res, buf, child);
      res.exitCode = code;
      res.signal = signal;
      finish(res.finished ? (res.timedOut ? 'file-timeout-summary' : 'summary') : (res.timedOut ? 'file-timeout' : 'ended-before-summary'));
    });
  });
}

// `ok 3 - name # SKIP reason` (any indent). The TAP reporter escapes `#` in
// a name as `\#`, so the directive is the first UNESCAPED ` # SKIP`.
const SKIP_RE = /^(\s*)(?:not )?ok \d+ - (.*?)(?<!\\) # SKIP(?:\s+(.*))?$/i;
const SUBTEST_RE = /^(\s*)# Subtest: (.*)$/;
const SUITE_TYPE_RE = /^\s*type: 'suite'$/;

/**
 * Every skipped result in one file's TAP lines, as
 * { name: 'outer › inner › test', reason, suite } — suite is true when the
 * skipped entry is a describe block (its tests never ran and Node does not
 * count them). Lines the runner added (`stderr: …`, `# runner: …`) are
 * ignored. Pure, so it is tested on canned TAP.
 */
function skipsFromTap(lines) {
  const stack = [];
  const skips = [];
  let last = null;
  for (const line of lines) {
    if (line.startsWith('stderr: ')) continue;
    const sub = SUBTEST_RE.exec(line);
    if (sub) {
      const depth = Math.floor(sub[1].length / 4);
      stack.length = depth;
      stack[depth] = tapUnescape(sub[2]);
      last = null;
      continue;
    }
    const m = SKIP_RE.exec(line);
    if (m) {
      const depth = Math.floor(m[1].length / 4);
      last = { name: [...stack.slice(0, depth), tapUnescape(m[2])].join(' › '), reason: (m[3] || '').trim() || '(no reason given)', suite: false };
      skips.push(last);
      continue;
    }
    if (RESULT_RE.test(line)) { last = null; continue; }
    if (last && SUITE_TYPE_RE.test(line)) last.suite = true;
  }
  return skips;
}

/** The summary block listing every skip; '' when nothing was skipped. */
function renderSkips(results) {
  const rows = [];
  for (const r of results) for (const s of skipsFromTap(r.lines)) rows.push(`#   ${r.file} › ${s.name}${s.suite ? ' [suite: none of its tests ran]' : ''} — ${s.reason}`);
  if (!rows.length) return '# skipped tests listed 0\n';
  return `# skipped tests listed ${rows.length} (every result with a SKIP directive, suites included, each with its reason):\n${rows.join('\n')}\n`;
}

const LEAK = 'a leaked timer, socket or child kept its event loop alive';

function verdict(r) {
  const reason = testVerdict(r);
  if (!r.tmpLeft.length) return reason;
  const shown = r.tmpLeft.slice(0, 8).join(', ') + (r.tmpLeft.length > 8 ? `, … ${r.tmpLeft.length - 8} more` : '');
  const leak = `left ${r.tmpLeft.length} entr${r.tmpLeft.length === 1 ? 'y' : 'ies'} in its temp dir (${shown}) — remove them in after()/t.after() or a finally, e.g. with makeTempDir() from tests/helpers/tmp-dir.js`;
  return reason ? `${reason}; also ${leak}` : leak;
}

function testVerdict(r) {
  if (!r.finished) return r.timedOut ? `did not finish within the file timeout` : `ended before its summary (exit ${r.exitCode}${r.signal ? `, ${r.signal}` : ''}) — its tests are NOT counted`;
  if (r.timedOut) return `${r.fail} failing, ${r.cancelled} cancelled — still running at the file timeout, so its test process was ended and the results it had are counted (${LEAK}, or a test never ended — run it alone to tell which)`;
  if (r.fail > 0 || r.cancelled > 0) return `${r.fail} failing, ${r.cancelled} cancelled${r.cancelled ? ` (Node cancels a file when --test-timeout elapses for the file itself: ${LEAK}, or its tests took longer than the timeout — run it alone to tell which)` : ''}`;
  if (r.notOk && r.notOk.length) {
    const shown = r.notOk.slice(0, 5).map((n) => `${n.name}${n.error ? ` (${n.error})` : ''}`).join('; ');
    return `${r.notOk.length} suite${r.notOk.length === 1 ? '' : 's'} failed to load, or reported \`not ok\`, while the summary counted 0 failing: ${shown}`;
  }
  if (r.tests === 0 || r.named === 0) return 'reported zero tests';
  return null;
}

/**
 * One `{ file, ms, status }` record per file, in run order. `status` is `pass`
 * when the file earned no verdict, `unfinished` when its summary was never
 * read, `fail` otherwise (a failing test, zero tests, or a leaked temp entry).
 * Pure, so it is tested on canned results.
 */
function timingsRecords(results) {
  return results.map((r) => ({
    file: r.file,
    ms: r.ms,
    status: !verdict(r) ? 'pass' : (r.finished ? 'fail' : 'unfinished'),
  }));
}

/** The n slowest records as text lines under a count; '' when n is 0. */
function renderSlowest(records, n) {
  if (!n) return '';
  const top = [...records].sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file)).slice(0, n);
  const rows = top.map((t) => `#   ${String(t.ms).padStart(7)} ms  ${t.status === 'pass' ? '' : `[${t.status}] `}${t.file}`);
  return `# slowest ${top.length} of ${records.length} file(s), wall clock per file:\n${rows.join('\n')}\n`;
}

function printFailure(r, reason) {
  process.stdout.write(`\n✗ ${r.file}: ${reason}\n`);
  const out = r.lines;
  for (let i = 0; i < out.length; i += 1) {
    if (/^\s*not ok /.test(out[i])) {
      for (let j = i; j < Math.min(out.length, i + 14); j += 1) process.stdout.write(`    ${out[j]}\n`);
    }
  }
  if (!r.finished) for (const l of out.slice(-12)) process.stdout.write(`    ${l}\n`);
}

/** The heartbeat line: how far along, and which running file has been going longest. Pure. */
function heartbeatLine(done, total, runningMap, now) {
  let slowest = null;
  for (const [f, t] of runningMap) if (!slowest || t < slowest[1]) slowest = [f, t];
  const tail = slowest ? `, slowest running: ${slowest[0]} ${Math.round((now - slowest[1]) / 1000)} s` : '';
  return `# runner: heartbeat ${done}/${total} files done, ${runningMap.size} running${tail}`;
}

async function pool(items, n, fn, shouldStop = () => false) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length && !shouldStop()) { const i = next++; results[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  if (!opts.sharedTmp) {
    tmpRoot = makeTmp(os.tmpdir(), 'gt-rt-');
    if (process.env.NODE_DISABLE_COMPILE_CACHE !== '1' && !process.env.NODE_COMPILE_CACHE) compileCacheDir = makeTmp(tmpRoot, 'cc');
  }
  let doneCount = 0;
  const runState = { files: opts.files, completed: [], aborted: false, reported: false, inFlightAtAbort: [], deadlineMs: opts.deadlineMs };
  activeRun = runState;
  const beat = opts.heartbeat > 0 ? setInterval(() => { process.stderr.write(`${heartbeatLine(doneCount, opts.files.length, running, Date.now())}\n`); }, opts.heartbeat) : null;
  const deadlineTimer = opts.deadlineMs ? setTimeout(() => { if (runState.aborted) return; runState.aborted = true; runState.inFlightAtAbort = [...running.keys()]; for (const c of live) killTree(c); }, opts.deadlineMs) : null;
  let results;
  try {
    results = await pool(opts.files, opts.concurrency, async (f) => { const r = await runFile(f, opts); if (!runState.aborted) { runState.completed.push(r); doneCount += 1; } return r; }, () => runState.aborted);
  } catch (err) {
    runState.aborted = true; for (const c of live) killTree(c); if (tmpRoot) { removeTmp(tmpRoot); tmpRoot = null; compileCacheDir = null; } throw err;
  } finally { clearInterval(beat); clearTimeout(deadlineTimer); }
  if (runState.aborted) { process.exitCode = require('./lib/sweep-deadline').emitPartialSweepReport(runState, runState.inFlightAtAbort, verdict, printFailure); return; }
  runState.reported = true;
  const totals = { files: results.length, tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, unfinished: 0, failedFiles: 0, tmpLeaking: 0 };
  let bad = 0;
  for (const r of results) {
    for (const k of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) totals[k] += r[k];
    if (!r.finished) totals.unfinished += 1;
    if (r.tmpLeft.length) totals.tmpLeaking += 1;
    const reason = verdict(r);
    if (reason) { bad += 1; totals.failedFiles += 1; printFailure(r, reason); }
  }
  if (opts.out) fs.writeFileSync(opts.out, results.map((r) => `# ${r.file}\n${r.lines.join('\n')}\n`).join('\n'));
  const records = timingsRecords(results);
  if (opts.timings) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(opts.timings)), { recursive: true });
      fs.writeFileSync(opts.timings, `${JSON.stringify(records, null, 1)}\n`);
    } catch (err) {
      process.stderr.write(`run-tests: NOT CHECKED — the timings file ${opts.timings} was not written (${err.message}); no file durations were recorded\n`);
    }
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  process.stdout.write(`\n# files ${totals.files}\n# tests ${totals.tests}\n# pass ${totals.pass}\n# fail ${totals.fail}\n# cancelled ${totals.cancelled}\n# skipped ${totals.skipped}\n# todo ${totals.todo}\n# files that did not finish ${totals.unfinished}\n${opts.sharedTmp ? '' : `# files that left temp entries ${totals.tmpLeaking}\n`}# duration_s ${secs}\n`);
  process.stdout.write(`\n${renderSkips(results)}`);
  if (opts.slowest) process.stdout.write(`\n${renderSlowest(records, opts.slowest)}`);
  if (bad) { process.stdout.write(`\nSUITE: FAILED — ${bad} of ${totals.files} file(s) failed or did not finish\n`); process.exitCode = 1; }
  else process.stdout.write(`\nSUITE: PASSED — every one of ${totals.files} file(s) reported its summary\n`);
}

if (require.main === module) {
  main().catch((err) => { for (const c of live) killTree(c); if (tmpRoot) { removeTmp(tmpRoot); tmpRoot = null; } process.stderr.write(`run-tests: ${err.message}\n`); process.exitCode = 2; });
}

module.exports = { heartbeatLine, skipsFromTap, renderSkips, timingsRecords, renderSlowest };
