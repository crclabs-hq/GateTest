// Control pairs for the proxy-stream rules (issue 21430, items 1 and 2).
// Each FIRES case is the real defect or its nearest neighbour; each QUIET case
// is a legitimate idiom beside it. Fixture shapes are taken from a real defect
// (issue 21430, item 1 and item 2), names removed.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const ResourceLeakModule = require('../src/modules/resource-leak');

const A = 'resource-leak:proxy-buffers-upstream-body';
const B = 'resource-leak:fetch-timeout-covers-stream';
// The growth checks climb the window up to x64 and sample until stable; at the sizes given each shape already
// runs seconds of the pre-fix quadratic work, so a short climb and a bounded sample count keep the file inside
// the fast suite's 60 s budget on a loaded box while still failing a super-linear scan (ratio vs limit is in the commit).
const GROWTH = { maxEscalation: 2, maxRounds: 6 };

async function scan(files) {
  const root = makeTempDir('gt-proxy-stream-');
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  const checks = [];
  try {
    await new ResourceLeakModule().run({ addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } }, { projectRoot: root });
  } finally { removeTempDir(root); }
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
  // Review 2026-11-11: an AWAITED clone read holds the headers back like the original defect (pinned as FIRES
  // below); the clone idiom that is quiet is the one whose read is not awaited before the answer.
  it('QUIET: the read is on a clone that is not awaited, the original body is returned', async () => {
    await quiet(wrap(`const up = await fetch(u);
  const copy = up.clone();
  void copy.text().then((txt) => log(txt.length));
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

// ---- changes requested 2026-11-11 on afc38d8c (re-confirmed 2026-11-16) ----
// A guard counts only when it points the right way: the rules ask what happens to a successful
// text/event-stream response (ok, status 200, no content-length) and exempt a read only when that
// response cannot reach it.
const PROXY_ANSWER = 'return new Response(buf, { status: up.status, headers: up.headers });';
describe('proxy-buffers-upstream-body: a guard is judged by which way it points', () => {
  it('QUIET (reproduced 2026-11-16): stream on success, buffer only the error body', async () => {
    await quiet(wrap(`const res = await fetch(u);
  if (!res.ok) {
    const body = await res.text();
    return new Response(body, { status: res.status });
  }
  return new Response(res.body, { status: res.status, headers: res.headers });`));
  });
  it('FIRES (reproduced 2026-11-16): an inverted type test buffers everything but JSON, streams included', async () => {
    await fires(wrap(`const up = await fetch(u);
  const ct = up.headers.get("content-type") ?? "";
  if (ct !== "application/json") {
    const buf = await up.text();
    ${PROXY_ANSWER}
  }
  return up;`), A);
  });
  it('FIRES: a specific literal OR-ed with a text/ prefix still admits streams', async () => {
    await fires(wrap(`const up = await fetch(u);
  const ct = up.headers.get("content-type") ?? "";
  if (ct.includes("text/html") || ct.startsWith("text/")) {
    const buf = await up.arrayBuffer();
    ${PROXY_ANSWER}
  }
  return up;`), A);
  });
  it('FIRES: the read sits inside the event-stream branch', async () => {
    await fires(wrap(`const up = await fetch(u);
  const ct = up.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const buf = await up.arrayBuffer();
    ${PROXY_ANSWER}
  }
  return up;`), A);
  });
  it('FIRES: a content-length check with the read in both branches', async () => {
    await fires(wrap(`const up = await fetch(u);
  const len = Number(up.headers.get("content-length"));
  if (len > 1000000) {
    const buf = await up.arrayBuffer();
    ${PROXY_ANSWER}
  } else {
    const buf = await up.arrayBuffer();
    ${PROXY_ANSWER}
  }`), A);
  });
  it('FIRES: the length checked is the request\'s, not the upstream\'s', async () => {
    await fires(wrap(`const up = await fetch(u);
  const len = Number(req.headers.get("content-length"));
  if (len > 0 && len < 1000000) {
    const buf = await up.arrayBuffer();
    ${PROXY_ANSWER}
  }
  return up;`), A);
  });
  it('FIRES: an early exit only for a large length (a stream has none and falls through)', async () => {
    await fires(wrap(`const up = await fetch(u);
  const len = up.headers.get("content-length");
  if (len && Number(len) > 1000000) return up;
  const buf = await up.arrayBuffer();
  ${PROXY_ANSWER}`), A);
  });
  it('FIRES: a clone read awaited before the answer holds the headers back; QUIET when it is not awaited', async () => {
    await fires(wrap(`const up = await fetch(u);
  const copy = up.clone();
  const txt = await copy.text();
  log(txt.length);
  return new Response(up.body, { status: up.status, headers: up.headers });`), A);
    await quiet(wrap(`const up = await fetch(u);
  const copy = up.clone();
  copy.text().then((txt) => log(txt.length));
  return new Response(up.body, { status: up.status, headers: up.headers });`));
  });
  it('QUIET: an upstream status reported inside a health-check body is not forwarding', async () => {
    await quiet(wrap(`const up = await fetch(u);
  const txt = await up.text();
  return new Response(JSON.stringify({ upstream: up.status, bytes: txt.length }), { status: 200 });`));
  });
});

describe('fetch-timeout-covers-stream: reading in place and clearing on every path', () => {
  it('QUIET: a reader loop that accumulates and sends once afterwards reads in place', async () => {
    await quiet(wrap(`const res = await fetch(u, { signal: AbortSignal.timeout(9000) });
  const reader = res.body.getReader();
  const parts = [];
  while (true) { const { value, done } = await reader.read(); if (done) break; parts.push(value); }
  out.write(Buffer.concat(parts));`, 'async function h(u, out)'), 'src/r.js');
  });
  it('FIRES: a reader loop that writes each chunk onward', async () => {
    await fires(wrap(`const res = await fetch(u, { signal: AbortSignal.timeout(9000) });
  const reader = res.body.getReader();
  while (true) { const { value, done } = await reader.read(); if (done) break; out.write(value); }`, 'async function h(u, out)'), B, 'src/r.js');
  });
  it('FIRES: a timer cleared only on the error path', async () => {
    await fires(wrap(`const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 30000);
  let res;
  try { res = await fetch(u, { signal: ctl.signal }); } catch (e) { clearTimeout(t); throw e; }
  return new Response(res.body, { status: res.status });`), B);
  });
});

describe('proxy-stream rules: work is linear in the function', () => {
  const { assertNotSuperlinear } = require('./helpers/bounded-work');
  const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');
  it('a function holding a long object literal (no = or ;) is scanned in linear time', async () => {
    await assertNotSuperlinear(assert, 'object literal', (n) => {
      const src = 'async function h(u) {\n  const r = await fetch(u);\n  const t = await r.text();\n  const big = {'
        + Array.from({ length: n }, (_, i) => ` k${i}: ${i}`).join(',') + ' };\n  return new Response(t, { status: r.status });\n}\n';
      return () => scanProxyStream(src, 'src/a.ts');
    }, { sizes: [1000, 8000], ...GROWTH });
  });
});

// Review of 3b73b423 (FAIL): every upstream response in a function re-scanned the whole function for its
// clones, reads, buffered values, streaming, signal assignment and timers, outside the budget: 400 KB of
// fetches took 11.5 s and still came back checked. These shapes hold thousands of responses in one function.
describe('proxy-stream rules: per-response lookups do not re-walk the function', () => {
  const { assertNotSuperlinear } = require('./helpers/bounded-work');
  const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');
  const body = (n, each) => `async function h(u, out) {\n${Array.from({ length: n }, (_, i) => each(i)).join('')}  return new Response("x");\n}\n`;
  const SHAPES = {
    'fetches with a controller signal, not streamed': (i) => `  const c${i} = new AbortController();\n  const r${i} = await fetch(u, { signal: c${i}.signal });\n`,
    'fetches with a controller signal, streamed, timer cleared': (i) => `  const c${i} = new AbortController();\n  const t${i} = setTimeout(() => c${i}.abort(), 1000);\n  const r${i} = await fetch(u, { signal: c${i}.signal });\n  clearTimeout(t${i});\n  out.write(r${i}.body);\n`,
    'fetches with a timeout signal held in a variable, streamed': (i) => `  const s${i} = AbortSignal.timeout(1000);\n  const r${i} = await fetch(u, { signal: s${i} });\n  out.write(r${i}.body);\n`,
  };
  for (const [shape, each] of Object.entries(SHAPES)) {
    it(shape, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = body(n, each);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes: [250, 2000], ...GROWTH });
    });
  }
  it('CONTROL: 4000 responses in one function are judged (not "not checked") and every finding is kept', () => {
    const n = 4000;
    const quietRun = scanProxyStream(body(n, SHAPES['fetches with a controller signal, streamed, timer cleared']), 'src/a.ts');
    assert.deepStrictEqual([quietRun.notChecked, quietRun.findings.length], [false, 0]);
    const firing = scanProxyStream(body(n, SHAPES['fetches with a timeout signal held in a variable, streamed']), 'src/a.ts');
    assert.deepStrictEqual([firing.notChecked, firing.findings.length], [false, n]);
  });
});

// Review of 9391bebb (FAIL): three shapes still did super-linear work the budget did not stop. Many reads
// under one guard walked back to the function start per read, uncharged, and came back checked (406 KB,
// 4.8 s); clears nested deep in a catch re-walked their enclosing brackets per clear (410 KB, 10.4 s); and
// nested functions or loops copied each child's text into every ancestor (55 KB, 5 s; ~100 KB of nested
// `for (;;) {` ran the scanner out of heap).
describe('proxy-stream rules: guards, clears and nesting are bounded', () => {
  const { assertNotSuperlinear } = require('./helpers/bounded-work');
  const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');
  const { spawnSync } = require('child_process');
  const SHAPES = {
    guardedReads: (n) => `async function h(u){ const r = await fetch(u); if (!r.ok) {\n${'await r.text();\n'.repeat(n)}} return new Response("x"); }\n`,
    clearsInCatch: (n) => `async function h(u, out){\n const ctl = new AbortController();\n const t = setTimeout(() => ctl.abort(), 9);\n const r = await fetch(u, { signal: ctl.signal });\n out.write(r.body);\n try { x(); } catch (e) {\n${'if (a) {\n'.repeat(n)}${'clearTimeout(t);\n'.repeat(n)}${'}\n'.repeat(n)}}\n}\n`,
    nestedArrows: (n) => `async function h(u){ const r = await fetch(u);\n${'x(() => {\n'.repeat(n)}${'});\n'.repeat(n)} return new Response(await r.text(), { status: r.status }); }\n`,
    nestedFor: (n) => `async function h(u){ const r = await fetch(u);\n${'for (;;) {\n'.repeat(n)}${'}\n'.repeat(n)} return new Response(await r.text(), { status: r.status }); }\n`,
  };
  for (const [shape, mk] of Object.entries(SHAPES)) {
    it(`${shape} grows linearly`, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = mk(n);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes: [250, 2000], ...GROWTH });
    });
  }
  it('CONTROL: 8000 and 130000 guarded reads are judged and quiet; 4000 clears on the error path are judged and fire', () => {
    const g = scanProxyStream(SHAPES.guardedReads(8000), 'src/a.ts');
    assert.deepStrictEqual([g.notChecked, g.findings.length], [false, 0]);
    // 130000 reads of one response: collecting them with push(...list) overflowed the call stack.
    const many = scanProxyStream(SHAPES.guardedReads(130000), 'src/a.ts');
    assert.deepStrictEqual([many.notChecked, many.findings.length], [false, 0]);
    const c = scanProxyStream(SHAPES.clearsInCatch(4000), 'src/a.ts');
    assert.deepStrictEqual([c.notChecked, c.findings.map((f) => f.rule)], [false, ['fetch-timeout-covers-stream']]);
  });
  it('functions nested 33 deep are "not checked", never a pass; 32 deep are judged', () => {
    const nest = (d) => `async function h(u){ const r = await fetch(u);\n${'x(() => {\n'.repeat(d - 1)}${'});\n'.repeat(d - 1)} return new Response(await r.text(), { status: r.status }); }\n`;
    assert.deepStrictEqual([scanProxyStream(nest(33), 'src/a.ts').notChecked, scanProxyStream(nest(32), 'src/a.ts').notChecked], [true, false]);
    assert.strictEqual(scanProxyStream(SHAPES.nestedArrows(2000), 'src/a.ts').notChecked, true);
  });
  it('8000 nested loops or functions fit in a 64 MB heap', () => {
    const mod = path.join(__dirname, '../src/modules/resource-leak-proxy-stream.js');
    for (const shape of ['nestedArrows', 'nestedFor']) {
      const code = `const { scanProxyStream } = require(${JSON.stringify(mod)}); const mk = ${SHAPES[shape].toString()}; scanProxyStream(mk(8000), 'src/a.ts');`;
      const run = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', code], { encoding: 'utf8', timeout: 60000 });
      assert.strictEqual(run.status, 0, `${shape}: ${run.signal || ''} ${(run.stderr || '').slice(-400)}`);
    }
  });
});

describe('proxy-buffers-upstream-body: a for-loop body belongs to its function', () => {
  for (const loop of ['for (;;)', 'for (let i = 0; i < 3; i++)', 'while (true)']) {
    it(`FIRES: buffered and forwarded inside \`${loop} {\``, async () => {
      await fires(`async function h(u) {\n  const r = await fetch(u);\n  ${loop} {\n    const b = await r.text();\n    return new Response(b, { status: r.status, headers: r.headers });\n  }\n}\n`, A);
    });
  }
});

