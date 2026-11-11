// Control pairs for the proxy-stream rules (issue 21430, items 1 and 2).
// Each FIRES case is the real defect or its nearest neighbour; each QUIET case
// is a legitimate idiom beside it. Fixture shapes are taken from a real defect
// (issue 21430, item 1 and item 2), names removed.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ResourceLeakModule = require('../src/modules/resource-leak');

const A = 'resource-leak:proxy-buffers-upstream-body';
const B = 'resource-leak:fetch-timeout-covers-stream';

async function scan(files) {
  const root = makeTempDir('gt-proxy-stream-');
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  const checks = [];
  await new ResourceLeakModule().run({ addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } }, { projectRoot: root });
  return checks;
}
async function ids(src, file = 'src/proxy.ts') {
  const checks = await scan({ [file]: src });
  return checks.filter((c) => c.passed === false && c.name.startsWith('resource-leak:') && /proxy-buffers|fetch-timeout/.test(c.name))
    .map((c) => c.name.split(':').slice(0, 2).join(':'));
}
const fires = async (src, rule, file) => assert.deepStrictEqual(await ids(src, file), [rule], src);
const quiet = async (src, file) => assert.deepStrictEqual(await ids(src, file), [], src);

// Item 1, before: every text/* body read to its end, then answered with upstream's status.
const BEFORE_A = `
export async function runEdgePipeline(req: Request, fetchUpstream: () => Promise<Response>, opts: Opts): Promise<EdgeResult> {
  const maxBuffer = opts.maxBufferBytes ?? DEFAULT;
  const upstream = await fetchUpstream();
  const resHeaders = headerRecord(upstream.headers);
  const contentType = resHeaders["content-type"] ?? "";
  const wantsCompression = COMPRESSIBLE.test(contentType);
  if (!wantsCompression) return streamThrough();
  let bodyBytes: Uint8Array;
  try {
    const buf = await upstream.arrayBuffer();
    if (buf.byteLength > maxBuffer) {
      const headers = new Headers();
      for (const [k, v] of Object.entries(resHeaders)) headers.set(k, v);
      return { response: new Response(buf, { status: upstream.status, headers }), cache: "BYPASS" };
    }
    bodyBytes = new Uint8Array(buf);
  } catch (err) {
    return streamThrough();
  }
  return { response: new Response(bodyBytes, { status: upstream.status, headers: resHeaders }) };
}`;
// Item 1, after: the body is held through a bounded reader and spilled back to a stream.
const AFTER_A = `
export async function runEdgePipeline(req: Request, fetchUpstream: () => Promise<Response>, opts: Opts): Promise<EdgeResult> {
  const upstream = await fetchUpstream();
  const buffered = await bufferWithin(upstream.body, maxBuffer, maxBufferMs);
  if (buffered.kind === "spilled") return streamThrough(buffered.body);
  return { response: new Response(buffered.bytes, { status: upstream.status, headers: resHeaders }) };
}`;
// Item 2, before: a total deadline on the fetch, body streamed onward.
const BEFORE_B = `
export function makeHandler(fetchImpl: typeof fetch, timeoutMs: number) {
  return async (req: Request, target: string): Promise<Response> => {
    const upstream = await fetchImpl(target, { method: req.method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) } as RequestInit);
    const outHeaders = new Headers();
    for (const [k, v] of upstream.headers) outHeaders.set(k, v);
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  };
}`;
// Item 2, after: a header wait only, ended when the headers arrive.
const AFTER_B = `
export function makeHandler(fetchImpl: typeof fetch, timeoutMs: number) {
  const upstreamAbort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return async (req: Request, target: string): Promise<Response> => {
    let upstream: Response;
    try {
      upstream = await fetchImpl(target, { method: req.method, signal: upstreamAbort.signal } as RequestInit);
    } finally {
      clearTimeout(timer);
    }
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  };
}`;

const wrap = (body, sig = 'async function h(req: Request, u: string)') => `${sig} {\n${body}\n}\n`;

