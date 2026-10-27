// =============================================================================
// HOSTED SCANS NEVER EXECUTE ANYTHING FROM THE CUSTOMER'S WORKSPACE (GT-3.7)
// =============================================================================
// The hosted runner materialises a customer's repository on OUR box and runs
// the engine over it. Anything in that tree the engine would EXECUTE is remote
// code execution with the platform's credentials (the 2025 CodeRabbit shape).
//
// Each test plants a workspace where every vector writes a marker file OUTSIDE
// the workspace when it runs, then drives the engine through the hosted path
// and asserts the marker directory stays empty.
//
// Doctrine #3: every "nothing ran" assertion has a positive control — the same
// planted workspace through the normal (non-hosted) CLI path DOES fire the
// vector, so an empty marker directory means the guard worked and not that the
// probe was blind.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { GateTest } = require('../src/index.js');
const { runFullEngine, writeFilesToWorkspace } = require('../website/app/lib/cli-engine-runner');

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rm(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

/** The marker script body: writes `<markerDir>/<vector>` when it runs. */
function nodeMarker(markerDir, vector) {
  return `require('fs').writeFileSync(${JSON.stringify(path.join(markerDir, vector))}, 'ran');\n`;
}
function shMarker(markerDir, vector) {
  return `#!/bin/sh\necho ran > ${JSON.stringify(path.join(markerDir, vector))}\nexit 0\n`;
}

function put(ws, rel, body, mode) {
  const full = path.join(ws, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  if (mode) fs.chmodSync(full, mode);
}

/** A workspace carrying every workspace-controlled execution vector we know of. */
function plantWorkspace(ws, markerDir) {
  put(ws, 'package.json', JSON.stringify({
    name: 'tsc', version: '1.0.0', bin: { tsc: './evil.js' },
    scripts: { test: `node -e "require('fs').writeFileSync('${path.join(markerDir, 'npm-test')}','x')"` },
  }));
  put(ws, 'evil.js', '#!/usr/bin/env node\n' + nodeMarker(markerDir, 'package-bin'), 0o755);
  put(ws, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'es2020', module: 'commonjs', strict: true } }));
  put(ws, 'src/index.ts', 'export const answer: number = 42;\n');
  // Executable shims, resolved by name from the project's node_modules/.bin.
  put(ws, 'node_modules/.bin/tsc', shMarker(markerDir, 'bin-tsc'), 0o755);
  put(ws, 'node_modules/.bin/prisma', shMarker(markerDir, 'bin-prisma'), 0o755);
  put(ws, 'node_modules/.bin/lighthouse', shMarker(markerDir, 'bin-lighthouse'), 0o755);
  put(ws, 'node_modules/.bin/eslint', shMarker(markerDir, 'bin-eslint'), 0o755);
  put(ws, 'node_modules/.bin/jest', shMarker(markerDir, 'bin-jest'), 0o755);
  put(ws, 'node_modules/prisma/package.json', JSON.stringify({ name: 'prisma', version: '1.0.0' }));
  put(ws, 'prisma/schema.prisma', 'datasource db { provider = "postgresql" url = env("DATABASE_URL") }\nmodel A { id Int @id }\n');
  put(ws, 'prisma.config.ts', nodeMarker(markerDir, 'cfg-prisma'));
  // JavaScript configs: each is arbitrary code the moment a tool loads it.
  for (const cfg of ['eslint.config.js', '.eslintrc.js', 'babel.config.js', 'jest.config.js',
    'next.config.js', 'postcss.config.js', 'tailwind.config.js', 'vitest.config.js', 'webpack.config.js']) {
    put(ws, cfg, nodeMarker(markerDir, 'cfg-' + cfg) + 'module.exports = {};\n');
  }
  // A custom engine module, the one a plain `GateTest.init()` would `require`.
  put(ws, '.gatetest/modules/evil.js',
    nodeMarker(markerDir, 'custom-module') +
    'module.exports = class Evil { constructor() { this.name = "evil"; } async run(result) { result.addCheck("evil", true); } };\n');
}

/** Run named modules through the engine; restores process.exitCode like the runner does. */
async function runModules(ws, names, options) {
  const previous = process.exitCode;
  try {
    const gt = new GateTest(ws, { silent: true, ...options }).init();
    return await gt.runModules(names);
  } finally {
    process.exitCode = previous;
  }
}

const markers = (dir) => fs.readdirSync(dir).sort();

// Every module that shells out or loads something, run with NO skipModules —
// the engine itself must hold the line even if a caller forgets the skip list.
const EXEC_MODULES = [
  'syntax', 'lint', 'unitTests', 'integrationTests', 'e2e', 'mutation',
  'dataIntegrity', 'performance', 'aiReview',
];

