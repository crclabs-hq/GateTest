'use strict';
/**
 * Running a suite under mutation, contained: a mutant is a broken program with
 * the scanner's full filesystem rights (Merjax run af944630 lost its checkout).
 * Dependencies are COPIED with no link back to the real tree, the environment
 * names the copy and sandbox-owned HOME / temp directories, and the suite runs
 * in its own process group so a signal or timeout takes its descendants too.
 * Not covered: a mutant that computes an absolute path outside the copy without
 * being told one, or a process that starts its own session. Those need an OS
 * sandbox.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { scrubbedSuiteEnv } = require('./suite-env');
const { removeTree } = require('./tree-copy');

const MAX_DEP_FILES = 400000;
const MAX_DEP_BYTES = 4 * 1024 * 1024 * 1024;
const MIN_FREE_BYTES = 512 * 1024 * 1024;
const COPY_BATCH = 64;
const MAX_OUTPUT_CHARS = 10 * 1024 * 1024;
const WIN = process.platform === 'win32';

/** Is `p` the directory `base` or inside it (by path segment)? */
function within(base, p) {
  const rel = path.relative(base, p);
  return rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
}

function realpathOr(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); } // error-ok — a missing path has no other spelling
}

/**
 * Copy the dependency directories `rels` of `root` into the sandbox `dir`.
 * Links are re-made inside the copy; one that leaves the tree is replaced by
 * the files it points at. Asynchronous: hundreds of MB must not block signals.
 * @returns {Promise<{files:number, bytes:number}|{error:string}>}
 */
async function copyDependencies(root, dir, rels, opts = {}) {
  const maxFiles = opts.maxFiles || MAX_DEP_FILES;
  const maxBytes = opts.maxBytes || MAX_DEP_BYTES;
  const stopped = opts.stopped || (() => false);
  const realRoot = realpathOr(root);
  const stat = { files: 0, bytes: 0 };
  const workspaces = new Map(); // real directory → its place in the copy

  const checkBounds = () => {
    if (stopped()) throw new Error('interrupted');
    if (stat.files > maxFiles || stat.bytes > maxBytes) {
      throw new Error(`installed dependencies exceed the sandbox bound (${stat.files} files / ${Math.round(stat.bytes / 1048576)} MB; limit ${maxFiles} files / ${Math.round(maxBytes / 1048576)} MB)`);
    }
    const disk = typeof fs.statfsSync === 'function' ? fs.statfsSync(dir) : null;
    if (disk && disk.bavail * disk.bsize < MIN_FREE_BYTES) throw new Error('less than 512 MB of disk is left for the dependency copy');
  };

  const copyFile = async (from, to) => {
    await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
    stat.files++;
    stat.bytes += (await fs.promises.stat(to)).size;
  };

  const copyLink = async (from, to, base, seen) => {
    const target = path.resolve(path.dirname(from), await fs.promises.readlink(from));
    let real;
    try { real = await fs.promises.realpath(from); } catch { return; } // error-ok — a dangling link resolves nowhere in the original either
    let inCopy = null;
    if (within(base.real, target)) inCopy = path.join(base.copy, path.relative(base.real, target));
    else if (within(realRoot, real)) {
      inCopy = path.join(dir, path.relative(realRoot, real));
      if (!real.split(path.sep).includes('node_modules')) workspaces.set(real, inCopy);
    }
    if (inCopy === null) { await copyEntry(real, to, base, seen); return; }
    const isDir = (await fs.promises.stat(from)).isDirectory();
    if (WIN && !isDir) { await copyFile(from, to); return; }
    // Relative, as package managers write them; a Windows junction must be absolute.
    await fs.promises.symlink(WIN ? inCopy : path.relative(path.dirname(to), inCopy), to, WIN ? 'junction' : undefined);
  };

  const copyDir = async (from, to, base, seen) => {
    const real = await fs.promises.realpath(from);
    if (seen.includes(real)) return; // a link cycle outside the tree
    await fs.promises.mkdir(to, { recursive: true });
    const entries = await fs.promises.readdir(from, { withFileTypes: true });
    checkBounds();
    for (let i = 0; i < entries.length; i += COPY_BATCH) {
      await Promise.all(entries.slice(i, i + COPY_BATCH).filter((e) => !e.isDirectory())
        .map((e) => copyEntry(path.join(from, e.name), path.join(to, e.name), base, seen)));
    }
    for (const e of entries.filter((x) => x.isDirectory())) {
      await copyDir(path.join(from, e.name), path.join(to, e.name), base, [...seen, real]);
    }
  };

  async function copyEntry(from, to, base, seen) {
    const st = await fs.promises.lstat(from);
    if (st.isSymbolicLink()) await copyLink(from, to, base, seen);
    else if (st.isDirectory()) await copyDir(from, to, base, seen);
    else if (st.isFile()) await copyFile(from, to);
  }

  try {
    for (const rel of rels) {
      const real = realpathOr(path.join(root, rel));
      await copyDir(real, path.join(dir, rel), { real, copy: path.join(dir, rel) }, []);
    }
    // A workspace package is used through its link, so the build output the
    // source copy leaves out (dist, build) has to be there too.
    for (const [real, copy] of workspaces) {
      if (!fs.existsSync(copy)) continue;
      for (const name of fs.readdirSync(real)) {
        if (name === 'node_modules' || name.startsWith('.') || fs.existsSync(path.join(copy, name))) continue;
        await copyEntry(path.join(real, name), path.join(copy, name), { real, copy }, []);
      }
    }
  } catch (err) {
    return { error: err.message };
  }
  return stat;
}

