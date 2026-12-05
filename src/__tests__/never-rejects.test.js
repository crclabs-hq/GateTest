import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  bodyNeverRejects,
  createNeverRejects,
  importedNames,
  neverRejectingNames,
} from '../core/never-rejects.js';

describe('bodyNeverRejects', () => {
  test('returns true for a single try/catch with non-throwing catch', () => {
    expect(
      bodyNeverRejects(' try { await db.insert(row); } catch (err) { console.error(err); } ')
    ).toBe(true);
    expect(bodyNeverRejects('try { await ping(); } catch { return null; }')).toBe(true);
    expect(bodyNeverRejects('try {} catch {}')).toBe(true);
    expect(
      bodyNeverRejects('try { await work(); } catch (err: unknown) { log(err); }')
    ).toBe(true);
  });

  test('returns true when try returns an awaited call or plain value', () => {
    expect(
      bodyNeverRejects('try { return await fetchData(); } catch (e) { return fallback; }')
    ).toBe(true);
    expect(
      bodyNeverRejects('try { const res = await query(); return res.rows; } catch (e) { return []; }')
    ).toBe(true);
    expect(
      bodyNeverRejects('try { if (ok) { return 1; } await save({ a: 1 }); } catch (e) { if (e) { log(e); } }')
    ).toBe(true);
  });

  test('does not confuse identifiers containing throw as a substring with a throw statement', () => {
    expect(
      bodyNeverRejects('try { await work(); } catch (err) { const thrown = err; log(thrown); }')
    ).toBe(true);
  });

  test('returns false when code appears before try or after catch, including finally', () => {
    expect(bodyNeverRejects('')).toBe(false);
    expect(bodyNeverRejects('const x = 1; try { await a(); } catch (e) {}')).toBe(false);
    expect(bodyNeverRejects('try { await a(); } catch (e) {} cleanup();')).toBe(false);
    expect(
      bodyNeverRejects('try { await a(); } catch (e) { log(e); } finally { cleanup(); }')
    ).toBe(false);
    expect(bodyNeverRejects('try { await a(); } finally { cleanup(); }')).toBe(false);
  });

  test('returns false when catch rethrows or returns Promise.reject', () => {
    expect(bodyNeverRejects('try { await a(); } catch (err) { throw err; }')).toBe(false);
    expect(bodyNeverRejects('try { await a(); } catch { throw new Error(); }')).toBe(false);
    expect(bodyNeverRejects('try { await a(); } catch (e) { return Promise.reject(e); }')).toBe(false);
    expect(bodyNeverRejects('try { await a(); } catch (e) { return Promise . reject(e); }')).toBe(false);
  });

  test('returns false when try returns an un-awaited call that can escape the try block', () => {
    expect(bodyNeverRejects('try { return fetchUser(); } catch (e) {}')).toBe(false);
    expect(bodyNeverRejects('try { return db.query().then(fn); } catch (e) {}')).toBe(false);
    expect(bodyNeverRejects('try { return getFn()(); } catch (e) {}')).toBe(false);
    expect(bodyNeverRejects('try { return handlers[0](); } catch (e) {}')).toBe(false);
    expect(bodyNeverRejects('try { return ok ? run() : null; } catch (e) {}')).toBe(false);
  });

  test('returns false for non-try identifiers and unbalanced braces', () => {
    expect(bodyNeverRejects('trySomething(); try {} catch {}')).toBe(false);
    expect(bodyNeverRejects('try')).toBe(false);
    expect(bodyNeverRejects('try { await a();')).toBe(false);
    expect(bodyNeverRejects('try { await a(); } catch (e) { log(e);')).toBe(false);
  });
});

describe('neverRejectingNames', () => {
  test('finds safe async function declarations, async generators, and TS-annotated functions', () => {
    const src = [
      'async function audit(opts) { try { await db.insert(opts); } catch (e) { log(e); } }',
      'export async function notify(id: string): Promise<void> { try { await send(id); } catch {} }',
      'async function save(cb = () => {}) { try { await cb(); } catch {} }',
      'async function* stream() { try { yield await next(); } catch {} }',
    ].join('\n');

    const names = neverRejectingNames(src);
    expect(names.has('audit')).toBe(true);
    expect(names.has('notify')).toBe(true);
    expect(names.has('save')).toBe(true);
    expect(names.has('stream')).toBe(true);
    expect(names.size).toBe(4);
  });

  test('finds safe async arrow functions across const, let, var, single param, and TS annotations', () => {
    const src = [
      'const audit = async (opts) => { try { await db.insert(opts); } catch (e) {} };',
      'const ping = async id => { try { await fetch(id); } catch {} };',
      'let reset = async () => { try { await clear(); } catch {} };',
      'var flush = async () => { try { await drain(); } catch {} };',
      'const typed: Handler = async (x: number): Promise<boolean> => { try { await run(x); return true; } catch { return false; } };',
    ].join('\n');

    const names = neverRejectingNames(src);
    expect([...names].sort()).toEqual(['audit', 'flush', 'ping', 'reset', 'typed']);
  });

  test('excludes non-async, expression-body, unsafe, finally-bearing, and malformed functions', () => {
    const src = [
      'function syncFn() { try { return getPromise(); } catch {} }',
      'const syncArrow = () => { try { work(); } catch {} };',
      'const exprArrow = async () => db.query();',
      'async function rethrows() { try { await a(); } catch (e) { throw e; } }',
      'async function leaks() { try { return fetchIt(); } catch {} }',
      'async function withFinally() { try { await a(); } catch {} finally { close(); } }',
      'async function preamble() { prep(); try { await a(); } catch {} }',
      'async function unclosed() { try { await a(); } catch {}',
      'async function safeOne() { try { await a(); } catch {} }',
    ].join('\n');

    const names = neverRejectingNames(src);
    expect([...names]).toEqual(['safeOne']);
  });
});

