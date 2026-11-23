'use strict';

// error-detail-leak: a shape a private platform's full scan (2026-11-23)
// raised that is not a leak. `rows.map((e) => ({ message: e.message }))` — `e`
// is a row the code holds (a visitor's enquiry), not the caught error. The
// controls that must still fire sit beside it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { errorDetailLeak } = require('../src/core/disclosure-rules');

const lines = (a) => a.join('\n').split('\n');
const fire = (path, a) => errorDetailLeak(path, lines(a)).length;

describe('error-detail-leak: a row bound by an arrow parameter is not a caught error', () => {
  it('quiet: `kept.map((e) => ({ message: e.message }))` inside a try with a log-only catch', () => {
    assert.equal(fire('src/app/api/enquiries/route.ts', [
      'export async function GET() {',
      '  try {',
      '    const kept = await inbox();',
      '    const out = kept.map((e) => ({ id: e.id, message: e.message }));',
      '    return Response.json({ ok: true, out });',
      '  } catch (err) {',
      '    console.error("[sites] inbox", err instanceof Error ? err.message : err);',
      '    return Response.json({ ok: false, message: "Could not load just now." }, { status: 503 });',
      '  }',
      '}',
    ]), 0);
  });
  it('quiet: `for (const e of rows)` and `e => …` bind a row too', () => {
    assert.equal(fire('src/a.ts', ['for (const e of rows) {', '  res.json({ message: e.message });', '}']), 0);
    assert.equal(fire('src/b.ts', ['rows.forEach(e => res.json({ message: e.message }));']), 0);
  });
  it('control: a real caught error message in a JSON response fires', () => {
    assert.equal(fire('src/app/api/x/route.ts', [
      'try { await go(); } catch (err) {',
      '  return Response.json({ ok: false, message: err.message }, { status: 500 });',
      '}',
    ]), 1);
  });
  it('control: an arrow parameter that is a promise rejection handler is still a caught error', () => {
    assert.equal(fire('src/app/api/y/route.ts', [
      'await go().catch((e) => res.json({ message: e.message }));',
    ]), 1);
  });
  it('control: `catch (e)` AFTER an unrelated arrow in the window binds e again', () => {
    assert.equal(fire('src/app/api/z/route.ts', [
      'const ids = rows.map((e) => e.id);',
      'try { await go(); } catch (e) {',
      '  return Response.json({ message: e.message }, { status: 500 });',
      '}',
    ]), 1);
  });
});