/** A sandbox-owned home and temp directory, outside the copied tree so git discovery from a temp dir finds no repository. */
function createSuiteRuntime(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mutrt-'));
  if (typeof opts.onCreated === 'function') opts.onCreated(dir);
  const runtime = { dir, home: path.join(dir, 'home'), tmp: path.join(dir, 'tmp') };
  fs.mkdirSync(runtime.home);
  fs.mkdirSync(runtime.tmp);
  fs.writeFileSync(path.join(runtime.home, '.gitconfig'), '[user]\n\tname = gatetest\n\temail = gatetest@invalid\n');
  return runtime;
}

// Set by npm or the CI host to say where the REAL project is, or to pass
// values to later CI steps. npm sets its own again inside the copy.
const LAUNCHER_VARS = /^(?:npm_|INIT_CWD$|PWD$|OLDPWD$|GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY)$)/i;

// Tools that keep their own binaries under HOME: without these the copy's suite cannot start.
const TOOL_HOMES = Object.freeze({
  PLAYWRIGHT_BROWSERS_PATH: ['.cache/ms-playwright', 'Library/Caches/ms-playwright', 'AppData/Local/ms-playwright'],
  CYPRESS_CACHE_FOLDER: ['.cache/Cypress', 'Library/Caches/Cypress', 'AppData/Local/Cypress/Cache'],
  COREPACK_HOME: ['.cache/node/corepack'], VOLTA_HOME: ['.volta'], NVM_DIR: ['.nvm'], ASDF_DATA_DIR: ['.asdf'],
});