describe('importedNames', () => {
  test('parses named, aliased, default+named, multiline, and type imports', () => {
    const raw = [
      "import { audit, notify as send } from '../lib/notify';",
      'import DefaultVal, { resetIfCycleExpired } from "./cycle";',
      'import {',
      '  type Config,',
      '  alpha,',
      '  beta as b,',
      "} from '../utils';",
      "import type { Shape } from './types';",
      "import { readFile } from 'fs/promises';",
    ].join('\n');

    const map = importedNames(raw);
    expect(map.get('audit')).toEqual({ name: 'audit', spec: '../lib/notify' });
    expect(map.get('send')).toEqual({ name: 'notify', spec: '../lib/notify' });
    expect(map.get('resetIfCycleExpired')).toEqual({ name: 'resetIfCycleExpired', spec: './cycle' });
    expect(map.has('DefaultVal')).toBe(false);
    expect(map.get('Config')).toEqual({ name: 'Config', spec: '../utils' });
    expect(map.get('alpha')).toEqual({ name: 'alpha', spec: '../utils' });
    expect(map.get('b')).toEqual({ name: 'beta', spec: '../utils' });
    expect(map.get('Shape')).toEqual({ name: 'Shape', spec: './types' });
    expect(map.get('readFile')).toEqual({ name: 'readFile', spec: 'fs/promises' });
  });

  test('ignores default-only and namespace imports', () => {
    const raw = [
      "import * as ns from './ns';",
      "import def from './def';",
      "import './side-effect';",
    ].join('\n');

    expect(importedNames(raw).size).toBe(0);
  });
});

describe('createNeverRejects', () => {
  const tempDirs = [];

  function makeTempDir() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'never-rejects-')));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  test('resolves local and relative imported functions including aliases and masked strings/comments', () => {
    const dir = makeTempDir();
    const notifyPath = path.join(dir, 'notify.js');
    const callerPath = path.join(dir, 'caller.js');

    fs.writeFileSync(
      notifyPath,
      [
        'export async function audit(opts) {',
        '  try {',
        '    await record(opts);',
        '  } catch (err) {',
        '    // do not throw here',
        '    console.error("[audit] failed {no throw}", err);',
        '  }',
        '}',
        'export const notify = async (id) => { try { await send(id); } catch {} };',
        'export async function mayFail() { try { await send(); } catch (e) { throw e; } }',
      ].join('\n'),
      'utf8'
    );

    const callerRaw = [
      "import { audit, notify as sendNotice, mayFail, missing } from './notify';",
      "import { externalAudit } from 'external-pkg';",
      "import { ghost } from './does-not-exist';",
      'async function localSafe() { try { await ping(); } catch {} }',
      'async function localUnsafe() { try { await ping(); } catch {} finally { done(); } }',
    ].join('\n');
    fs.writeFileSync(callerPath, callerRaw, 'utf8');

    const neverRejects = createNeverRejects();

    expect(neverRejects(callerPath, callerRaw, 'localSafe')).toBe(true);
    expect(neverRejects(callerPath, callerRaw, 'localUnsafe')).toBe(false);
    expect(neverRejects(callerPath, callerRaw, 'audit')).toBe(true);
    expect(neverRejects(callerPath, callerRaw, 'sendNotice')).toBe(true);
    expect(neverRejects(callerPath, callerRaw, 'mayFail')).toBe(false);
    expect(neverRejects(callerPath, callerRaw, 'missing')).toBe(false);
    expect(neverRejects(callerPath, callerRaw, 'externalAudit')).toBe(false);
    expect(neverRejects(callerPath, callerRaw, 'ghost')).toBe(false);
    expect(neverRejects(callerPath, callerRaw, 'undeclared')).toBe(false);
  });

  test('returns false cleanly when caller file is unreadable', () => {
    const dir = makeTempDir();
    const missingCaller = path.join(dir, 'nonexistent.js');
    const neverRejects = createNeverRejects();

    expect(neverRejects(missingCaller, 'audit();', 'audit')).toBe(false);
  });

  test('caches parsed file results per resolver instance', () => {
    const dir = makeTempDir();
    const libPath = path.join(dir, 'lib.js');
    const callerPath = path.join(dir, 'caller.js');

    fs.writeFileSync(
      libPath,
      'export async function audit() { try { await write(); } catch {} }\n',
      'utf8'
    );
    const callerRaw = "import { audit } from './lib';\naudit();\n";
    fs.writeFileSync(callerPath, callerRaw, 'utf8');

    const cachedResolver = createNeverRejects();
    expect(cachedResolver(callerPath, callerRaw, 'audit')).toBe(true);

    fs.writeFileSync(
      libPath,
      'export async function audit() { try { await write(); } catch (e) { throw e; } }\n',
      'utf8'
    );

    expect(cachedResolver(callerPath, callerRaw, 'audit')).toBe(true);
    expect(createNeverRejects()(callerPath, callerRaw, 'audit')).toBe(false);
  });
});