describe('proxy-buffers-upstream-body', () => {
  it('FIRES on the real before shape, QUIET on the real after shape', async () => {
    await fires(BEFORE_A, A);
    await quiet(AFTER_A);
  });
  it('FIRES: a text/ prefix test does not exclude streams', async () => {
    await fires(wrap(`const up = await fetch(u);
  const ct = up.headers.get("content-type") ?? "";
  if (ct.startsWith("text/")) {
    const buf = await up.arrayBuffer();
    return new Response(buf, { status: up.status, headers: up.headers });
  }
  return up;`), A);
  });
  it('FIRES: an event-stream test that does not leave the path', async () => {
    await fires(wrap(`const up = await fetch(u);
  const ct = up.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) { console.warn("stream"); }
  const buf = await up.arrayBuffer();
  return new Response(buf, { status: up.status, headers: up.headers });`), A);
  });
  it('FIRES: a content-length check made AFTER the read', async () => {
    await fires(wrap(`const up = await fetch(u);
  const buf = await up.arrayBuffer();
  if (up.headers.get("content-length") && buf.byteLength > 100) return up;
  return new Response(buf, { status: up.status, headers: up.headers });`), A);
  });
  it('FIRES: a clone is read but the returned body is the buffered copy', async () => {
    await fires(wrap(`const up = await fetch(u);
  const copy = up.clone();
  const buf = await copy.arrayBuffer();
  return new Response(buf, { status: up.status, headers: up.headers });`), A);
  });
  it('FIRES: json read, then upstream headers copied into the reply (express shape)', async () => {
    await fires(wrap(`const r = await fetch(u);
  const data = await r.text();
  res.status(r.status).send(data);`, 'async function h(req, res)'), A, 'src/proxy.js');
  });
  it('QUIET: API client returning parsed data', async () => {
    await quiet(wrap('const r = await fetch(u);\n  return r.json();'));
    await quiet(wrap('const r = await fetch(u);\n  if (!r.ok) throw new Error(`bad ${r.status}`);\n  return { status: r.status, data: await r.json() };'));
  });
  it('QUIET: reshaped JSON answered with the handler own status', async () => {
    await quiet(wrap('const r = await fetch(u);\n  const o = await r.json();\n  return Response.json({ n: o.items.length }, { status: 200 });'));
    await quiet(wrap('const r = await fetch(u);\n  const o = await r.json();\n  return new Response(JSON.stringify(o), { status: 201, headers: { "x-a": "1" } });'));
  });
  it('QUIET: json read answered through a JSON encoder, error-path status copy, branch that returns a reshape', async () => {
    await quiet(wrap('const r = await fetch(u);\n  if (r.status === 204) return res.status(204).end();\n  res.status(r.status).json(await r.json());', 'async function h(req, res)'), 'src/a.js');
    await quiet(wrap('const r = await fetch(u);\n  if (!r.ok) return res.status(r.status).json({ error: "nf" });\n  const j = await r.json();\n  res.json({ id: j.id });', 'async function h(req, res)'), 'src/b.js');
    await quiet(wrap(`const res = await fetch(u);
  if (opts.deleted && res.status === 200) {
    const body = await res.json();
    return c.json({ content: null, ...body }, 200);
  }
  return new Response(res.body, { status: res.status, headers: new Headers(res.headers) });`));
  });
  it('FIRES: a text read answered with the status through the same call chain', async () => {
    await fires(wrap('const r = await fetch(u);\n  res.status(r.status).send(await r.text());', 'async function h(req, res)'), A, 'src/c.js');
  });
  it('QUIET: pass-through without a read', async () => {
    await quiet(wrap('const up = await fetch(u);\n  return new Response(up.body, { status: up.status, headers: up.headers });'));
  });
  it('QUIET: buffering only after an event-stream passthrough', async () => {
    await quiet(wrap(`const up = await fetch(u);
  const ct = up.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) return new Response(up.body, { status: up.status, headers: up.headers });
  const buf = await up.arrayBuffer();
  return new Response(buf, { status: up.status, headers: up.headers });`));
  });
  it('QUIET: buffering only for a specific non-stream type, or inside a negated stream test', async () => {
    await quiet(wrap(`const up = await fetch(u);
  const ct = up.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    const t = await up.text();
    return new Response(t, { status: up.status, headers: up.headers });
  }
  return up;`));
    await quiet(wrap(`const up = await fetch(u);
  if (!up.headers.get("content-type")?.includes("text/event-stream")) {
    const t = await up.text();
    return new Response(t, { status: up.status, headers: up.headers });
  }
  return up;`));
  });
  it('QUIET: buffering only when content-length is present and under a cap', async () => {
    await quiet(wrap(`const up = await fetch(u);
  const len = Number(up.headers.get("content-length"));
  if (len > 0 && len < 1000000) {
    const buf = await up.arrayBuffer();
    return new Response(buf, { status: up.status, headers: up.headers });
  }
  return new Response(up.body, { status: up.status, headers: up.headers });`));
  });
  it('QUIET: the read is on a clone, the original body is returned', async () => {
    await quiet(wrap(`const up = await fetch(u);
  const copy = up.clone();
  const txt = await copy.text();
  log(txt.length);
  return new Response(up.body, { status: up.status, headers: up.headers });`));
  });
  it('QUIET: test files, and the gatetest-ok suppression with its reason', async () => {
    await quiet(BEFORE_A, 'tests/proxy.test.ts');
    await quiet(BEFORE_A.replace('const buf = await upstream.arrayBuffer();', '// gatetest-ok: proxy-buffers-upstream-body only JSON apis here\n    const buf = await upstream.arrayBuffer();'));
  });
});

