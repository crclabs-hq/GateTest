// Control pairs for `resource-leak:setinterval` scope. The real defect is a
// timer started at import time in a module that is not a program entry point
// (the importing process never exits). A timer in an entry file (shebang,
// `require.main === module`, `import.meta.main`, a package.json bin/
// scripts target (never `main`: that is a library's import entry)) is the program's purpose. Evidence-based, never a path name.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ResourceLeakModule = require('../src/modules/resource-leak');

async function leak(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-si-scope-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
    const checks = [];
    await new ResourceLeakModule().run({ addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => c.passed === false && /:(?:setinterval|uncleared-interval):/.test(c.name))
      .map((c) => ({ id: c.name.split(':')[1], severity: c.severity }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const loud = (r) => r.filter((f) => f.severity !== 'info');
const SWEEP = 'setInterval(() => { jobs.clear(); }, 60000);\n';
const SWEEP_H = 'const t = setInterval(() => { jobs.clear(); }, 60000);\n';

describe('setinterval scope: library module (Merjax shape) still FIRES', () => {
  it('FIRES: bare module-scope timer in a library', async () => {
    const r = await leak({ 'src/lib/migrator.ts': 'const jobs = new Map();\n' + SWEEP + 'export const x = 1;\n' });
    assert.deepStrictEqual(loud(r).map((f) => f.id), ['setinterval']);
  });
  it('FIRES: handle stored, never unref/cleared, in a library', async () => {
    const r = await leak({ 'src/lib/presence.ts': 'const jobs = new Map();\n' + SWEEP_H + 'export const x = 1;\n' });
    assert.deepStrictEqual(loud(r).map((f) => f.id), ['uncleared-interval']);
  });
  it('FIRES: a package.json that names a DIFFERENT file as its entry does not exempt it', async () => {
    const r = await leak({ 'package.json': '{"main":"src/index.ts","scripts":{"start":"bun run src/index.ts"}}', 'src/index.ts': 'export {};\n', 'src/lib/m.ts': SWEEP });
    assert.strictEqual(loud(r).length, 1);
  });
  it('FIRES: `import.meta.main` only named in a string/comment is not an entry', async () => {
    const r = await leak({ 'src/lib/n.ts': '// import.meta.main\nconst s = "require.main === module";\n' + SWEEP });
    assert.strictEqual(loud(r).length, 1);
  });
  it('FIRES: in an entry file, a timer inside a request handler', async () => {
    const r = await leak({ 'src/server.ts': "app.get('/x', (req, res) => { setInterval(poll, 1000); });\nif (import.meta.main) { start(); }\n" });
    assert.strictEqual(loud(r).length, 1);
  });
  it('FIRES: in an entry file, a function never called at top level', async () => {
    const r = await leak({ 'src/e.ts': 'export function arm() {\n  setInterval(poll, 1000);\n}\nif (import.meta.main) { other(); }\n' });
    assert.strictEqual(loud(r).length, 1);
  });
});

describe('setinterval scope: entry points (Tallrig daemon shape) are QUIET', () => {
  it('QUIET: import.meta.main file, module-scope timer', async () => {
    assert.deepStrictEqual(loud(await leak({ 'src/runner.ts': SWEEP + 'if (import.meta.main) { serve(); }\n' })), []);
  });
  it('QUIET: import.meta.main file, timer in the function main block calls', async () => {
    const src = 'export function startSvc() {\n  setInterval(purge, 1000);\n}\nif (import.meta.main) {\n  startSvc();\n}\n';
    assert.deepStrictEqual(loud(await leak({ 'src/index.ts': src })), []);
  });
  it('QUIET: require.main === module file', async () => {
    assert.deepStrictEqual(loud(await leak({ 'a.js': SWEEP_H + 'if (require.main === module) { run(); }\n' })), []);
  });
  it('QUIET: shebang file', async () => {
    assert.deepStrictEqual(loud(await leak({ 'bin/d.js': '#!/usr/bin/env node\n' + SWEEP })), []);
  });
  it('QUIET: package.json scripts.start target, no in-file marker', async () => {
    const r = await leak({ 'svc/package.json': '{"scripts":{"start":"bun run src/loop.ts"}}', 'svc/src/loop.ts': SWEEP });
    assert.deepStrictEqual(loud(r), []);
  });
  it('QUIET: package.json bin target', async () => {
    assert.deepStrictEqual(loud(await leak({ 'package.json': '{"bin":{"d":"./cli.js"}}', 'cli.js': SWEEP })), []);
  });
  it('QUIET: a main file that is ALSO a bin target is an entry by the bin evidence', async () => {
    assert.deepStrictEqual(loud(await leak({ 'package.json': '{"main":"./index.js","bin":"./index.js"}', 'index.js': SWEEP })), []);
  });
  it('FIRES: package.json `main` alone is a library import entry, not a program entry', async () => {
    const r = await leak({ 'package.json': '{"main":"./index.js"}', 'index.js': SWEEP });
    assert.strictEqual(loud(r).length, 1);
  });
  it('accepted trade-off: a shebang / require.main self-test file that a server also imports reports info, by design', async () => {
    assert.deepStrictEqual(loud(await leak({ 'package.json': '{"main":"./index.js"}', 'index.js': SWEEP_H + 'if (require.main === module) { selfTest(); }\n' })), []);
  });
});

describe('setinterval scope: unref / clear idioms stay QUIET (unchanged)', () => {
  it('QUIET: chained .unref()', async () => {
    assert.deepStrictEqual(loud(await leak({ 'src/lib/u.ts': 'setInterval(tick, 1000).unref();\n' })), []);
  });
  it('QUIET: handle unref()d later in the file', async () => {
    assert.deepStrictEqual(loud(await leak({ 'src/lib/v.ts': SWEEP_H + 't.unref();\n' })), []);
  });
  it('QUIET: handle cleared in an exported stop()', async () => {
    assert.deepStrictEqual(loud(await leak({ 'src/lib/w.ts': SWEEP_H + 'export function stop() { clearInterval(t); }\n' })), []);
  });
  it('QUIET: handle cleared in a signal handler', async () => {
    assert.deepStrictEqual(loud(await leak({ 'src/lib/x.ts': SWEEP_H + "process.on('SIGTERM', () => clearInterval(t));\n" })), []);
  });
  it('QUIET: React effect with a cleanup', async () => {
    const src = "import { useEffect } from 'react';\nexport function P() {\n  useEffect(() => {\n    const id = setInterval(poll, 100);\n    return () => clearInterval(id);\n  }, []);\n}\n";
    assert.deepStrictEqual(loud(await leak({ 'src/P.tsx': src })), []);
  });
});

describe('setinterval scope: a timer inside a function keeps today\'s verdict', () => {
  // Kept on purpose: a function that is not the daemon's own main loop can be
  // called any number of times, each call starting another never-cleared timer.
  it('FIRES: ordinary exported function, discarded handle', async () => {
    const r = await leak({ 'src/lib/y.ts': 'export function arm() {\n  setInterval(tick, 1000);\n}\n' });
    assert.strictEqual(loud(r).length, 1);
  });
});
