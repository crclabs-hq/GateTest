'use strict';

// The proxy-stream rules (src/modules/resource-leak-proxy-*.js) must cost at most the budget on any input
// and never come back checked after super-linear work. Reviews of 9391bebb, 1416a774 and c6daa6da each
// found a new uncharged scan, so this file holds the guarantee in three ways:
//   1. a source rule: no proxy module calls a text method (test, exec, slice, indexOf, ...) on
//      non-constant text except through resource-leak-proxy-budget.js, which charges what it reads;
//   2. a growth test for every shape a review measured;
//   3. a backstop: every review shape at about 1 MB takes under 2 s of CPU, and when it comes back
//      checked its time grows no faster than ~linearly from 1/8 of that size.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');

const MODULES = path.join(__dirname, '../src/modules');
const TEXT_METHODS = new Set(['test', 'exec', 'match', 'matchAll', 'search', 'replace', 'replaceAll', 'indexOf', 'lastIndexOf',
  'includes', 'slice', 'split', 'startsWith', 'endsWith', 'trim', 'trimStart', 'trimEnd', 'substring', 'substr']);

/** Text that cannot grow with the input: a literal, a literal array, one character (`s[i]`), or `s[i] || ''`. */
function constantText(n) {
  if (!n) return true;
  if (n.type === 'Literal') return true;
  if (n.type === 'TemplateLiteral') return n.expressions.length === 0;
  if (n.type === 'ArrayExpression') return n.elements.every((e) => e && e.type === 'Literal');
  if (n.type === 'MemberExpression') return n.computed && n.property.type !== 'Literal';
  if (n.type === 'LogicalExpression') return constantText(n.left) && constantText(n.right);
  return false;
}

/** Direct text-method calls on non-constant text in `src`, outside the budget helper bound to `helper`. */
function uncharged(src, helper) {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed
      && TEXT_METHODS.has(n.callee.property.name) && !(n.callee.object.type === 'Identifier' && n.callee.object.name === helper)) {
      const text = n.callee.property.name === 'test' || n.callee.property.name === 'exec' ? n.arguments[0] : n.callee.object;
      if (!constantText(text)) out.push(`${n.loc.start.line}: ${src.slice(n.start, n.end).slice(0, 80)}`);
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v.type === 'string') walk(v);
    }
  };
  walk(acorn.parse(src, { ecmaVersion: 'latest', locations: true }));
  return out;
}

describe('proxy-stream rules: every text scan is charged', () => {
  const files = fs.readdirSync(MODULES).filter((f) => /^resource-leak-proxy-.+\.js$/.test(f) && f !== 'resource-leak-proxy-budget.js');
  it('the proxy modules are all here', () => {
    assert.deepStrictEqual(files.sort(), ['resource-leak-proxy-forward.js', 'resource-leak-proxy-guard.js', 'resource-leak-proxy-index.js',
      'resource-leak-proxy-spans.js', 'resource-leak-proxy-stream.js']);
  });
  for (const f of files) {
    it(`${f} scans text only through resource-leak-proxy-budget.js`, () => {
      const src = fs.readFileSync(path.join(MODULES, f), 'utf8');
      const bound = /const (\w+) = require\('\.\/resource-leak-proxy-budget'\);/.exec(src);
      assert.ok(bound, `${f} does not import the budget helper`);
      assert.deepStrictEqual(uncharged(src, bound[1]), []);
    });
  }
  it('CONTROL: the rule sees a direct scan', () => {
    const src = "const B = require('./resource-leak-proxy-budget');\nfunction f(own, i) { /x/.test(own[i]); B.slice(b, own, 0, 1); return own.slice(i).indexOf('y') + /z/.exec(own); }\n";
    assert.deepStrictEqual(uncharged(src, 'B').length, 3);
  });
});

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

describe('proxy-stream rules: the c6daa6da review shapes grow linearly and are judged', () => {
  const SIZES = { nestResp: [500, 4000], nestRespJson: [500, 4000], nestFetch: [500, 4000], readsThenVars: [500, 4000], bufBlocks: [500, 4000], spans: [25, 200] };
  for (const [shape, sizes] of Object.entries(SIZES)) {
    it(`${shape} grows linearly`, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = REVIEW_C[shape](n);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes });
    });
  }
  it('CONTROL: at the sizes the review measured, each comes back judged, with no finding', () => {
    for (const [shape, n] of [['nestResp', 16000], ['nestRespJson', 16000], ['nestFetch', 16000], ['readsThenVars', 16000], ['bufBlocks', 16000], ['spans', 1600]]) {
      const r = scanProxyStream(REVIEW_C[shape](n), 'src/a.ts');
      assert.deepStrictEqual([shape, r.notChecked, r.findings.length], [shape, false, 0]);
    }
  });
});

describe('proxy-stream rules: every review shape at 1 MB is bounded', () => {
  const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  const timed = (src) => { const t = cpu(); const r = scanProxyStream(src, 'src/a.ts'); return { ms: cpu() - t, r }; };
  const all = { ...REVIEW_AB, ...REVIEW_C };
  for (const [shape, mk] of Object.entries(all)) {
    it(`${shape}: under 2 s of CPU at 1 MB, and linear when judged`, () => {
      const unit = Math.max(1, mk(2).length - mk(1).length);
      const n = Math.max(8, Math.round((1 << 20) / unit));
      const big = timed(mk(n));
      assert.ok(big.ms < 2000, `${shape}: ${Math.round(big.ms)} ms of CPU at ${n} (${mk(n).length} bytes)`);
      if (big.r.notChecked) return;
      const small = mk(Math.max(1, Math.round(n / 8)));
      const best = Math.min(...[0, 1, 2].map(() => timed(small).ms));
      // A backstop beside the growth tests: 8x the input may cost at most 8^1.5 (22.6x) the time, with 5 ms of clock grain.
      assert.ok(big.ms < 22.6 * best + 5, `${shape}: judged at 1 MB but ${Math.round(big.ms)} ms vs ${best.toFixed(1)} ms at 1/8`);
    });
  }
});