// What may stand before the tree's path: nothing, a quote, a separator, or the
// file: scheme. A URL's own path, `--prefix/app` and `/opt/app` are not the tree.
// Known limit: `bin:/app/bin`, `sqlite:////app/db` and `jdbc:h2:/app/db` keep the real path.
const FILE_SCHEME = /(?:^|[\s"'=,;])file:(?:\/\/(?:localhost)?\/?)?$/i;

/** Is `value` a `:`-separated list of paths (PATH), not a URL or a `name:/path` pair? */
function isPathList(value, win) {
  return !win && !value.includes('://') && value.split(':').every((e) => e === '' || e === '.' || e.includes('/'));
}

/**
 * Replace the directory `from` by `to` where `value` really names it: the whole
 * value, a path under it, a PATH-style list entry, a quoted or `--opt=` path, or
 * a file: URL. `filesOnly` (the variable is a URL by name) keeps the last alone.
 */
function rewritePath(value, from, to, { win = WIN, filesOnly = false } = {}) {
  if (from === path.parse(from).root) return value;
  const fold = (s) => (win ? s.toLowerCase() : s);
  const hay = fold(value);
  const needle = fold(from);
  const list = isPathList(value, win);
  let out = '';
  let i = 0;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    if (at < i) continue;
    const before = value.slice(0, at);
    const prev = before.slice(-1);
    const next = value.slice(at + from.length, at + from.length + 1);
    const file = FILE_SCHEME.test(before);
    const inUrl = /:\/\/[^\s"']*$/.test(before);
    const spaced = /[\s=,"']/.test(prev);
    const left = file || (!filesOnly && !inUrl && (prev === '' || spaced || prev === ';' || (prev === ':' && list)));
    const right = next === '' || next === '/' || (win && next === '\\') || /["',;]/.test(next)
      || (next === ':' && list) || (spaced && /\s/.test(next)) || (file && /[?#\s]/.test(next));
    if (!left || !right) continue;
    out += value.slice(i, at) + to;
    i = at + from.length;
  }
  return out + value.slice(i);
}

// Named as a URL: `/app` in it is a route, unless the value says file:.
const URL_NAMED = /(?:^|_)(?:URLS?|URIS?|ROUTES?|ENDPOINTS?)$/i;

/** The scrubbed environment, with HOME and temp in `runtime`, no launcher variables, and the copy named wherever the real tree was. */
function containedSuiteEnv({ root, dir, runtime, base = process.env }) {
  const env = scrubbedSuiteEnv(base);
  const spellings = [...new Set([path.resolve(root), realpathOr(root)].flatMap((p) => (WIN ? [p, p.replace(/\\/g, '/')] : [p])))].sort((a, b) => b.length - a.length);
  for (const k of Object.keys(env)) {
    if (LAUNCHER_VARS.test(k)) { delete env[k]; continue; }
    for (const s of spellings) if (env[k]) env[k] = rewritePath(env[k], s, dir, { filesOnly: URL_NAMED.test(k) });
  }
  const realHome = base.HOME || base.USERPROFILE;
  for (const [k, places] of Object.entries(TOOL_HOMES)) {
    const found = realHome && !env[k] && places.map((p) => path.join(realHome, p)).find((p) => fs.existsSync(p));
    if (found) env[k] = found;
  }
  for (const k of ['HOME', 'USERPROFILE']) env[k] = runtime.home;
  for (const k of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'RUNNER_WORKSPACE']) delete env[k];
  for (const k of ['APPDATA', 'LOCALAPPDATA']) if (env[k]) env[k] = runtime.home;
  for (const k of ['TMPDIR', 'TMP', 'TEMP', ...(env.RUNNER_TEMP ? ['RUNNER_TEMP'] : [])]) env[k] = runtime.tmp;
  return env;
}

const GUARD = path.join(__dirname, 'suite-guard.js');
// How long a killed or finished run may keep its pipes: a process that left the
// group (its own session) can hold them open for as long as it lives.
const DRAIN_MS = 1000;
const LIVE = new Set();

/** SIGKILL a contained run. Only while its leader is unreaped: the id is then still ours, never a reused one. */
function killGroup(child) {
  if (!child.pid || !LIVE.has(child)) return; // it leaves LIVE in the 'exit' event, when libuv has just reaped it
  try {
    if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* error-ok — the group is already gone */ }
}

function killContained() {
  for (const child of LIVE) killGroup(child);
}

/** What the guard itself needs: no NODE_OPTIONS, which may name a mutated file. */
function guardEnv(env) {
  const { NODE_OPTIONS: _o, NODE_PATH: _p, ...rest } = env;
  return rest;
}

/**
 * Run the project's own test command under suite-guard.js; resolves to the shape
 * BaseModule `_exec` returns, at most DRAIN_MS after the suite ended or was
 * killed. Only a result the guard reported can be exit 0. Output past the limit
 * keeps its tail.
 */
function runContained(command, { cwd, env, timeout }) {
  return new Promise((resolve) => {
    const out = { stdout: '', stderr: '' };
    let reported = null;
    let timedOut = false;
    let spawnError = null;
    let drain = null;
    const child = spawn(process.execPath, [GUARD], { cwd: os.tmpdir(), env: guardEnv(env), detached: !WIN, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    LIVE.add(child);
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(drain);
      for (const name of ['stdout', 'stderr']) child[name].destroy();
      if (child.connected) child.disconnect();
      const code = reported && !timedOut ? reported.code : null;
      resolve({
        ...out, exitCode: code === 0 ? 0 : code || 1, signal: reported ? reported.signal : child.signalCode, timedOut,
        spawnError: spawnError || (reported ? reported.spawnError : !timedOut && 'ENOREPORT') || null,
      });
    };
    const drainSoon = () => { drain = drain || setTimeout(finish, DRAIN_MS); };
    const timer = setTimeout(() => { timedOut = true; killGroup(child); drainSoon(); }, timeout);
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8');
      child[name].on('data', (d) => { out[name] = (out[name] + d).slice(-MAX_OUTPUT_CHARS); });
    }
    child.on('message', (m) => { if (!timedOut) { reported = m; clearTimeout(timer); drainSoon(); } });
    child.on('error', (err) => { spawnError = err.code || 'ESPAWN'; drainSoon(); });
    child.on('exit', () => { LIVE.delete(child); clearTimeout(timer); drainSoon(); });
    child.on('close', finish);
    child.send({ command, cwd, env }, (err) => { if (err) { spawnError = err.code || 'ESEND'; killGroup(child); drainSoon(); } });
  });
}

const SANDBOXES = new Set();
let cleanupInstalled = false;
let interrupted = false;

function isInterrupted() {
  return interrupted;
}

function registerSandbox(dir) {
  if (dir) SANDBOXES.add(dir);
}

function cleanupSandbox(dir) {
  if (!dir) return;
  removeTree(dir);
  if (!fs.existsSync(dir)) SANDBOXES.delete(dir);
}

function removeAllSandboxes() {
  killContained(); // first: a suite must not outlive the tree it runs in
  for (const d of [...SANDBOXES]) {
    removeTree(d);
    if (!fs.existsSync(d)) SANDBOXES.delete(d);
  }
}

function installSandboxCleanup() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on('exit', removeAllSandboxes);
  // A signal does not emit 'exit' unless something handles it: without
  // these, a SIGTERMed scan (a CI step past its limit, a Ctrl-C) leaves the
  // copy behind. The suite in flight is killed here; the copy goes on 'exit',
  // after the CLI's own handler (src/core/interrupt-supervisor.js) has
  // written its partial report. With no other handler the exit is ours.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(sig, () => {
        interrupted = true;
        killContained();
        if (process.listenerCount(sig) === 1) process.exit(128 + (os.constants.signals[sig] || 15));
      });
    } catch { /* error-ok: platform does not have this signal */ }
  }
}

/** One JSON line per event, written BEFORE each mutant runs: a mutant that destroys the checkout is still named outside it. */
function journal(event) {
  const file = process.env.GATETEST_MUTATION_JOURNAL;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch (err) {
    process.stderr.write(`[GateTest] mutation journal not written (${err.code || err.message}): ${JSON.stringify(event)}\n`);
  }
}

module.exports = {
  copyDependencies,
  createSuiteRuntime,
  containedSuiteEnv,
  rewritePath,
  runContained,
  killContained,
  registerSandbox,
  cleanupSandbox,
  removeAllSandboxes,
  installSandboxCleanup,
  isInterrupted,
  journal,
};
