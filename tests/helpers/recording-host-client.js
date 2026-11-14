'use strict';
/**
 * The REAL website/app/lib/gluecron-client.ts, with its network edge replaced
 * by two recorders, so a route test can count what each host was asked:
 *   - Gluecron: the https transport the client builds its requests on (`gluecron` log);
 *   - GitHub: global.fetch, the public archive/snapshot rung, and the raw fetch (`github` log).
 * Gluecron answers from `glcAnswer(path)` -> status (default: a healthy repo
 * with one source file); GitHub answers 200 with a one-file tree. Nothing
 * touches the network and nothing reads a wall clock (NO_SLEEP for retries).
 */
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..', '..');
const SRC_PATH = path.join(ROOT, 'website/app/lib/gluecron-client.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));
const GLC = 'glc_' + 'a'.repeat(64);
const PAT = 'ghp_' + 'b'.repeat(36);
const NO_SLEEP = { sleep: async () => {} };
const FILE_TEXT = 'const a = 1;\n';

function defaultGlcBody(p) {
  if (p.includes('/tree/')) return { tree: [{ path: 'src/a.js', type: 'blob' }] };
  if (p.includes('/contents/')) return { content: Buffer.from(FILE_TEXT).toString('base64'), encoding: 'base64' };
  return {};
}

function loadRecordingClient({ glcAnswer = () => 200, glcBody = defaultGlcBody } = {}) {
  const log = { gluecron: [], github: [], gluecronAuth: [] };
  const transport = {
    request(opts, cb) {
      const req = new EventEmitter();
      req.write = () => {}; req.setTimeout = () => {}; req.destroy = () => {};
      req.end = () => setImmediate(() => {
        log.gluecron.push(opts.hostname + opts.path);
        log.gluecronAuth.push({ path: opts.path, auth: (opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || null });
        const status = glcAnswer(opts.path);
        const res = new EventEmitter();
        res.statusCode = status; res.headers = {};
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(status === 200 ? glcBody(opts.path) : {})));
        res.emit('end');
      });
      return req;
    },
  };
  const snap = async () => { log.github.push('archive'); throw new Error('public archive unavailable'); };
  global.__GT_T__ = transport;
  global.__GT_S__ = { fetchPublicRepoSnapshot: snap, fetchPublicGitlabSnapshot: snap };
  global.fetch = async (u) => {
    log.github.push(String(u));
    const url = String(u);
    const body = url.includes('/git/trees/') ? { tree: [{ path: 'src/a.js', type: 'blob' }] }
      // the repo + ref lookups (head sha) carry the default branch and a sha; the contents read carries the file
      : { default_branch: 'main', object: { sha: 'c'.repeat(40) }, content: Buffer.from(FILE_TEXT).toString('base64'), encoding: 'base64' };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => FILE_TEXT };
  };
  const { outputText } = ts.transpileModule(fs.readFileSync(SRC_PATH, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC_PATH,
  });
  const patched = outputText.replace('require("https")', 'global.__GT_T__').replace('require("http")', 'global.__GT_T__').replace('require("./repo-snapshot")', 'global.__GT_S__');
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return { client: mod.exports, log };
}

/** Env for a test: a Gluecron token + base URL, optionally a GitHub PAT. Returns a restore function. */
function setHostEnv({ pat = false } = {}) {
  const keys = ['GLUECRON_API_TOKEN', 'GLUECRON_BASE_URL', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.GLUECRON_API_TOKEN = GLC;
  process.env.GLUECRON_BASE_URL = 'https://git.example.test';
  delete process.env.GATETEST_GITHUB_TOKEN;
  if (pat) process.env.GITHUB_TOKEN = PAT; else delete process.env.GITHUB_TOKEN;
  return () => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
}

/**
 * The real client, with every read given NO_SLEEP retries so a refused read
 * resolves at once. Wrapping only injects the sleep seam; the host is whatever
 * the caller under test passes.
 */
function fastClient(real) {
  const withDeps = (deps) => ({ ...NO_SLEEP, ...(deps || {}) });
  return {
    ...real,
    resolveRepoAuth: (o, r, opts) => real.resolveRepoAuth(o, r, { ...(opts || {}), readDeps: withDeps(opts && opts.readDeps) }),
    loadRepoFiles: (o, r, ref, t, opts) => real.loadRepoFiles(o, r, ref, t, { ...(opts || {}), readDeps: withDeps(opts && opts.readDeps) }),
    readBlob: (o, r, p, ref, t, deps) => real.readBlob(o, r, p, ref, t, withDeps(deps)),
  };
}

module.exports = { loadRecordingClient, setHostEnv, fastClient, GLC, PAT, FILE_TEXT };