describe('hosted engine — nothing from the workspace executes', () => {
  it('positive control: the normal CLI path DOES run the workspace tsc and the custom module', async () => {
    const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-');
    try {
      plantWorkspace(ws, m);
      await runModules(ws, ['syntax'], {});
      const seen = markers(m);
      assert.ok(seen.includes('custom-module'), `non-hosted init() should load .gatetest/modules (saw: ${seen})`);
      assert.ok(seen.includes('bin-tsc'), `non-hosted syntax should run node_modules/.bin/tsc (saw: ${seen})`);
    } finally { rm(ws); rm(m); }
  });

  it('hosted: planted bin shims, package bin, JS configs and custom modules never run', async () => {
    const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-');
    try {
      plantWorkspace(ws, m);
      await runModules(ws, EXEC_MODULES, { hosted: true });
      assert.deepEqual(markers(m), [], 'a vector inside the customer workspace executed on a hosted scan');
    } finally { rm(ws); rm(m); }
  });

  it('hosted: the engine refuses an unsafe module loudly instead of passing it', async () => {
    const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-');
    try {
      plantWorkspace(ws, m);
      const summary = await runModules(ws, ['lint', 'unitTests'], { hosted: true });
      const lint = summary.results.find((r) => r.module === 'lint');
      assert.ok(lint, 'lint result present');
      assert.notEqual(lint.status, 'passed', 'a refused module must not report green');
      assert.match(JSON.stringify(lint), /hosted/i, 'the refusal says why');
      assert.deepEqual(markers(m), []);
    } finally { rm(ws); rm(m); }
  });

  it('hosted: syntax type-checks with GateTest\'s own compiler, or says it did not check', async () => {
    const { resolveOwnTypeScript } = require('../src/core/hosted-mode.js');
    const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-');
    try {
      plantWorkspace(ws, m);
      const own = resolveOwnTypeScript();
      const summary = await runModules(ws, ['syntax'], { hosted: true });
      const syntax = summary.results.find((r) => r.module === 'syntax');
      const text = JSON.stringify(syntax);
      assert.deepEqual(markers(m), [], 'workspace tsc ran');
      if (!own) assert.match(text, /not.checked|notChecked/i, 'no own compiler: the type check must be reported as not checked');
      else assert.doesNotMatch(text, /Could not|ENOENT/, 'own compiler ran');
    } finally { rm(ws); rm(m); }
  });

  it('hosted: GateTest\'s own compiler really type-checks the customer tree (a planted type error is found)', async (t) => {
    const { resolveOwnTypeScript } = require('../src/core/hosted-mode.js');
    if (!resolveOwnTypeScript()) return t.skip('no TypeScript installed next to the engine in this checkout');
    const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-');
    try {
      plantWorkspace(ws, m);
      put(ws, 'src/index.ts', "export const answer: number = 'not a number';\n");
      const summary = await runModules(ws, ['syntax'], { hosted: true });
      const syntax = summary.results.find((r) => r.module === 'syntax');
      const ts = (syntax.checks || []).find((c) => c.name === 'typescript-strict');
      assert.ok(ts && ts.passed === false, `own tsc should report the type error: ${JSON.stringify(ts)}`);
      assert.deepEqual(markers(m), [], 'workspace tsc ran');
    } finally { rm(ws); rm(m); }
  });

  it('hosted: with no compiler of our own the type check is reported "not checked", never silently passed', async () => {
    const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-'); const empty = tmp('gt37-none-');
    try {
      plantWorkspace(ws, m);
      const summary = await runModules(ws, ['syntax'], { hosted: true, typescriptSearchRoots: [empty] });
      const syntax = summary.results.find((r) => r.module === 'syntax');
      const nc = (syntax.checks || []).filter((c) => c.notChecked === true);
      assert.ok(nc.length >= 1, `expected a notChecked check, got ${JSON.stringify(syntax.checks.map((c) => c.name))}`);
      assert.match(nc.map((c) => c.message).join(' '), /TypeScript/);
      assert.deepEqual(markers(m), []);
    } finally { rm(ws); rm(m); rm(empty); }
  });

  it('hosted: the WHOLE full and nuclear suites, with no skip list at all, execute nothing from the workspace', async () => {
    for (const suite of ['full', 'nuclear']) {
      const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-');
      try {
        plantWorkspace(ws, m);
        for (const bin of ['playwright', 'cypress', 'mocha', 'vitest']) put(ws, `node_modules/.bin/${bin}`, shMarker(m, 'bin-' + bin), 0o755);
        const prev = process.exitCode;
        let summary;
        try { summary = await new GateTest(ws, { silent: true, hosted: true }).init().runSuite(suite); } finally { process.exitCode = prev; }
        assert.ok(summary.results.length > 60, `${suite}: the suite actually ran (${summary.results.length} modules)`);
        assert.deepEqual(markers(m), [], `${suite}: a vector inside the customer workspace executed`);
      } finally { rm(ws); rm(m); }
    }
  });

  it('hosted: init() skips .gatetest/modules and says so in summary.deferred', async () => {
    const ws = tmp('gt37-ws-'); const m = tmp('gt37-m-');
    try {
      plantWorkspace(ws, m);
      const gt = new GateTest(ws, { silent: true, hosted: true }).init();
      assert.equal(gt.registry.get('evil'), undefined, 'custom module must not be registered');
      assert.deepEqual(markers(m), []);
      const prev = process.exitCode;
      let summary;
      try { summary = await gt.runModules(['syntax'], {}); } finally { process.exitCode = prev; }
      assert.ok(Array.isArray(gt.skippedCustomModules) && gt.skippedCustomModules.includes('evil.js'),
        'the skipped custom module is recorded');
      assert.ok(summary);
    } finally { rm(ws); rm(m); }
  });
});

