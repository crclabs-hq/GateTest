'use strict';
/**
 * GT-3.4: the admin gate is async (a session can be revoked in Postgres), and
 * a call that forgets its `await` is the worst failure: the Promise is truthy,
 * so `if (refused) return refused` refuses every request. Each async gate
 * function has its own *Async name, so tsc rejects a stale sync call; this test
 * closes the remaining hole, a call to the new name with no `await` in front.
 *
 * Control pair: a fixture with a bare call must be flagged; the same call with
 * `await` must not.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'website', 'app');
const GATE_NAMES = [
  'requireAdminRouteAsync', 'adminLoginOfAsync', 'isAdminRouteRequestAsync', 'requireAdminAsync',
  'actorOfAsync', 'adminCredentialKindAsync', 'isAdminRequestSameOriginAsync', 'isAdminRequestAsync',
  'resolveFullReportAccess', 'resolveFullReportAccessState', 'checkFullReportAccessState',
];
const CALL = new RegExp(`(?<!await )(?<!function )(?<![\\w.])(?:${GATE_NAMES.join('|')})\\(`, 'g');

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/[^\n]*/g, '$1');

/** Lines (1-based) holding a gate call with no `await` directly before it. */
function unawaited(src) {
  const clean = stripComments(src);
  const out = [];
  for (const m of clean.matchAll(CALL)) out.push(clean.slice(0, m.index).split('\n').length);
  return out;
}

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  if (e.name === 'node_modules' || e.name === '.next') return [];
  return e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)];
});

describe('every admin gate call is awaited', () => {
  it('planted control: a bare call is flagged, the awaited call is not', () => {
    assert.deepEqual(unawaited('const refused = requireAdminRouteAsync(req);\nif (refused) return refused;'), [1]);
    assert.deepEqual(unawaited('const who = actorOfAsync(req);'), [1]);
    assert.deepEqual(unawaited('const refused = await requireAdminRouteAsync(req);'), []);
    assert.deepEqual(unawaited('if (!await isAdminRequestAsync(req)) return;'), []);
    assert.deepEqual(unawaited('export async function requireAdminAsync(req) {}'), []);
    assert.deepEqual(unawaited('// requireAdminRouteAsync(req) is the gate'), []);
  });

  it('the scan sees the gate calls it is meant to guard (not vacuous)', () => {
    const all = walk(APP).filter((f) => /\.(ts|tsx|js)$/.test(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const calls = (all.match(new RegExp(`await (?:${GATE_NAMES.join('|')})\\(`, 'g')) || []).length;
    assert.ok(calls > 50, `expected the awaited gate calls to be found, saw ${calls}`);
  });

  it('no file under website/app calls a gate function without await', () => {
    const bad = [];
    for (const f of walk(APP).filter((x) => /\.(ts|tsx|js)$/.test(x))) {
      for (const line of unawaited(fs.readFileSync(f, 'utf8'))) bad.push(`${path.relative(APP, f)}:${line}`);
    }
    assert.deepEqual(bad, []);
  });
});