// Review of 1416a774 (FAIL): four more shapes did super-linear work. A guard through a chain of declarations
// re-evaluated every initializer per mention (3 KB, 27 s); each `.status(...)` beside many buffered values
// compiled one regex per value (12 KB, 2.4 s, checked); `\b` before an identifier restarted inside
// `a$a$...`; and nested loops each re-read their whole body for the reader-loop check.
describe('proxy-stream rules: guard chains, buffered values, $ identifiers and nested loops are bounded', () => {
  const { assertNotSuperlinear } = require('./helpers/bounded-work');
  const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');
  const fn = (body) => `async function h(u, res){\n const r = await fetch(u);\n${body}\n}\n`;
  const SHAPES = {
    // Four declarations deep, each naming the one before `w` times: re-evaluating per mention is w^4.
    declChain: (w) => {
      let s = 'const a0 = r.ok;\n';
      for (let d = 1; d <= 4; d += 1) s += `const a${d} = ${Array(w).fill(`a${d - 1}`).join(' && ')};\n`;
      return fn(`${s}if (a4) { return new Response(await r.text(), { status: r.status }); }`);
    },
    bufsXstatus: (n) => fn(Array.from({ length: n }, (_, i) => `const b${i} = await r.text();`).join('\n') + '\n' + 'res.status(r.status);\n'.repeat(n)),
    dollarIdent: (n) => fn(`x = ${'a$'.repeat(n)};\nreturn new Response(await r.text(), { status: r.status });`),
    deepWhileReader: (n) => `async function h(u, out){\n const r = await fetch(u, { signal: AbortSignal.timeout(5) });\n const rd = r.body.getReader();\n${'while (a) {\n'.repeat(n)}${'}\n'.repeat(n)}}\n`,
  };
  const SIZES = { declChain: [4, 32], bufsXstatus: [100, 800], dollarIdent: [2000, 16000], deepWhileReader: [250, 2000] };
  for (const [shape, mk] of Object.entries(SHAPES)) {
    it(`${shape} grows linearly`, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = mk(n);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes: SIZES[shape], ...GROWTH });
    });
  }
  it('CONTROL: each shape at the size the review measured is judged, with the findings it had', () => {
    const run = (src) => { const o = scanProxyStream(src, 'src/a.ts'); return [o.notChecked, o.findings.map((f) => f.rule)]; };
    let chain = 'const a0 = r.ok;\n';
    for (let d = 1; d <= 4; d += 1) chain += `const a${d} = ${Array(100).fill(`a${d - 1}`).join(' && ')};\n`;
    assert.deepStrictEqual(run(fn(`${chain}if (a4) { return new Response(await r.text(), { status: r.status }); }`)), [false, ['proxy-buffers-upstream-body']]);
    assert.deepStrictEqual(run(SHAPES.bufsXstatus(250)), [false, []]);
    assert.deepStrictEqual(run(SHAPES.dollarIdent(16000)), [false, ['proxy-buffers-upstream-body']]);
    assert.deepStrictEqual(run(SHAPES.deepWhileReader(2000)), [false, []]);
  });
});

describe('proxy-stream rules: a brace inside a header, and `$if`', () => {
  for (const hdr of ['for (const { a } of xs)', 'for (const [a, b] of Object.entries({}))', 'if (ok(r, {}))']) {
    it(`FIRES: buffered and forwarded inside \`${hdr} {\``, async () => {
      await fires(`async function h(u) {\n  const r = await fetch(u);\n  ${hdr} {\n    const b = await r.text();\n    return new Response(b, { status: r.status, headers: r.headers });\n  }\n}\n`, A);
    });
  }
  it('FIRES: `$if(...)` is a call, not a guard', async () => {
    await fires(`async function h(u) {\n  const r = await fetch(u);\n  $if(r.ok) || log.throw();\n  const b = await r.text();\n  return new Response(b, { status: r.status });\n}\n`, A);
  });
});
