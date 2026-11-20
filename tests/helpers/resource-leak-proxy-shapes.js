'use strict';

// The input shapes the proxy-stream reviews measured (src/modules/resource-leak-proxy-*.js). One definition,
// shared by tests/resource-leak-proxy-bounded.test.js (growth) and tests/resource-leak-proxy-1mb.test.js
// (the 1 MB backstop, long names, key watch): each shape maps a size n to source text.

const pre = 'async function h(req) {\n  const ac = new AbortController(); AbortSignal; fetch(x);\n';
const fn = (body) => `async function h(u, res){\n const r = await fetch(u);\n${body}\n}\n`;
// Review of c6daa6da: five uncharged quadratic paths that came back checked, and the prefix test.
const REVIEW_C = {
  nestResp: (n) => `${pre}  const r = await fetch(u);\n  const b = await r.text();\n  return ${'new Response(b, '.repeat(n)}b${')'.repeat(n)};\n}\n`,
  nestRespJson: (n) => `${pre}  const r = await fetch(u);\n  const b = await r.json();\n  return ${'new Response('.repeat(n)}b${')'.repeat(n)};\n}\n`,
  nestFetch: (n) => `${pre}  const s = await fetch(u); s.body.pipeTo(w);\n${'r = await fetch('.repeat(n)}\n}\n`,
  nestFetchClosed: (n) => `${pre}${'r = await fetch('.repeat(n)}u${')'.repeat(n)};\n}\n`,
  readsThenVars: (n) => `${pre}${'  await r.text();\n'.repeat(n)}${'  r = await fetch(u);\n'.repeat(n)}}\n`,
  bufBlocks: (n) => `${pre}  const r = await fetch(u);\n${'  { const x = await r.text(); return; }\n'.repeat(n)}}\n`,
  spans: (n) => `fetch(x); AbortSignal;\nx(${`${'a'.repeat(500)}+${'(){}'.repeat(25)}`.repeat(n)});\n`,
};
// Reviews of 9391bebb and 1416a774.
const REVIEW_AB = {
  guardedReads: (n) => `async function h(u){ const r = await fetch(u); if (!r.ok) {\n${'await r.text();\n'.repeat(n)}} return new Response("x"); }\n`,
  clearsInCatch: (n) => `async function h(u, out){\n const ctl = new AbortController();\n const t = setTimeout(() => ctl.abort(), 9);\n const r = await fetch(u, { signal: ctl.signal });\n out.write(r.body);\n try { x(); } catch (e) {\n${'if (a) {\n'.repeat(n)}${'clearTimeout(t);\n'.repeat(n)}${'}\n'.repeat(n)}}\n}\n`,
  nestedArrows: (n) => `async function h(u){ const r = await fetch(u);\n${'x(() => {\n'.repeat(n)}${'});\n'.repeat(n)} return new Response(await r.text(), { status: r.status }); }\n`,
  nestedFor: (n) => `async function h(u){ const r = await fetch(u);\n${'for (;;) {\n'.repeat(n)}${'}\n'.repeat(n)} return new Response(await r.text(), { status: r.status }); }\n`,
  declChain: (n) => { let s = 'const a0 = r.ok;\n'; for (let d = 1; d <= n; d += 1) s += `const a${d} = ${Array(100).fill(`a${d - 1}`).join(' && ')};\n`; return fn(`${s}if (a${n}) { return new Response(await r.text(), { status: r.status }); }`); },
  bufsXstatus: (n) => fn(`${Array.from({ length: n }, (_, i) => `const b${i} = await r.text();`).join('\n')}\n${'res.status(r.status);\n'.repeat(n)}`),
  dollarIdent: (n) => fn(`x = ${'a$'.repeat(n)};\nreturn new Response(await r.text(), { status: r.status });`),
  longWordLine: (n) => fn(`let q = ${'ab '.repeat(n)};\nreturn new Response(await r.text(), { status: r.status });`),
  manyFetches: (n) => fn(Array.from({ length: n }, (_, i) => `const r${i} = await fetch(u); if (!r${i}.ok) { await r${i}.text(); }`).join('\n')),
  manyIfs: (n) => fn(`${'if (a) { x(); }\n'.repeat(n)}return new Response(await r.text(), { status: r.status });`),
  ifElseChain: (n) => fn(`${'if (a) x(); else '.repeat(n)}y();\nreturn new Response(await r.text(), { status: r.status });`),
  nestedIfNoSemi: (n) => fn(`${'if (a) '.repeat(n)}{}\nreturn new Response(await r.text(), { status: r.status })`),
  readsNoSemi: (n) => fn(`${'await r.text()\n'.repeat(n)}return new Response(await r.text(), { status: r.status })`),
  loopsNoSemi: (n) => fn(`${'while (a) x()\n'.repeat(n)}const rd = r.body.getReader()\nconst ctl = new AbortController()\n`),
  timersMany: (n) => `async function h(u, out){ const ctl = new AbortController();\n${'const t = setTimeout(() => ctl.abort(), 9);\n'.repeat(n)} const r = await fetch(u, { signal: ctl.signal }); out.write(r.body);\n try { x(); } catch (e) { ${'clearTimeout(t);\n'.repeat(n)} } }\n`,
  deepParens: (n) => fn(`x = ${'('.repeat(n)}${')'.repeat(n)};\nreturn new Response(await r.text(), { status: r.status });`),
  unbalancedParens: (n) => fn(`x = ${'('.repeat(n)};\nreturn new Response(await r.text(), { status: r.status });`),
  deepBlocks: (n) => fn(`${'{\n'.repeat(n)}return new Response(await r.text(), { status: r.status });\n${'}\n'.repeat(n)}`),
  deepBlocksReads: (n) => fn(`${'{\n'.repeat(n)}${'await r.text();\n'.repeat(n)}${'}\n'.repeat(n)}`),
  ternaryReads: (n) => fn(`const ok = r.ok;\n${'x = ok ? y : await r.text();\n'.repeat(n)}`),
  inlineGuardLong: (n) => fn(`x = ${'a, '.repeat(n)}b ? c : await r.text();\n`),
  manyFns: (n) => Array.from({ length: n }, () => 'async function h(u){ const r = await fetch(u); return new Response(await r.text(), { status: r.status }); }').join('\n'),
  forwardMany: (n) => fn(`${'{ await r.text(); }\n'.repeat(n)}${'res.status(r.status).send(x);\n'.repeat(n)}`),
  deepFns31: (n) => `async function h(u){ const r = await fetch(u);\n${'x(() => {\n'.repeat(30)}${'await r.text(); y();\n'.repeat(n)}${'});\n'.repeat(30)} return new Response(await r.text(), { status: r.status }); }`,
  deepFnsWide: (n) => `async function h(u){\n${'x(async () => { const r = await fetch(u); await r.text();\n'.repeat(30)}${'q();\n'.repeat(n)}${'return new Response(await r.text(), { status: r.status }); });\n'.repeat(30)} }`,
  statusMany: (n) => fn(`return new Response(await r.text(), { status: r.status });\n${'new Response(x, { status: r.status, headers: r.headers });\n'.repeat(n)}`),
  callArgsMany: (n) => fn(`const b = await r.text();\nif (z) return;\n${`new Response(${'a,'.repeat(50)} {});\n`.repeat(n)}`),
  deepWhileReader: (n) => `async function h(u, out){\n const r = await fetch(u, { signal: AbortSignal.timeout(5) });\n const rd = r.body.getReader();\n${'while (a) {\n'.repeat(n)}${'}\n'.repeat(n)}}\n`,
  deepIfGuard: (n) => `async function h(u){\n const r = await fetch(u);\n${'if (a) {\n'.repeat(n)}${'await r.text();\n'.repeat(n)}${'}\n'.repeat(n)} return new Response("x"); }\n`,
  longGuardCond: (n) => `async function h(u){\n const r = await fetch(u);\n${`if (${'a && '.repeat(300)}r.ok) { await r.text(); }\n`.repeat(n)} return new Response(await r.text(), { status: r.status }); }\n`,
};

// Review of 892b13f1 (B1): Map keys built from a response or clone name were hashed per block walked,
// uncharged, so a name of L characters read beneath D blocks cost L x D (and above 16383 characters V8
// hashes a string by its length alone, so every long key collided). L and D grow together here.
const LONG_NAMES = {
  longName: (n, d = n) => { const L = 'a'.repeat(n); return `async function h(u){ const ${L} = await fetch(u);\n${'{\n'.repeat(d)}await ${L}.text();\n${'}\n'.repeat(d)} return new Response("x"); }\n`; },
  longClone: (n, d = n) => { const L = 'c'.repeat(n); return `async function h(u){ const r = await fetch(u); const ${L} = r.clone();\n${'{\n'.repeat(d)}await ${L}.text();\n${'}\n'.repeat(d)} return new Response("x"); }\n`; },
};

module.exports = { fn, REVIEW_C, REVIEW_AB, LONG_NAMES };