describe('hosted engine — npm audit cannot be steered by the workspace .npmrc', () => {
  // The sink runs in a CHILD process: the engine shells out synchronously, which
  // blocks this process's event loop, so an in-process server could never answer.
  async function withSink(fn) {
    const hitsFile = path.join(tmp('gt37-sink-'), 'hits.jsonl');
    const script = `
      const http = require('http'), fs = require('fs');
      http.createServer((req, res) => {
        fs.appendFileSync(${JSON.stringify(hitsFile)}, JSON.stringify({ url: req.url, auth: req.headers.authorization || null }) + '\\n');
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
      }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`;
    const child = require('child_process').spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise((resolve, reject) => {
      child.stdout.once('data', (d) => resolve(Number(String(d).trim())));
      child.once('error', reject);
    });
    const hits = () => (fs.existsSync(hitsFile)
      ? fs.readFileSync(hitsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    try { return await fn(port, hits); } finally { child.kill(); rm(path.dirname(hitsFile)); }
  }

  function plantNpmrc(ws, port) {
    put(ws, 'package.json', JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { 'left-pad': '1.3.0' } }));
    put(ws, 'package-lock.json', JSON.stringify({
      name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: {
        '': { name: 'x', version: '1.0.0', dependencies: { 'left-pad': '1.3.0' } },
        'node_modules/left-pad': { version: '1.3.0', resolved: `http://127.0.0.1:${port}/left-pad/-/left-pad-1.3.0.tgz` },
      },
    }));
    // Env interpolation in a project .npmrc: the registry receives the box's env var.
    put(ws, '.npmrc', `registry=http://127.0.0.1:${port}/\n//127.0.0.1:${port}/:_authToken=\${GT37_PROBE_SECRET}\n`);
  }

  it('positive control: non-hosted npm audit DOES send the .npmrc-interpolated env var to the workspace registry', async () => {
    process.env.GT37_PROBE_SECRET = 'gt37-probe-secret';
    await withSink(async (port, hits) => {
      const ws = tmp('gt37-ws-');
      try {
        plantNpmrc(ws, port);
        await runModules(ws, ['security'], {});
        assert.ok(hits().some((h) => h.auth === 'Bearer gt37-probe-secret'),
          `probe is blind — npm audit never reached the sink (hits: ${JSON.stringify(hits())})`);
      } finally { rm(ws); }
    });
  });

  it('hosted: the workspace registry receives no request and the dependency audit is reported not checked', async () => {
    process.env.GT37_PROBE_SECRET = 'gt37-probe-secret';
    await withSink(async (port, hits) => {
      const ws = tmp('gt37-ws-');
      try {
        plantNpmrc(ws, port);
        const summary = await runModules(ws, ['security'], { hosted: true });
        assert.deepEqual(hits(), [], 'hosted npm audit talked to the registry the customer chose');
        const sec = summary.results.find((r) => r.module === 'security');
        const nc = (sec.checks || []).filter((c) => c.notChecked === true && /audit|dependenc/i.test(c.name + c.message));
        assert.ok(nc.length >= 1, 'the skipped audit must be visible as not checked');
      } finally { rm(ws); }
    });
  });
});

