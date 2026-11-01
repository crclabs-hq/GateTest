'use strict';
/**
 * compat:bun-fetch-hidden-deadline — a long Bun `fetch` cut short at 300 s.
 *
 * Bun's fetch throws "The operation timed out." once 300 s pass with no byte
 * from the server, whatever signal is passed (an idle limit); only
 * `timeout: false` opts out. Measured on Bun 1.3.14: silent for 330 s fails at
 * 300.002 s, a byte every 10 s completes at 330.025 s, and `timeout: false`
 * returns the silent call at 330.001 s. The first two
 * FIRES cases are the exact shapes from Gluecron main before its fix (the
 * Incus transport that turned the golden image build RED on 2026-11-01, and
 * the broker's Docker call); the third is Tallrig's admin deploy proxy. Each
 * QUIET case is an idiom the rule must leave alone, so silence has a
 * positive control.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { findHiddenDeadlines, manifestRunsOnBun, constantMs } = require('../src/core/bun-fetch-deadline');
const CompatibilityModule = require('../src/modules/compatibility');

const hits = (src) => findHiddenDeadlines(src);

describe('bun fetch hidden deadline: FIRES', () => {
  it('the Incus transport as it was: a unix call behind `as`, no opt-out', () => {
    const src = [
      'export const t = async (method: string, path: string, body?: unknown) => {',
      '  const res = await fetch(`http://incus${path}`, {',
      '    method,',
      '    unix: "/var/lib/incus/unix.socket",',
      '    headers: body === undefined ? undefined : { "content-type": "application/json" },',
      '    body: body === undefined ? undefined : JSON.stringify(body),',
      '  } as RequestInit & { unix: string });',
      '  return res;',
      '};',
    ].join('\n');
    assert.deepStrictEqual(hits(src), [{ line: 2, kind: 'unix', ms: null }]);
  });

  it('the broker as it was: a signal of its own and a conditional spread that does not opt out', () => {
    const src = [
      'export async function docker(path: string, init: { body?: unknown; timeoutMs?: number } = {}) {',
      '  const controller = new AbortController();',
      '  setTimeout(() => controller.abort(), init.timeoutMs ?? 30_000);',
      '  return await fetch(`http://localhost/v1.41${path}`, {',
      '    unix: "/var/run/docker.sock",',
      '    signal: controller.signal,',
      '    ...(init.body === undefined ? {} : { headers: {}, body: JSON.stringify(init.body) }),',
      '  } as RequestInit);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(hits(src), [{ line: 4, kind: 'unix', ms: null }]);
  });

  it('Tallrig admin-deploy as it was: a literal 10-minute deadline that never applies', () => {
    const src = [
      'const res = await fetch(`${AGENT_URL}/deploy`, {',
      '  method: "POST",',
      '  headers: agentHeaders(),',
      '  signal: AbortSignal.timeout(600_000), // 10-min max for build',
      '});',
    ].join('\n');
    assert.deepStrictEqual(hits(src), [{ line: 1, kind: 'deadline', ms: 600000 }]);
  });

  it('a deadline written as arithmetic, and through globalThis.fetch', () => {
    assert.deepStrictEqual(
      hits('globalThis.fetch(u, { signal: AbortSignal.timeout(30 * 60 * 1000) });'),
      [{ line: 1, kind: 'deadline', ms: 1800000 }],
    );
  });

  it('a conditional spread where only one branch opts out', () => {
    assert.strictEqual(hits('fetch(u, { unix: s, ...(long ? NO_FETCH_TIMEOUT : {}) });').length, 1);
  });

  it('`<RequestInit>{ ... }` and parenthesised inits are read as the literal they are', () => {
    assert.strictEqual(hits('fetch(u, <RequestInit>{ signal: AbortSignal.timeout(900_000) });').length, 1);
    assert.strictEqual(hits('fetch(u, ({ unix: s } satisfies object));').length, 1);
  });
});

describe('bun fetch hidden deadline: QUIET', () => {
  it('with fetchDeadline spread in, under a cast', () => {
    assert.deepStrictEqual(hits('fetch(`http://incus${p}`, { unix: "/s", ...fetchDeadline(930_000) } as RequestInit);'), []);
    assert.deepStrictEqual(hits('fetch(u, { ...lib.fetchDeadline(600_000), method: "POST" });'), []);
  });

  it('with NO_FETCH_TIMEOUT spread in, or timeout: false written out', () => {
    assert.deepStrictEqual(hits('fetch(u, { unix: "/s", ...NO_FETCH_TIMEOUT });'), []);
    assert.deepStrictEqual(hits('fetch(u, { unix: "/s", timeout: false, signal: s } as RequestInit);'), []);
    assert.deepStrictEqual(hits('fetch(u, { timeout: false, signal: AbortSignal.timeout(900_000) });'), []);
  });

  it('a conditional spread whose every branch opts out', () => {
    assert.deepStrictEqual(hits('fetch(u, { unix: s, ...(a ? NO_FETCH_TIMEOUT : { timeout: false }) });'), []);
  });

  it("when a caller's init is spread in (it may carry the opt-out), or the init is a variable", () => {
    assert.deepStrictEqual(hits('fetch(u, { unix: "/s", ...init } as RequestInit);'), []);
    assert.deepStrictEqual(hits('fetch(u, init);'), []);
    assert.deepStrictEqual(hits('fetch(u);'), []);
  });

  it('an ordinary short call over TCP, and a deadline of exactly 300 s', () => {
    assert.deepStrictEqual(hits('fetch(u, { signal: AbortSignal.timeout(5_000) });'), []);
    assert.deepStrictEqual(hits('fetch(u, { signal: AbortSignal.timeout(300_000) });'), []);
  });

  it('a computed deadline is not guessed at', () => {
    assert.deepStrictEqual(hits('fetch(u, { signal: AbortSignal.timeout(timeoutMs) });'), []);
  });

  it('browser code shipped inside a template literal, and prose about fetch', () => {
    const src = [
      'export const page = `<script>',
      "  fetch('/x', { signal: AbortSignal.timeout(900000) });",
      '</script>`;',
      '// fetch(u, { unix: "/s" }) keeps the hidden deadline',
      'const help = "fetch(u, { unix: s })";',
    ].join('\n');
    assert.deepStrictEqual(hits(src), []);
  });

  it('a `fetch(req) {` handler is a definition, not a call', () => {
    const src = 'Bun.serve({ unix: sock, async fetch(req, server) { return new Response("ok"); } });';
    assert.deepStrictEqual(hits(src), []);
  });

  it('the `// bun-timeout-ok` marker, on the call line or the line above', () => {
    assert.deepStrictEqual(hits('fetch(u, { unix: s }); // bun-timeout-ok: a /_ping'), []);
    assert.deepStrictEqual(hits('// bun-timeout-ok: a 2 s /version probe\nfetch(u, { unix: s });'), []);
  });
});

describe('constantMs', () => {
  it('reads literals and literal arithmetic, nothing else', () => {
    assert.strictEqual(constantMs('600_000'), 600000);
    assert.strictEqual(constantMs('(5 + 5) * 60_000'), 600000);
    assert.strictEqual(constantMs('MS'), null);
    assert.strictEqual(constantMs('10 * MIN'), null);
  });
});

describe('manifestRunsOnBun', () => {
  const none = () => false;
  it('reads the manifest and the lockfile beside it', () => {
    assert.strictEqual(manifestRunsOnBun({ dir: '', json: { packageManager: 'bun@1.3.14' } }, none), true);
    assert.strictEqual(manifestRunsOnBun({ dir: '', json: { scripts: { start: 'bun src/index.ts' } } }, none), true);
    assert.strictEqual(manifestRunsOnBun({ dir: '', json: { devDependencies: { '@types/bun': '^1.2.0' } } }, none), true);
    assert.strictEqual(manifestRunsOnBun({ dir: 'apps/api', json: {} }, (f) => f === 'apps/api/bun.lock'), true);
  });
  it('a Node package is not Bun', () => {
    assert.strictEqual(manifestRunsOnBun({ dir: '', json: { scripts: { start: 'node index.js', bundle: 'bunyan-cli' } } }, none), false);
    assert.strictEqual(manifestRunsOnBun(null, none), false);
  });
});

describe('CompatibilityModule: compat:bun-fetch-hidden-deadline', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bun-fetch-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function write(rel, body) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body));
  }
  async function findings() {
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new CompatibilityModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => c.name.startsWith('compat:bun-fetch-hidden-deadline:') && !c.passed);
  }
  const LONG = 'export const f = (u: string) => fetch(u, { signal: AbortSignal.timeout(900_000) });\n';
  const UNIX = 'export const f = (u: string) => fetch(u, { unix: "/var/run/docker.sock" } as RequestInit);\n';

  it('a Bun package: the literal deadline is an error, the unix call a warning', async () => {
    write('package.json', { name: 'a', packageManager: 'bun@1.3.14', engines: { node: '>=22' } });
    write('src/long.ts', LONG);
    write('src/unix.ts', UNIX);
    const found = (await findings()).map((c) => [c.name, c.severity, c.line]).sort();
    assert.deepStrictEqual(found, [
      ['compat:bun-fetch-hidden-deadline:src/long.ts:1', 'error', 1],
      ['compat:bun-fetch-hidden-deadline:src/unix.ts:1', 'warning', 1],
    ]);
  });

  it('a nested Bun workspace is judged by the manifest that owns the file', async () => {
    write('package.json', { name: 'root', engines: { node: '>=22' } });
    write('services/agent/package.json', { name: 'agent', scripts: { start: 'bun run src/index.ts' } });
    write('services/agent/src/long.ts', LONG);
    write('web/src/long.ts', LONG);
    assert.deepStrictEqual((await findings()).map((c) => c.name), ['compat:bun-fetch-hidden-deadline:services/agent/src/long.ts:1']);
  });

  it('a Node package: a long literal deadline is not a Bun question, a unix call still is', async () => {
    write('package.json', { name: 'n', engines: { node: '>=22' }, scripts: { start: 'node index.js' } });
    write('src/long.ts', LONG);
    write('src/unix.ts', UNIX);
    assert.deepStrictEqual((await findings()).map((c) => c.name), ['compat:bun-fetch-hidden-deadline:src/unix.ts:1']);
  });

  it('test files and browser-shipped components stay quiet', async () => {
    write('package.json', { name: 'a', packageManager: 'bun@1.3.14', engines: { node: '>=22' } });
    write('src/long.test.ts', LONG);
    write('src/Panel.tsx', LONG);
    assert.deepStrictEqual(await findings(), []);
  });
});