describe('fetch-timeout-covers-stream', () => {
  it('FIRES on the real before shape, QUIET on the real after shape', async () => {
    await fires(BEFORE_B, B);
    await quiet(AFTER_B);
  });
  it('FIRES: a variable assigned from AbortSignal.timeout', async () => {
    await fires(wrap('const sig = AbortSignal.timeout(30000);\n  const res = await fetch(u, { signal: sig });\n  return new Response(res.body, { status: res.status });'), B);
  });
  it('FIRES: AbortSignal.any with a timeout in it', async () => {
    await fires(wrap('const res = await fetch(u, { signal: AbortSignal.any([req.signal, AbortSignal.timeout(5000)]) });\n  return new Response(res.body, { status: res.status });'), B);
  });
  it('QUIET: a helper that returns the response for its caller to read (measured on the estate)', async () => {
    await quiet(wrap('const res = await fetchImpl(u, { signal: AbortSignal.timeout(5000) });\n  if (res.status === 404) return null;\n  return res;'));
  });
  it('FIRES: the response is piped, or turned into a Node stream', async () => {
    await fires(wrap('const res = await fetch(u, { signal: AbortSignal.timeout(9000) });\n  await res.body.pipeTo(dest);', 'async function h(u, dest)'), B, 'src/p.js');
    await fires(wrap('const res = await fetch(u, { signal: AbortSignal.timeout(9000) });\n  Readable.fromWeb(res.body).pipe(out);', 'async function h(u, out)'), B, 'src/p.js');
  });
  it('FIRES: a controller whose timer is never cleared', async () => {
    await fires(wrap('const ctl = new AbortController();\n  setTimeout(() => ctl.abort(), 30000);\n  const res = await fetch(u, { signal: ctl.signal });\n  return new Response(res.body, { status: res.status });'), B);
    await fires(wrap('const ctl = new AbortController();\n  const t = setTimeout(() => ctl.abort(), 30000);\n  const res = await fetch(u, { signal: ctl.signal });\n  return new Response(res.body, { status: res.status });'), B);
  });
  it('FIRES: a returned pipeThrough; QUIET: pipeThrough read in place', async () => {
    await fires(wrap('const res = await fetch(u, { signal: AbortSignal.timeout(9000) });\n  return new Response(res.body.pipeThrough(new TextDecoderStream()), { status: res.status });'), B);
    await quiet(wrap('const res = await fetch(u, { signal: AbortSignal.timeout(9000) });\n  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();\n  let out = "";\n  for (;;) { const { value, done } = await reader.read(); if (done) break; out += value; }\n  return out;'));
  });
  it('QUIET: the same timeout where the body is read in place', async () => {
    await quiet(wrap('const res = await fetch(u, { signal: AbortSignal.timeout(9000) });\n  return res.json();'));
    await quiet(wrap('const res = await fetch(u, { signal: AbortSignal.timeout(9000) });\n  const t = await res.text();\n  return Response.json({ n: t.length });'));
  });
  it('QUIET: a manual controller whose timer is cleared once headers arrive', async () => {
    await quiet(wrap('const ctl = new AbortController();\n  const t = setTimeout(() => ctl.abort(), 30000);\n  const res = await fetch(u, { signal: ctl.signal });\n  clearTimeout(t);\n  return new Response(res.body, { status: res.status });'));
  });
  it('QUIET: only the caller request signal, and test files', async () => {
    await quiet(wrap('const res = await fetch(u, { signal: req.signal });\n  return new Response(res.body, { status: res.status });'));
    await quiet(BEFORE_B, 'tests/handler.test.ts');
  });
});

describe('not checked', () => {
  it('a file whose braces do not balance is reported as not checked, never as a pass', async () => {
    const checks = await scan({ 'src/broken.ts': 'async function h(u) {\n  const r = await fetch(u);\n  return r.json();\n' });
    const nc = checks.find((c) => c.name === 'resource-leak:proxy-stream-not-checked');
    assert.ok(nc && /src\/broken\.ts/.test(nc.message));
  });
});
