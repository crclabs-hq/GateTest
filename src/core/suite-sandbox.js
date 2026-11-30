'use strict';
/**
 * Running a suite that is under mutation, contained (GT-F.2 follow-up).
 *
 * A mutant is a broken program with the scanner's full filesystem rights, and
 * the mutation nightly lost its whole checkout mid-run (Merjax run af944630,
 * 2026-11-29). Three roads led from the sandbox copy back to the real tree:
 * a symlinked node_modules, environment values that name it, and the shared
 * HOME / temp directory. Each is closed here:
 *
 *   copyDependencies   node_modules is COPIED (copy-on-write where the disk
 *                      supports it); no link in the copy points at the real
 *                      tree, so nothing can be written or deleted through one.
 *   containedSuiteEnv  scrubbed, HOME and the temp dir sandbox-owned, every
 *                      value naming the real tree rewritten to the copy.
 *   runContained       asynchronous, in its own process group, so a signal to
 *                      the scan is handled at once and a timed-out mutant
 *                      takes its descendants with it.
 *
 * Not covered: a mutant that computes an absolute path outside the copy
 * without being told one. That needs an OS sandbox.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { scrubbedSuiteEnv } = require('./suite-env');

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
function createSuiteRuntime() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mutrt-'));
  const runtime = { dir, home: path.join(dir, 'home'), tmp: path.join(dir, 'tmp') };
  fs.mkdirSync(runtime.home);
  fs.mkdirSync(runtime.tmp);
  fs.writeFileSync(path.join(runtime.home, '.gitconfig'), '[user]\n\tname = gatetest\n\temail = gatetest@invalid\n');
  return runtime;
}

// Set by npm or the CI host to say where the REAL project is, or to pass
// values to later CI steps. npm sets its own again inside the copy.
const LAUNCHER_VARS = /^(?:npm_|INIT_CWD$|PWD$|OLDPWD$|GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY)$)/i;

// Tools that keep their own binaries under HOME: without these a suite that
// passes in the checkout cannot start in the copy.
const TOOL_HOMES = Object.freeze({
  PLAYWRIGHT_BROWSERS_PATH: ['.cache/ms-playwright', 'Library/Caches/ms-playwright', 'AppData/Local/ms-playwright'],
  CYPRESS_CACHE_FOLDER: ['.cache/Cypress', 'Library/Caches/Cypress', 'AppData/Local/Cypress/Cache'],
  COREPACK_HOME: ['.cache/node/corepack'],
  VOLTA_HOME: ['.volta'],
  NVM_DIR: ['.nvm'],
  ASDF_DATA_DIR: ['.asdf'],
});

/** Replace every occurrence of the path `from` (whole segments only) in `value`. */
function rewritePath(value, from, to) {
  let out = '';
  let i = 0;
  for (let at = value.indexOf(from); at !== -1; at = value.indexOf(from, i)) {
    const next = value[at + from.length];
    const whole = next === undefined || !/[\w.-]/.test(next);
    out += value.slice(i, at) + (whole ? to : from);
    i = at + from.length;
  }
  return out + value.slice(i);
}

/**
 * The environment of a suite under mutation: scrubbed (src/core/suite-env.js),
 * then HOME, the cache/config homes and the temp dir point at `runtime`, the
 * launcher's variables go, and a value naming the real tree names the copy.
 * @param {{root:string, dir:string, runtime:{home:string, tmp:string}, base?:NodeJS.ProcessEnv}} opts
 */
function containedSuiteEnv({ root, dir, runtime, base = process.env }) {
  const env = scrubbedSuiteEnv(base);
  const spellings = [...new Set([path.resolve(root), realpathOr(root)])].sort((a, b) => b.length - a.length);
  for (const k of Object.keys(env)) {
    if (LAUNCHER_VARS.test(k)) { delete env[k]; continue; }
    for (const s of spellings) if (env[k]) env[k] = rewritePath(env[k], s, dir);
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

const LIVE = new Set();

/** SIGKILL a contained run and everything it started. */
function killGroup(child) {
  try {
    if (WIN) child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* error-ok — the group is already gone */ }
}

function killContained() {
  for (const child of LIVE) killGroup(child);
}

/**
 * Run the project's own test command (a fixed literal or a package.json
 * script, never a value from the scanned repository) and resolve to the shape
 * BaseModule `_exec` returns. Output past the limit keeps its tail.
 */
function runContained(command, { cwd, env, timeout }) {
  return new Promise((resolve) => {
    const out = { stdout: '', stderr: '' };
    let timedOut = false;
    let spawnError = null;
    const child = spawn(command, { cwd, env, shell: true, detached: !WIN, stdio: ['ignore', 'pipe', 'pipe'] });
    LIVE.add(child);
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeout);
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8');
      child[name].on('data', (d) => { out[name] = (out[name] + d).slice(-MAX_OUTPUT_CHARS); });
    }
    child.on('error', (err) => { spawnError = err.code || 'ESPAWN'; });
    // A straggler the suite left behind would hold the pipes open and keep
    // writing into the copy the next mutant runs in.
    child.on('exit', () => killGroup(child));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      LIVE.delete(child);
      resolve({ ...out, exitCode: code === 0 ? 0 : code || 1, signal: signal || null, timedOut, spawnError });
    });
  });
}

module.exports = { copyDependencies, createSuiteRuntime, containedSuiteEnv, runContained, killContained };
