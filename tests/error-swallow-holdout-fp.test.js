'use strict';

// Holdout 2026-11-24 (axios, ky, medusa starter): shapes errorSwallow called a
// blocking swallow that carry their own evidence. Each is paired with the
// nearest real swallow, which must still block.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ErrorSwallow = require('../src/modules/error-swallow');

async function blocking(src, name = 'src/app.ts') {
  const root = makeTempDir('gt-errswallow-holdout-');
  const full = path.join(root, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, src);
  const checks = [];
  await new ErrorSwallow().run({ addCheck(id, passed, meta) { checks.push({ id, passed, ...(meta || {}) }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && c.severity === 'error' && /empty-catch|catch-noop/.test(c.id));
}

describe('errorSwallow holdout: iterator teardown', () => {
  it('quiet: iterator.return().catch(() => {}) while the original error is rethrown', async () => {
    const f = await blocking([
      'export function wrap(iterator, onFinish) {',
      '  try { step(); } catch (err) {',
      '    // close the source without replacing the original error',
      '    iterator.return().catch(() => {});',
      '    onFinish(err);',
      '    throw err;',
      '  }',
      '}',
    ].join('\n'), 'lib/track.js');
    assert.equal(f.length, 0, JSON.stringify(f));
  });
  it('FIRES: order.return().catch(() => {}) (a business return, not an iterator)', async () => {
    const f = await blocking('export async function go(order) {\n  await step();\n  order.return().catch(() => {});\n  record(order);\n}\n');
    assert.equal(f.length, 1, JSON.stringify(f));
  });
});

describe('errorSwallow holdout: void statement spanning lines', () => {
  it('quiet: void p.finally(() => {...}).catch(() => undefined) across lines', async () => {
    const f = await blocking([
      'const race = (promise, ms) => Promise.race([',
      '  promise,',
      '  new Promise((resolve) => {',
      '    const id = setTimeout(() => { resolve(1); }, ms);',
      '    void promise.finally(() => {',
      '      clearTimeout(id);',
      '    }).catch(() => undefined);',
      '  }),',
      ']);',
    ].join('\n'));
    assert.equal(f.length, 0, JSON.stringify(f));
  });
  it('FIRES: the same chain without void, on a payment', async () => {
    const f = await blocking([
      'export function go(card) {',
      '  charge(card).finally(() => {',
      '    done();',
      '  }).catch(() => {});',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1, JSON.stringify(f));
  });
  it('FIRES: a void on an EARLIER statement does not cover a later chain', async () => {
    const f = await blocking([
      'export function go(card) {',
      '  void ping();',
      '  charge(card).then(() => {',
      '    done();',
      '  }).catch(() => {});',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1, JSON.stringify(f));
  });
});

describe('errorSwallow holdout: explicit ESLint no-empty waiver', () => {
  it('quiet: /*eslint no-empty:0*/ above an empty catch', async () => {
    const f = await blocking('export async function go(d) {\n  try {\n    await d.len();\n    /*eslint no-empty:0*/\n  } catch (e) {}\n}\n');
    assert.equal(f.length, 0, JSON.stringify(f));
  });
  it('FIRES: a per-line eslint-disable-next-line no-empty is not the config waiver', async () => {
    const f = await blocking('export async function go(d) {\n  // eslint-disable-next-line no-empty\n  try { await d.len(); } catch (e) {}\n}\n');
    assert.equal(f.length, 1, JSON.stringify(f));
  });
  it('FIRES: a config comment for a different rule', async () => {
    const f = await blocking('/*eslint no-console:0*/\nexport async function go(d) {\n  try { await d.len(); } catch (e) {}\n}\n');
    assert.equal(f.length, 1, JSON.stringify(f));
  });
  it('FIRES: no-empty configured as an error (2) is not a waiver', async () => {
    const f = await blocking('/*eslint no-empty:2*/\nexport async function go(d) {\n  try { await d.len(); } catch (e) {}\n}\n');
    assert.equal(f.length, 1, JSON.stringify(f));
  });
});

describe('errorSwallow holdout: optional enrichment catch', () => {
  const CFG = (tryBody, tail) => [
    'sdk.fetch = async (input, init) => {',
    '  const headers = init?.headers ?? {};',
    '  let localeHeader: Record<string, string | null> | undefined;',
    '  try {',
    tryBody,
    '  } catch {}',
    tail,
    '  return originalFetch(input, { ...init, headers: newHeaders });',
    '};',
  ].join('\n');
  const TAIL = '  const newHeaders = { ...localeHeader, ...headers };';
  it('quiet: header assignment from a getter, read back only through a spread', async () => {
    const f = await blocking(CFG('    localeHeader = await getLocaleHeader();\n    headers["x-locale"] ??= localeHeader["x-locale"];', TAIL));
    assert.equal(f.length, 0, JSON.stringify(f));
  });
  it('FIRES: the try assigns from a payment call', async () => {
    const f = await blocking(CFG('    localeHeader = await chargeCard(input);', TAIL));
    assert.equal(f.length, 1, JSON.stringify(f));
  });
  it('FIRES: the variable is read unguarded after the catch', async () => {
    const f = await blocking(CFG('    localeHeader = await getLocaleHeader();', '  const loc = localeHeader.locale;'));
    assert.equal(f.length, 1, JSON.stringify(f));
  });
  it('FIRES: a swallowed write is not an enrichment', async () => {
    const f = await blocking('export async function go(db, row) {\n  try {\n    await db.insert(row);\n  } catch {}\n}\n');
    assert.equal(f.length, 1, JSON.stringify(f));
  });
  it('FIRES: swallowed `.catch(() => {})` around an auth call', async () => {
    const f = await blocking('export async function go(u) {\n  await verifyLogin(u).catch(() => {});\n  next();\n}\n');
    assert.equal(f.length, 1, JSON.stringify(f));
  });
});
