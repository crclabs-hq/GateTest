'use strict';

// Control-pair tests for [GT-F.148]: AST analyzer for unbounded request bodies
// on public routes (`src/core/unbounded-request-body.js`).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { RULE_ID, analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');

describe('[GT-F.148] unbounded request body AST analyzer (control pairs)', () => {
  it('POSITIVE 1: Next.js App Router POST with await req.json() and no cap fires', () => {
    const src = 'export async function POST(req) {\n  const data = await req.json();\n  return Response.json({ ok: true, data });\n}';
    const res = analyzeUnboundedRequestBody(src, { filePath: 'app/api/submit/route.js' });
    assert.equal(res.status, 'found');
    assert.equal(res.checked, true);
    assert.equal(res.unparsed, false);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, RULE_ID);
    assert.equal(res.findings[0].severity, 'warning');
    assert.equal(res.findings[0].standing, 'advisory');
    assert.equal(res.findings[0].method, 'POST');
    assert.equal(res.findings[0].call, 'req.json()');
    assert.equal(res.findings[0].line, 2);
    assert.match(res.findings[0].suggestion, /413/);
  });

  it('POSITIVE 1b: TypeScript Next.js route handler fires with exact line number', () => {
    const src = [
      'import { NextRequest, NextResponse } from "next/server";',
      'export async function POST(req: NextRequest): Promise<NextResponse> {',
      '  const body: Record<string, unknown> = await req.json();',
      '  return NextResponse.json({ ok: true, body });',
      '}',
    ].join('\n');
    const res = analyzeUnboundedRequestBody(src, { filePath: 'app/api/notify/route.ts' });
    assert.equal(res.status, 'found');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].line, 3);
    assert.equal(res.findings[0].call, 'req.json()');
  });

  it('POSITIVE 2: PUT request.text() and PATCH req.arrayBuffer() with no cap fire', () => {
    const src = [
      'export async function PUT(request) { const txt = await request.text(); return new Response(txt); }',
      'export async function PATCH(req) {',
      '  const buf = await req.arrayBuffer();',
      '  return new Response(null, { status: buf.byteLength ? 200 : 204 });',
      '}',
    ].join('\n');
    const res = analyzeUnboundedRequestBody(src);
    assert.equal(res.status, 'found');
    assert.deepEqual(res.findings.map((f) => [f.method, f.call, f.line]), [['PUT', 'request.text()', 1], ['PATCH', 'req.arrayBuffer()', 3]]);
  });

  it('POSITIVE 2b: content-length check AFTER req.json() still fires', () => {
    const src = [
      'export async function POST(req) {',
      '  const data = await req.json();',
      '  const len = Number(req.headers.get("content-length") || 0);',
      '  if (len > 65536) return new Response("Too large", { status: 413 });',
      '  return Response.json(data);',
      '}',
    ].join('\n');
    const res = analyzeUnboundedRequestBody(src);
    assert.equal(res.status, 'found');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].line, 2);
  });

  it('POSITIVE 3 + QUIET PAIR: req.on("data") without byte cap fires; bounded stream stays quiet', () => {
    const unsafe = 'app.post("/upload", (req, res) => {\n  const chunks = [];\n  req.on("data", (chunk) => chunks.push(chunk));\n  req.on("end", () => res.json({ count: chunks.length }));\n});';
    const safe = [
      'app.post("/upload", (req, res) => {',
      '  const chunks = []; let totalBytes = 0;',
      '  req.on("data", (chunk) => {',
      '    totalBytes += chunk.length;',
      '    if (totalBytes > 65536) { req.destroy(); res.status(413).end(); return; }',
      '    chunks.push(chunk);',
      '  });',
      '});',
    ].join('\n');
    const bad = analyzeUnboundedRequestBody(unsafe);
    assert.equal(bad.status, 'found');
    assert.equal(bad.findings[0].call, "req.on('data', ...)");
    const good = analyzeUnboundedRequestBody(safe);
    assert.equal(good.status, 'clean');
    assert.equal(good.findings.length, 0);
  });

  it('QUIET 1: Next.js POST checking content-length > MAX_BODY_BYTES returning 413 before req.text() stays quiet', () => {
    const src = [
      'const MAX_BODY_BYTES = 65536;',
      'export async function POST(req) {',
      '  const cl = Number(req.headers.get("content-length") || 0);',
      '  if (cl > MAX_BODY_BYTES) return new Response("Payload Too Large", { status: 413 });',
      '  const raw = await req.text();',
      '  return Response.json({ bytes: raw.length });',
      '}',
    ].join('\n');
    const res = analyzeUnboundedRequestBody(src);
    assert.equal(res.status, 'clean');
    assert.equal(res.findings.length, 0);
  });

  it('QUIET 2: Next.js POST via readBoundedBody(req, 65536) or req.body.getReader() 64 KB cap stays quiet', () => {
    const helperRoute = 'export async function POST(req) {\n  const text = await readBoundedBody(req, 65536);\n  return Response.json({ size: text.length });\n}';
    const streamRoute = [
      'const MAX_BYTES = 65536;',
      'export async function POST(req) {',
      '  const cl = Number(req.headers.get("content-length") || 0);',
      '  if (cl > MAX_BYTES) return new Response("Too Large", { status: 413 });',
      '  const reader = req.body.getReader(); let total = 0;',
      '  while (true) {',
      '    const { done, value } = await reader.read(); if (done) break;',
      '    total += value.byteLength;',
      '    if (total > MAX_BYTES) { await reader.cancel(); return new Response("Too Large", { status: 413 }); }',
      '  }',
      '  return Response.json({ total });',
      '}',
    ].join('\n');
    assert.equal(analyzeUnboundedRequestBody(helperRoute).status, 'clean');
    assert.equal(analyzeUnboundedRequestBody(streamRoute).status, 'clean');
  });

  it('ROUTE CONTROL: 64 KB cap handler answers 413 both with and without Content-Length', async () => {
    const MAX_BYTES = 64 * 1024;
    async function postWithCap(req) {
      const cl = Number(req.headers.get('content-length') || 0);
      if (cl > MAX_BYTES) return new Response('Payload Too Large', { status: 413 });
      const reader = req.body.getReader();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) { await reader.cancel(); return new Response('Payload Too Large', { status: 413 }); }
      }
      return Response.json({ ok: true, bytes: total }, { status: 200 });
    }
    const mk = (n) => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(n)); c.close(); } });
    assert.equal((await postWithCap({ headers: new Headers({ 'content-length': String(MAX_BYTES + 1) }), body: mk(16) })).status, 413);
    assert.equal((await postWithCap({ headers: new Headers(), body: mk(MAX_BYTES + 1) })).status, 413);
    assert.equal((await postWithCap({ headers: new Headers(), body: mk(1024) })).status, 200);
  });

  it('QUIET 3: express.json({ limit: "64kb" }) stays quiet', () => {
    const src = [
      'const express = require("express");',
      'const app = express();',
      'app.use(express.json({ limit: "64kb" }));',
      'app.post("/items", express.json({ limit: "64kb" }), (req, res) => res.json({ received: req.body }));',
    ].join('\n');
    assert.equal(analyzeUnboundedRequestBody(src).status, 'clean');
  });

  it('QUIET 4: outbound fetch response.json() stays quiet (distinguishes req param from fetch res)', () => {
    const src = [
      'export async function POST(req) {',
      '  const upstream = await fetch("https://api.example.com/status");',
      '  const payload = await upstream.json();',
      '  return Response.json({ ok: true, payload });',
      '}',
    ].join('\n');
    const res = analyzeUnboundedRequestBody(src);
    assert.equal(res.status, 'clean');
    assert.equal(res.findings.length, 0);
  });

  it('PUBLIC-ONLY CONTROL: authenticated route tagged and skipped when publicOnly: true', () => {
    const src = 'export async function POST(req) {\n  await requireAdmin(req);\n  const data = await req.json();\n  return Response.json(data);\n}';
    const all = analyzeUnboundedRequestBody(src);
    assert.equal(all.findings.length, 1);
    assert.equal(all.findings[0].isAuthenticatedRoute, true);
    const pub = analyzeUnboundedRequestBody(src, { publicOnly: true });
    assert.equal(pub.status, 'clean');
    assert.equal(pub.findings.length, 0);
  });

  it('HONESTY CONTROL: unparseable JS returns not_checked and unparsed: true', () => {
    const res = analyzeUnboundedRequestBody('export async function POST(req {{{ broken');
    assert.equal(res.status, 'not_checked');
    assert.equal(res.checked, false);
    assert.equal(res.unparsed, true);
    assert.equal(res.findings.length, 0);
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
  });
});
