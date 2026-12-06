'use strict';
// Control-pair tests for [GT-F.148]: AST analyzer for unbounded request bodies (`src/core/unbounded-request-body.js`).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { RULE_ID, analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');

describe('[GT-F.148] unbounded request body AST analyzer (control pairs)', () => {
  it('POSITIVE 1: Next.js App Router POST with await req.json() and no cap fires', () => {
    const src = 'export async function POST(req) {\n  const data = await req.json();\n  return Response.json({ ok: true, data });\n}';
    const res = analyzeUnboundedRequestBody(src, { filePath: 'app/api/submit/route.js' });
    assert.deepEqual([res.status, res.checked, res.unparsed, res.findings.length], ['found', true, false, 1]);
    const f = res.findings[0];
    assert.deepEqual([f.ruleId, f.severity, f.standing, f.method, f.call, f.line], [RULE_ID, 'warning', 'advisory', 'POST', 'req.json()', 2]);
    assert.match(f.suggestion, /413/);
  });

  it('POSITIVE 1b: TypeScript Next.js route handler fires with exact line number', () => {
    const res = analyzeUnboundedRequestBody('import { NextRequest, NextResponse } from "next/server";\nexport async function POST(req: NextRequest): Promise<NextResponse> {\n  const body: Record<string, unknown> = await req.json();\n  return NextResponse.json({ ok: true, body });\n}', { filePath: 'app/api/notify/route.ts' });
    assert.deepEqual([res.status, res.findings.length, res.findings[0].line, res.findings[0].call], ['found', 1, 3, 'req.json()']);
  });

  it('POSITIVE 2: PUT request.text() and PATCH req.arrayBuffer() with no cap fire', () => {
    const src = 'export async function PUT(request) { const txt = await request.text(); return new Response(txt); }\nexport async function PATCH(req) {\n  const buf = await req.arrayBuffer();\n  return new Response(null, { status: buf.byteLength ? 200 : 204 });\n}';
    const res = analyzeUnboundedRequestBody(src);
    assert.equal(res.status, 'found');
    assert.deepEqual(res.findings.map((f) => [f.method, f.call, f.line]), [['PUT', 'request.text()', 1], ['PATCH', 'req.arrayBuffer()', 3]]);
  });

  it('POSITIVE 2b: content-length check AFTER req.json() still fires', () => {
    const res = analyzeUnboundedRequestBody('export async function POST(req) {\n  const data = await req.json();\n  const len = Number(req.headers.get("content-length") || 0);\n  if (len > 65536) return new Response("Too large", { status: 413 });\n  return Response.json(data);\n}');
    assert.deepEqual([res.status, res.findings.length, res.findings[0].line], ['found', 1, 2]);
  });

  it('POSITIVE 3 + QUIET PAIR: req.on("data") without byte cap fires; bounded stream stays quiet', () => {
    const unsafe = 'app.post("/upload", (req, res) => {\n  const chunks = [];\n  req.on("data", (chunk) => chunks.push(chunk));\n  req.on("end", () => res.json({ count: chunks.length }));\n});';
    const safe = 'app.post("/upload", (req, res) => { const chunks = []; let totalBytes = 0; req.on("data", (chunk) => { totalBytes += chunk.length; if (totalBytes > 65536) { req.destroy(); res.status(413).end(); return; } chunks.push(chunk); }); });';
    const bad = analyzeUnboundedRequestBody(unsafe);
    assert.deepEqual([bad.status, bad.findings[0].call], ['found', "req.on('data', ...)"]);
    assert.deepEqual([analyzeUnboundedRequestBody(safe).status, analyzeUnboundedRequestBody(safe).findings.length], ['clean', 0]);
  });

  it('QUIET 1: Next.js POST checking content-length > MAX_BODY_BYTES returning 413 before req.text() stays quiet', () => {
    const src = 'const MAX_BODY_BYTES = 65536;\nexport async function POST(req) { const cl = Number(req.headers.get("content-length") || 0); if (cl > MAX_BODY_BYTES) return new Response("Payload Too Large", { status: 413 }); const raw = await req.text(); return Response.json({ bytes: raw.length }); }';
    assert.deepEqual([analyzeUnboundedRequestBody(src).status, analyzeUnboundedRequestBody(src).findings.length], ['clean', 0]);
  });

  it('QUIET 2: Next.js POST via readBoundedBody(req, 65536) or req.body.getReader() 64 KB cap stays quiet', () => {
    const helperRoute = 'export async function POST(req) { const text = await readBoundedBody(req, 65536); return Response.json({ size: text.length }); }';
    const streamRoute = 'const MAX_BYTES = 65536; export async function POST(req) { const cl = Number(req.headers.get("content-length") || 0); if (cl > MAX_BYTES) return new Response("Too Large", { status: 413 }); const reader = req.body.getReader(); let total = 0; while (true) { const { done, value } = await reader.read(); if (done) break; total += value.byteLength; if (total > MAX_BYTES) { await reader.cancel(); return new Response("Too Large", { status: 413 }); } } return Response.json({ total }); }';
    assert.equal(analyzeUnboundedRequestBody(helperRoute).status, 'clean');
    assert.equal(analyzeUnboundedRequestBody(streamRoute).status, 'clean');
  });

  it('ROUTE CONTROL: 64 KB cap handler answers 413 both with and without Content-Length', async () => {
    const MAX_BYTES = 64 * 1024;
    async function postWithCap(req) {
      if (Number(req.headers.get('content-length') || 0) > MAX_BYTES) return new Response('Payload Too Large', { status: 413 });
      const reader = req.body.getReader();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((total += value.byteLength) > MAX_BYTES) { await reader.cancel(); return new Response('Payload Too Large', { status: 413 }); }
      }
      return Response.json({ ok: true, bytes: total }, { status: 200 });
    }
    const mk = (n) => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(n)); c.close(); } });
    assert.equal((await postWithCap({ headers: new Headers({ 'content-length': String(MAX_BYTES + 1) }), body: mk(16) })).status, 413);
    assert.equal((await postWithCap({ headers: new Headers(), body: mk(MAX_BYTES + 1) })).status, 413);
    assert.equal((await postWithCap({ headers: new Headers(), body: mk(1024) })).status, 200);
  });

  it('QUIET 3 CONTROL PAIR: express.json({ limit: "64kb" }) suppresses body read; missing limit or limit: Infinity fires', () => {
    const body = '(req, res) => { const c = []; req.on("data", (ch) => c.push(ch)); req.on("end", () => res.json({ n: c.length })); }';
    assert.equal(analyzeUnboundedRequestBody(`app.post("/items", express.json(), ${body});`).status, 'found');
    assert.equal(analyzeUnboundedRequestBody(`app.post("/items", express.json({ limit: Infinity }), ${body});`).status, 'found');
    assert.equal(analyzeUnboundedRequestBody(`app.post("/items", express.json({ limit: "64kb" }), ${body});`).status, 'clean');
  });

  it('QUIET 4: outbound fetch response.json() stays quiet (distinguishes req param from fetch res)', () => {
    assert.equal(analyzeUnboundedRequestBody('export async function POST(req) { const u = await fetch("https://api.example.com/s"); return Response.json({ ok: true, payload: await u.json() }); }').status, 'clean');
  });

  it('EXPORT DEFAULT CONTROL PAIR: ordinary 2-arg helper stays quiet; request handler fires', () => {
    assert.equal(analyzeUnboundedRequestBody('export default async function parseUpstream(res, schema) { return schema.parse(await res.json()); }').status, 'clean');
    const bad = analyzeUnboundedRequestBody('export default async function handle(req, res) { const body = await req.json(); return res.json(body); }');
    assert.deepEqual([bad.status, bad.findings[0].method], ['found', 'DEFAULT']);
  });

  it('CL POLARITY CONTROL PAIR: cl > 0, cl <= 0 early exit, and alternate of cl <= cap fire; bounded branches stay quiet', () => {
    const cl = 'const cl = Number(req.headers.get("content-length") || 0);';
    assert.equal(analyzeUnboundedRequestBody(`export async function POST(req) { ${cl} if (cl > 0) { return Response.json(await req.json()); } return Response.json({}); }`).status, 'found');
    assert.equal(analyzeUnboundedRequestBody(`export async function POST(req) { ${cl} if (cl <= 0) return new Response("Empty", { status: 400 }); return Response.json(await req.json()); }`).status, 'found');
    assert.equal(analyzeUnboundedRequestBody(`export async function POST(req) { ${cl} if (cl <= 65536) { return Response.json({ ok: true }); } else { return Response.json(await req.json()); } }`).status, 'found');
    assert.equal(analyzeUnboundedRequestBody(`export async function POST(req) { ${cl} if (cl <= 65536) { return Response.json(await req.json()); } return new Response("Too Large", { status: 413 }); }`).status, 'clean');
    assert.equal(analyzeUnboundedRequestBody(`export async function POST(req) { ${cl} if (65536 < cl) return new Response("Too Large", { status: 413 }); return Response.json(await req.json()); }`).status, 'clean');
  });

  it('NAMED STREAM CALLBACK & EMPTY-CHUNK CONTROL PAIR: named capped callback quiet; chunk.length <= 0 fires', () => {
    assert.equal(analyzeUnboundedRequestBody('app.post("/upload", (req, res) => { const chunks = []; let total = 0; function onChunk(chunk) { total += chunk.length; if (total > 65536) { req.destroy(); res.status(413).end(); return; } chunks.push(chunk); } req.on("data", onChunk); });').status, 'clean');
    assert.equal(analyzeUnboundedRequestBody('app.post("/upload", (req, res) => { const chunks = []; req.on("data", (chunk) => { if (chunk.length <= 0) return; chunks.push(chunk); }); });').status, 'found');
    assert.equal(analyzeUnboundedRequestBody('app.post("/upload", (req, res) => { const chunks = []; const onChunk = (chunk) => { if (chunk.length <= 0) return; chunks.push(chunk); }; req.on("data", onChunk); });').status, 'found');
  });

  it('ORDER-SENSITIVE GUARD CONTROL PAIR: other-branch readBoundedBody or trailing assertBodyLimit fires; preceding assertBodyLimit quiet', () => {
    assert.equal(analyzeUnboundedRequestBody('export async function POST(req) { if (req.headers.get("x-b")) return Response.json(await readBoundedBody(req, 65536)); return Response.json(await req.json()); }').status, 'found');
    assert.equal(analyzeUnboundedRequestBody('export async function POST(req) { const data = await req.json(); await assertBodyLimit(req, 65536); return Response.json(data); }').status, 'found');
    assert.equal(analyzeUnboundedRequestBody('export async function POST(req) { await assertBodyLimit(req, 65536); return Response.json(await req.json()); }').status, 'clean');
  });

  it('PUBLIC-ONLY CONTROL: authenticated route and authenticated/shadowed stream handlers respect publicOnly: true', () => {
    const src = 'export async function POST(req) {\n  await requireAdmin(req);\n  const data = await req.json();\n  return Response.json(data);\n}';
    assert.equal(analyzeUnboundedRequestBody(src).findings[0].isAuthenticatedRoute, true);
    assert.equal(analyzeUnboundedRequestBody(src, { publicOnly: true }).status, 'clean');
    const authStream = 'app.post("/admin-upload", async (req, res) => { await requireAdmin(req); const c = []; req.on("data", (ch) => c.push(ch)); req.on("end", () => res.json({ n: c.length })); });';
    assert.equal(analyzeUnboundedRequestBody(authStream).findings[0].isAuthenticatedRoute, true);
    assert.equal(analyzeUnboundedRequestBody(authStream, { publicOnly: true }).status, 'clean');
    assert.equal(analyzeUnboundedRequestBody('app.post("/proxy", (req, res) => { function readUpstream(req) { const c = []; req.on("data", (ch) => c.push(ch)); } return res.json({ ok: Boolean(readUpstream) }); });').status, 'clean');
  });

  it('AUTH BOUNDARY CONTROL PAIR: route-factory admin route does not mask publicWebhook; outer auth propagates into nested Promise stream', () => {
    const factory = 'function registerRoutes(app) { app.post("/admin", async (req, res) => { await requireAdmin(req); }); function publicWebhook(req, res) { const c = []; req.on("data", (ch) => c.push(ch)); } app.use("/hook", publicWebhook); }';
    for (const o of [undefined, { publicOnly: true }]) { const r = analyzeUnboundedRequestBody(factory, o); assert.deepEqual([r.status, r.findings.length, r.findings[0].isAuthenticatedRoute], ['found', 1, false]); }
    const wrapped = 'async function readAdmin(req) { await requireAdmin(req); return new Promise((resolve) => { const c = []; req.on("data", (ch) => c.push(ch)); req.on("end", () => resolve(c)); }); }';
    assert.deepEqual([analyzeUnboundedRequestBody(wrapped).findings.length, analyzeUnboundedRequestBody(wrapped).findings[0].isAuthenticatedRoute], [1, true]);
    assert.equal(analyzeUnboundedRequestBody(wrapped, { publicOnly: true }).status, 'clean');
  });

  it('MIDDLEWARE-FACTORY AUTH CONTROL PAIR: route middleware factory does not mask publicWebhook; admin upload stays authenticated', () => {
    const mwFactory = 'function registerRoutes(app) { app.post("/admin", passport.authenticate("jwt"), (req, res) => res.json({ ok: true })); function publicWebhook(req, res) { const c = []; req.on("data", (ch) => c.push(ch)); } app.use("/hook", publicWebhook); }';
    for (const o of [undefined, { publicOnly: true }]) { const r = analyzeUnboundedRequestBody(mwFactory, o); assert.deepEqual([r.status, r.findings.length, r.findings[0].isAuthenticatedRoute], ['found', 1, false]); }
    const adminUpload = 'app.post("/admin-upload", passport.authenticate("jwt"), (req, res) => { const c = []; req.on("data", (ch) => c.push(ch)); req.on("end", () => res.json({ n: c.length })); });';
    assert.deepEqual([analyzeUnboundedRequestBody(adminUpload).findings.length, analyzeUnboundedRequestBody(adminUpload).findings[0].isAuthenticatedRoute], [1, true]);
    assert.equal(analyzeUnboundedRequestBody(adminUpload, { publicOnly: true }).status, 'clean');
  });

  it('NULL/NON-STRING INPUT CONTROL: null options and non-string source never throw TypeError', () => {
    assert.equal(analyzeUnboundedRequestBody(null).reason, 'source_not_string');
    assert.equal(analyzeUnboundedRequestBody(42, null).unparsed, true);
    const res = analyzeUnboundedRequestBody('export async function POST(req) { return Response.json(await req.json()); }', null);
    assert.deepEqual([res.status, res.findings[0].filePath], ['found', null]);
  });

  it('HONESTY CONTROL: unparseable JS returns not_checked and unparsed: true', () => {
    const res = analyzeUnboundedRequestBody('export async function POST(req {{{ broken');
    assert.deepEqual([res.status, res.checked, res.unparsed, res.findings.length], ['not_checked', false, true, 0]);
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
  });
});
