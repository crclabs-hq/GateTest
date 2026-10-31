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
