'use strict';
/**
 * defaultListener: a default port that nothing in the repo listens on.
 *
 * Compares the port a config default points at (`process.env.X ?? 6432`,
 * `os.getenv("X", "6432")`, a `*_PORT=` line in an env example, a compose
 * `${X:-6432}`, a unit file `Environment=X_PORT=6432`, a local URL default
 * `postgres://127.0.0.1:6432/db`) with the ports the repo declares it serves
 * on (`listen(`, compose `ports:`/`expose:`, `EXPOSE`, unit `ListenStream=` /
 * `--port`, `containerPort:`, nginx `listen`, Go `ListenAndServe`, Python
 * `port=` in a run call). Real case (Tallrig, 2026-10): tenant URIs defaulted
 * to port 6432 while nothing listened there; env-vars only said
 * POSTGRES_BOUNCER_PORT was "missing docs" (issue ccantynz/gatetest#17804).
 *
 * Three-state (Doctrine 1): `findings` when a default has no listener,
 * `notChecked` when defaults exist but the repo declares no listener at all
 * (a library, or serving lives outside this repo), nothing when all agree.
 * Advisory: the listener may be infrastructure outside the repo, so the
 * caller reports it at info severity. Pure over the file list the caller
 * walked (one walk, Doctrine 4); env-vars owns the call.
 */

const fs = require('fs');
const path = require('path');

const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.py', '.go']);
const LOCAL_HOST = '(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1?\\])';
// Stock datastore ports belong to a service the repo consumes, not one it serves.
const STOCK_PORTS = new Set([22, 25, 53, 80, 443, 587, 1433, 3306, 5432, 5672, 6379, 9092, 9200, 11211, 27017]);
const URLISH_NAME = /(?:URL|URI|DSN|ADDR|ENDPOINT|HOST)/;
const portOk = (n) => Number.isInteger(n) && n >= 1024 && n <= 65535;

function read(file) {
  try { return fs.readFileSync(file, 'utf-8'); } catch { return ''; } // error-ok: an unreadable file contributes nothing and is not guessed at
}
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

function addDefault(out, name, port, file, line) {
  if (portOk(port) && !STOCK_PORTS.has(port)) out.push({ name, port, file, line });
}

