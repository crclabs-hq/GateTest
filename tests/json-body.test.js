'use strict';

/** The shared JSON-body reader: plain object or 400, and a byte bound (413) before and during the read. */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { readJsonBody, readJsonObject, MAX_JSON_BODY_BYTES } = require('../website/app/lib/json-body');
const { loadTsRoute } = require('./helpers/load-ts-route');

/** A request whose body is a stream of `chunks`; `touched` says whether anything was read. */
function streamReq(chunks, headers = {}) {
  const state = { touched: false, cancelled: false };
  let i = 0;
  const body = {
    getReader() {
      state.touched = true;
      return {
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }),
        cancel: async () => { state.cancelled = true; },
      };
    },
  };
  return { req: { body, headers: new Headers(headers) }, state };
}
const bytes = (n, ch = 0x20) => new Uint8Array(n).fill(ch);
const text = (s) => new TextEncoder().encode(s);

describe('readJsonBody', () => {
  it('a Content-Length over the cap is a 413 and the stream is never read', async () => {
    const { req, state } = streamReq([text('{}')], { 'content-length': String(MAX_JSON_BODY_BYTES + 1) });
    const r = await readJsonBody(req);
    assert.deepStrictEqual([r.ok, r.status], [false, 413]);
    assert.strictEqual(state.touched, false);
  });
  it('a lying or absent header cannot make it buffer past the cap: capped read, 413, stream cancelled', async () => {
    const big = [bytes(600 * 1024), bytes(600 * 1024)];
    for (const headers of [{}, { 'content-length': '10' }]) {
      const { req, state } = streamReq(big, headers);
      const r = await readJsonBody(req);
      assert.deepStrictEqual([r.ok, r.status], [false, 413], JSON.stringify(headers));
      assert.strictEqual(state.cancelled, true);
    }
  });
  it('control: a small body parses; exactly the cap passes; one byte over does not', async () => {
    const ok = await readJsonBody(streamReq([text('{"a":1}')]).req);
    assert.deepStrictEqual(ok, { ok: true, body: { a: 1 } });
    const pad = (n) => { const head = text('{"p":"'), tail = text('"}'); return [head, bytes(n - head.length - tail.length, 0x61), tail]; };
    assert.strictEqual((await readJsonBody(streamReq(pad(MAX_JSON_BODY_BYTES)).req)).ok, true);
    assert.strictEqual((await readJsonBody(streamReq(pad(MAX_JSON_BODY_BYTES + 1)).req)).status, 413);
  });
  it('null, an array, a primitive and broken JSON are 400, not 413', async () => {
    for (const raw of ['null', '[]', '5', '"x"', '{oops']) {
      const r = await readJsonBody(streamReq([text(raw)]).req);
      assert.deepStrictEqual([r.ok, r.status], [false, 400], raw);
    }
  });
  it('a request with no stream falls back to req.json(); readJsonObject keeps the object-or-null shape', async () => {
    assert.deepStrictEqual(await readJsonObject({ json: async () => ({ x: 1 }), headers: new Headers() }), { x: 1 });
    assert.strictEqual(await readJsonObject({ json: async () => null, headers: new Headers() }), null);
    assert.strictEqual(await readJsonObject({ json: async () => { throw new Error('bad'); }, headers: new Headers() }), null);
  });
  it('a caller that really takes more passes its own bound', async () => {
    const { req } = streamReq([bytes(2000)], {});
    assert.strictEqual((await readJsonBody(req, { maxBytes: 1000 })).status, 413);
  });
});

describe('routes surface the 413', () => {
  const res = (body, init = {}) => ({ status: init.status || 200, body });
  it('memory POST with an oversized Content-Length is 413 before any store work', async () => {
    let stored = false;
    const route = loadTsRoute('app/api/memory/route.ts', {
      'next/server': { NextResponse: { json: res }, NextRequest: class {} },
      '@/app/lib/json-body': require('../website/app/lib/json-body'),
      '@/app/lib/api-key': {
        authenticateApiKey: async () => ({ ok: true, key: { id: 'k', customer_email: 'a@b.c', tier_allowed: 'scan_fix' } }),
        checkRateLimit: async () => null, recordApiCall: async () => {},
      },
      '@/app/lib/customer-memory': {
        ensureMemoryTable: async () => {}, tierAllowed: () => true,
        validateScope: (v) => ({ ok: true, value: v }), validateKey: (v) => ({ ok: true, value: v }), validateValue: (v) => ({ ok: true, value: v }),
        setValue: async () => { stored = true; }, getValue: async () => null, listKeys: async () => [], deleteValue: async () => true,
      },
    });
    const { req } = streamReq([text('{}')], { 'content-length': String(MAX_JSON_BODY_BYTES + 1) });
    const r = await route.POST(req);
    assert.strictEqual(r.status, 413);
    assert.strictEqual(stored, false);
  });
  it('scan/recommend: oversized is 413 and nothing is resolved', async () => {
    let resolved = 0;
    const route = loadTsRoute('app/api/scan/recommend/route.ts', {
      'next/server': { NextResponse: { json: res }, NextRequest: class {} },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async () => { resolved++; return { ok: false }; } },
      '@/app/lib/url-stack-detector': {},
    });
    const { req } = streamReq([bytes(10)], { 'content-length': String(MAX_JSON_BODY_BYTES * 2) });
    const r = await route.POST(req);
    assert.strictEqual(r.status, 413);
    assert.strictEqual(resolved, 0);
  });
});
