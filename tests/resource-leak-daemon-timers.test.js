// Control pairs for timer ownership: resource-leak judges every Node-side
// setInterval (one definition of "lives for the process"); performance's
// interval-cleanup keeps only browser code. A site is reported by ONE rule.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ResourceLeakModule = require('../src/modules/resource-leak');
const PerformanceModule = require('../src/modules/performance');

function scan(Mod, files, method) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-timers-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
    const checks = [];
    const result = { addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
    const mod = new Mod();
    if (method) mod[method](root, result);
    return checks;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function leak(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-timers-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
    const checks = [];
    await new ResourceLeakModule().run({ addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => c.passed === false).map((c) => `${c.severity}:${c.name}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const perfNames = (files) => scan(PerformanceModule, files, '_checkMemoryLeakPatterns')
  .filter((c) => c.passed === false).map((c) => c.name);

describe('resource-leak timers: unref and daemon entry points', () => {
  it('QUIET: an optional-call unref on the handle (`t.unref?.()`)', async () => {
    const src = ['export function arm() {', '  const t = setInterval(tick, 1000);', '  t.unref?.();', '}', ''].join('\n');
    assert.deepStrictEqual(await leak({ 'src/lib/a.ts': src }), []);
  });
  it('QUIET: a chained optional-call unref (`setInterval(...).unref?.()`)', async () => {
    const src = ['export function arm() {', '  setInterval(tick, 1000).unref?.();', '}', ''].join('\n');
    assert.deepStrictEqual(await leak({ 'src/lib/b.ts': src }), []);
  });
  it('FIRES: the same timer with no unref and no clear', async () => {
    const src = ['export function arm() {', '  setInterval(tick, 1000);', '}', ''].join('\n');
    assert.deepStrictEqual(await leak({ 'src/lib/c.ts': src }), ['error:resource-leak:setinterval:src/lib/c.ts:2']);
  });
  it('QUIET (non-blocking): a daemon module with a signal handler owns its main-loop timers', async () => {
    const src = [
      "process.on('SIGTERM', () => process.exit(0));",
      'setInterval(heartbeat, 5000);',
      'async function runLoop() {',
      '  setInterval(poll, 1000);',
      '}',
      'runLoop();',
      '',
    ].join('\n');
    const blocking = (await leak({ 'src/worker-agent.ts': src })).filter((n) => n.startsWith('error') || n.startsWith('warning'));
    assert.deepStrictEqual(blocking, []);
  });
  it('FIRES: a timer in a request handler of the SAME daemon module', async () => {
    const src = [
      "process.on('SIGTERM', () => process.exit(0));",
      'export function onRequest(req, res) {',
      '  setInterval(() => res.write("x"), 1000);',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await leak({ 'src/worker-agent.ts': src }), ['error:resource-leak:setinterval:src/worker-agent.ts:3']);
  });
  it('FIRES: the same loop-shaped timer in a module with NO signal handler', async () => {
    const src = ['export function onRequest(req, res) {', '  setInterval(poll, 1000);', '}', ''].join('\n');
    assert.deepStrictEqual(await leak({ 'src/not-a-daemon.ts': src }), ['error:resource-leak:setinterval:src/not-a-daemon.ts:2']);
  });
});

describe('resource-leak timers: a signal handler never excuses a handler', () => {
  const SIG = "process.on('SIGTERM', () => process.exit(0));\n";
  const fires = async (rel, body, sev = 'error', rule = 'setinterval') => {
    const out = await leak({ [rel]: SIG + body });
    assert.ok(out.some((n) => n.startsWith(`${sev}:resource-leak:${rule}:`)), JSON.stringify(out));
  };
  it('FIRES: startUpload(req, res)', () => fires('src/a.js', 'function startUpload(req, res) {\n  setInterval(poll, 1000);\n}\n'));
  it('FIRES: runReport(req, res)', () => fires('src/b.js', 'function runReport(req, res) {\n  setInterval(poll, 1000);\n}\n'));
  it('FIRES: app.get callback with its braces on ONE line', () => fires('src/c.js', "app.get('/x', (req, res) => { setInterval(() => poll(), 1000); res.end(); });\n"));
  it('FIRES: app.get function callback across lines', () => fires('src/d.js', "app.get('/y', function (req, res) {\n  setInterval(() => poll(), 1000);\n});\n"));
  it('FIRES: ws.on connection handler', () => fires('src/e.js', "wss.on('connection', (socket) => {\n  setInterval(() => socket.ping(), 100);\n});\n"));
  it('FIRES: onConnection(ws) captured handle', () => fires('src/f.js', 'function onConnection(ws) { const t = setInterval(() => ws.ping(), 100); }\n', 'warning', 'uncleared-interval'));
  it('QUIET: a main() the module calls at top level owns its timer', async () => {
    const out = await leak({ 'src/g.js': SIG + 'async function main() {\n  setInterval(poll, 1000);\n}\nmain();\n' });
    assert.deepStrictEqual(out.filter((n) => !n.startsWith('info:')), []);
  });
  it('FIRES: the same function never called at top level', () => fires('src/h.js', 'function boot() {\n  setInterval(poll, 1000);\n}\nmodule.exports = { boot };\n'));
});

describe('resource-leak timers: shapes performance used to be the only rule to report', () => {
  const warns = async (rel, src) => assert.ok((await leak({ [rel]: src })).some((n) => n.startsWith('warning:resource-leak:uncleared-interval:')), rel);
  const quiet = async (rel, src) => assert.deepStrictEqual(await leak({ [rel]: src }), [], rel);
  it('FIRES: this.t = setInterval(...) in a class method, never cleared', () => warns('src/a.js', 'class A { start() { this.t = setInterval(() => this.tick(), 1000); } }\n'));
  it('QUIET: the same with clearInterval(this.t)', () => quiet('src/a2.js', 'class A {\n  start() { this.t = setInterval(() => this.tick(), 1000); }\n  stop() { clearInterval(this.t); }\n}\n'));
  it('FIRES: const t inside exports.handler = async () => {}', () => warns('src/b.js', 'exports.handler = async () => { const t = setInterval(tick, 10); await x(); };\n'));
  it('FIRES: timers.push(setInterval(...)) with no clearInterval anywhere', () => warns('src/c.js', 'const timers = [];\nfunction add() { timers.push(setInterval(tick, 10)); }\n'));
  it('QUIET: the same collection cleared on shutdown', () => quiet('src/c2.js', 'const timers = [];\nfunction add() { timers.push(setInterval(tick, 10)); }\nfunction stop() { for (const t of timers) clearInterval(t); }\n'));
  it('FIRES: var t = global.setInterval(...)', () => warns('src/d.js', 'function go() {\n  var t = global.setInterval(tick, 10);\n}\n'));
});

describe('perf:interval-cleanup defers Node-side timers to resource-leak', () => {
  it('QUIET: a Node handler timer (no DOM, no React) is not perf\'s site', () => {
    const src = ['export function onRequest() {', '  const t = setInterval(poll, 100);', '}'].join('\n');
    assert.deepStrictEqual(perfNames({ 'src/handler.ts': src }), []);
  });
  it('FIRES: a timer in a React component with no clearInterval', () => {
    const src = ["import { useEffect } from 'react';", 'export function Poller() {', '  useEffect(() => { setInterval(poll, 100); });', '}'].join('\n');
    assert.deepStrictEqual(perfNames({ 'src/Poller.tsx': src }), ['perf:interval-cleanup:src/Poller.tsx']);
  });
});