/** Defaults declared in source code. */
function codeDefaults(text, rel, out) {
  const res = [
    // process.env.X ?? 6432 | || '6432' | Number(process.env.X || 6432)
    /process\.env\.(\w+)\s*(?:\?\?|\|\|)\s*['"`]?(\d{4,5})['"`]?(?![\w.:/])/g,
    // const { PORT = 3000 } = process.env
    /\b(\w*PORT\w*)\s*=\s*['"`]?(\d{4,5})['"`]?\s*[,}][^\n]*process\.env/g,
    // os.getenv("X", "6432") / os.environ.get("X", 6432)
    /os\.(?:getenv|environ\.get)\(\s*['"](\w+)['"]\s*,\s*['"]?(\d{4,5})['"]?\s*\)/g,
  ];
  for (const re of res) {
    for (const m of text.matchAll(re)) if (/PORT/i.test(m[1])) addDefault(out, m[1], Number(m[2]), rel, lineOf(text, m.index));
  }
  // process.env.X ?? 'postgres://127.0.0.1:6432/db'
  const urlRe = new RegExp(`process\\.env\\.(\\w+)\\s*(?:\\?\\?|\\|\\|)\\s*['"\`][a-z+]+://[^'"\`/]*?${LOCAL_HOST}:(\\d{4,5})`, 'gi');
  for (const m of text.matchAll(urlRe)) if (URLISH_NAME.test(m[1])) addDefault(out, m[1], Number(m[2]), rel, lineOf(text, m.index));
}

/** Defaults declared in env examples, compose, unit files. */
function configDefaults(text, rel, base, out) {
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    if (/^\s*#/.test(raw)) return;
    const m = /(?:^|[\s"'-])(?:export\s+|Environment=["']?)?([A-Z][A-Z0-9_]*PORT[A-Z0-9_]*)\s*[=:]\s*["']?(\d{4,5})["']?\s*$/.exec(raw);
    if (m) addDefault(out, m[1], Number(m[2]), rel, i + 1);
    for (const c of raw.matchAll(/\$\{([A-Z][A-Z0-9_]*PORT[A-Z0-9_]*):-(\d{4,5})\}/g)) addDefault(out, c[1], Number(c[2]), rel, i + 1);
    const u = new RegExp(`^\\s*(?:export\\s+)?([A-Z][A-Z0-9_]*):?\\s*=?\\s*["']?[a-z+]+://[^"'\\s/]*?${LOCAL_HOST}:(\\d{4,5})`, 'i').exec(raw);
    if (u && URLISH_NAME.test(u[1]) && !/\.(?:ya?ml)$/.test(base)) addDefault(out, u[1], Number(u[2]), rel, i + 1);
  });
}

/** Names whose value or default feeds a `listen(` call in this file. */
function listenFeeds(text) {
  const ports = new Set();
  const vars = new Set();
  const args = [];
  for (const m of text.matchAll(/\blisten\s*\(([^)]*)\)/g)) args.push(m[1]);
  // Bun.serve({ port: PORT, fetch }) / Deno.serve({ port }) / serve({ port: 3000 })
  for (const m of text.matchAll(/\b(?:Bun|Deno)?\.?serve\s*\(\s*\{[^}]*?\bport\s*(?::\s*([^,}\n]+))?[,}\n]/g)) args.push(m[1] || 'port');
  // startDeployApi(PORT, ...) / serveMetrics(port) / listenOn(PORT): a starter handed the port.
  for (const m of text.matchAll(/\b(?:start|serve|listen|bind)[A-Za-z]*\s*\(\s*([A-Za-z_$]*[Pp][Oo][Rr][Tt][A-Za-z_$]*)\b/g)) args.push(m[1]);
  for (const arg of args) {
    for (const n of arg.matchAll(/\b(\d{4,5})\b/g)) ports.add(Number(n[1]));
    for (const e of arg.matchAll(/process\.env\.(\w+)/g)) vars.add(e[1]);
    for (const id of arg.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) vars.add(id[1]);
  }
  for (const v of vars) {
    const a = new RegExp(`\\b${v.replace(/\$/g, '\\$')}\\b\\s*=\\s*[^;\\n]*?(?:process\\.env\\.(\\w+))?[^;\\n]*?(\\d{4,5})`, 'g');
    for (const m of text.matchAll(a)) { ports.add(Number(m[2])); if (m[1]) vars.add(m[1]); }
  }
  return { ports, vars };
}

function codeListeners(text, listeners, listenVars) {
  const f = listenFeeds(text);
  f.ports.forEach((p) => listeners.add(p));
  f.vars.forEach((v) => listenVars.add(v));
  for (const m of text.matchAll(/ListenAndServe(?:TLS)?\(\s*"[^":"]*:(\d+)"/g)) listeners.add(Number(m[1]));
  for (const m of text.matchAll(/net\.Listen\(\s*"[a-z0-9]+"\s*,\s*"[^":"]*:(\d+)"/g)) listeners.add(Number(m[1]));
  for (const m of text.matchAll(/\b(?:uvicorn\.run|app\.run|serve|run_simple|run_app)\s*\([^)]*\bport\s*=\s*(\d+)/g)) listeners.add(Number(m[1]));
  for (const m of text.matchAll(/\bport\s*:\s*(\d{4,5})\b/g)) if (/\blisten\b/.test(text)) listeners.add(Number(m[1]));
}

function configListeners(text, base, listeners) {
  const add = (n) => { if (Number(n) > 0) listeners.add(Number(n)); };
  for (const m of text.matchAll(/(?:^|\s)(?:-p|--port|--listen-port)[\s=]+(\d{2,5})(?![\d.])/g)) add(m[1]);
  for (const m of text.matchAll(/\bPORT=(\d{2,5})\b/g)) add(m[1]);
  for (const m of text.matchAll(/^\s*EXPOSE\s+([\d\s/a-z]+)$/gim)) for (const n of m[1].matchAll(/\d+/g)) add(n[0]);
  for (const m of text.matchAll(/^\s*Listen(?:Stream|Datagram)\s*=\s*(?:[^\s:]*:)?(\d+)/gim)) add(m[1]);
  // A templated unit instance (`gatetest-web@3001` -> `--port %i`) serves the port in its name.
  for (const m of text.matchAll(/@(\d{4,5})\b/g)) add(m[1]);
  for (const m of text.matchAll(/containerPort:\s*(\d+)/g)) add(m[1]);
  if (/\.conf$/.test(base)) for (const m of text.matchAll(/^\s*listen\s+(?:[^\s:;]*:)?(\d+)/gim)) add(m[1]);
  if (/compose|\.ya?ml$/.test(base)) {
    for (const m of text.matchAll(/^\s*-\s*["']?(?:[\d.]+:)?(?:\$\{\w+:-)?(\d+)\}?(?::(?:\$\{\w+:-)?(\d+)\}?)?(?:\/\w+)?["']?\s*$/gm)) {
      add(m[1]); if (m[2]) add(m[2]);
    }
  }
}

/**
 * @param {object} opts
 * @param {string[]} opts.files   absolute paths the caller walked ('*' pattern)
 * @param {string} opts.root
 * @param {(rel:string)=>boolean} opts.isTestPath
 * @returns {{findings:Array, notChecked:null|{candidates:Array}, listeners:number[]}}
 */
function analyzeDefaultListeners({ files, root, isTestPath }) {
  const defaults = [];
  const listeners = new Set();
  const listenVars = new Set();
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const base = path.basename(file);
    const ext = path.extname(base).toLowerCase();
    const isConfig = /^(?:\.env.*|Dockerfile.*|Procfile|package\.json|compose.*\.ya?ml|docker-compose.*\.ya?ml)$/.test(base)
      || /\.(?:service|socket|conf|sh|ya?ml)$/.test(base);
    if (!CODE_EXT.has(ext) && !isConfig) continue;
    const text = read(file);
    if (!text || text.length > 1024 * 1024) continue;
    if (CODE_EXT.has(ext)) {
      codeListeners(text, listeners, listenVars);
      if (!isTestPath(rel)) codeDefaults(text, rel, defaults);
    } else {
      configListeners(text, base, listeners);
      if (!isTestPath(rel) && !/\.github\/workflows\//.test(rel)) configDefaults(text, rel, base, defaults);
    }
  }
  // A variable that feeds `listen(` is a listener var: its default and any
  // value an env file gives it are listeners, not clients of someone else's.
  for (const d of defaults) if (listenVars.has(d.name)) listeners.add(d.port);
  const candidates = defaults.filter((d) => !listeners.has(d.port));
  if (defaults.length === 0) return { findings: [], notChecked: null, listeners: [] };
  if (listeners.size === 0) return { findings: [], notChecked: { candidates: defaults }, listeners: [] };
  const seen = new Set();
  const findings = candidates.filter((d) => {
    const k = `${d.name}:${d.port}:${d.file}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  return { findings, notChecked: null, listeners: [...listeners].sort((a, b) => a - b) };
}

module.exports = { analyzeDefaultListeners };