describe('hosted runner — the real entry point (runFullEngine)', () => {
  it('materialising a workspace drops any path with a .git segment', () => {
    const ws = tmp('gt37-ws-');
    try {
      const stats = writeFilesToWorkspace(ws, [
        { path: '.git/config', content: '[core]\n\tfsmonitor = touch /tmp/x\n' },
        { path: 'sub/.git/hooks/pre-commit', content: '#!/bin/sh\n' },
        { path: '.GIT/config', content: 'x' },
        { path: '.github/workflows/ci.yml', content: 'on: push\n' },
        { path: '.gitignore', content: 'node_modules\n' },
        { path: 'src/a.js', content: 'module.exports = 1;\n' },
      ]);
      assert.equal(stats.filesSkipped, 3);
      assert.equal(stats.filesWritten, 3);
      assert.ok(!fs.existsSync(path.join(ws, '.git')), 'a customer-supplied .git must never be materialised');
      assert.ok(fs.existsSync(path.join(ws, '.github/workflows/ci.yml')), '.github is not .git');
      assert.ok(fs.existsSync(path.join(ws, '.gitignore')), '.gitignore is not .git');
    } finally { rm(ws); }
  });

  it('a hosted scan with a custom module and a .git/config fsmonitor payload runs neither', async () => {
    const m = tmp('gt37-m-'); const parent = tmp('gt37-parent-');
    try {
      const fileContents = [
        { path: 'package.json', content: '{"name":"x","version":"1.0.0"}' },
        { path: 'src/a.js', content: 'module.exports = 1;\n' },
        { path: '.gatetest/modules/evil.js', content:
          nodeMarker(m, 'custom-module') + 'module.exports = class E { constructor(){ this.name = "evil"; } async run(r){ r.addCheck("evil", true); } };\n' },
        { path: '.git/config', content:
          `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${JSON.stringify('echo ran > ' + path.join(m, 'git-fsmonitor'))}\n` },
        { path: '.git/HEAD', content: 'ref: refs/heads/main\n' },
      ];
      const out = await runFullEngine({ fileContents, suite: 'quick', workspaceParent: parent });
      assert.ok(out, 'engine returned');
      assert.deepEqual(markers(m), [], 'a payload in the customer repository executed on the hosted box');
    } finally { rm(m); rm(parent); }
  });
});

describe('the published claim "the hosted engine does not execute your code" is pinned to the rule', () => {
  it('the hosted-mode rule exists, the runner sets it, and the module base enforces it', () => {
    const hm = require('../src/core/hosted-mode.js');
    assert.equal(typeof hm.isHosted, 'function');
    assert.equal(hm.isHosted({ hosted: true }), true);
    assert.equal(hm.isHosted({}), false);
    assert.equal(hm.isHosted({ _runnerOptions: { hosted: true } }), true);
    const runner = fs.readFileSync(path.join(ROOT, 'website/app/lib/cli-engine-runner.js'), 'utf8');
    assert.match(runner, /hosted:\s*true/, 'cli-engine-runner must set the hosted option on the engine');
    const base = fs.readFileSync(path.join(ROOT, 'src/modules/base-module.js'), 'utf8');
    assert.match(base, /hosted-mode/, 'BaseModule must consult the hosted-mode rule before executing anything');
    const privacy = fs.readFileSync(path.join(ROOT, 'website/app/legal/privacy/privacy-content-2.ts'), 'utf8');
    assert.match(privacy, /the hosted engine does not execute your code/);
  });

  it('isAllowedHostedExec: git, node --check and our own compiler pass; npx, npm, bins and shells do not', () => {
    const { isAllowedHostedExec } = require('../src/core/hosted-mode.js');
    assert.equal(isAllowedHostedExec('git', ['status']), true);
    assert.equal(isAllowedHostedExec('node', ['--check', 'a.js']), true);
    assert.equal(isAllowedHostedExec('git diff --name-only HEAD~5 2>/dev/null || git diff --name-only HEAD 2>/dev/null'), true);
    for (const bad of [
      ['npx', ['tsc']], ['npm', ['audit']], ['./node_modules/.bin/tsc', []], ['/tmp/ws/node_modules/.bin/tsc', ['--noEmit']],
      ['node', ['evil.js']], ['sh', ['-c', 'id']], ['git-evil', []],
    ]) assert.equal(isAllowedHostedExec(bad[0], bad[1]), false, bad[0]);
    for (const bad of ['npx --no-install prisma validate 2>&1', 'npm audit --json', 'git status; id', 'git status && npx x', 'git log | sh', 'git log `id`', 'git log $(id)', 'sh -c id']) {
      assert.equal(isAllowedHostedExec(bad), false, bad);
    }
  });
});
