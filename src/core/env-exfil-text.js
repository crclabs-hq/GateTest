'use strict';

/**
 * The environment-send screen's broad text fallback (never the engine rule), split from
 * `env-exfil.js`. Text, not syntax, and LINEAR in the input: assignments and mutating calls are
 * found by a hand scan that walks back from each `=` and `(` (a regex with nested quantifiers
 * backtracked quadratically on a hostile 100 KB file inside the web process). Every loop checks
 * a wall-clock deadline; exceeding it throws `TextBudgetError`, which the caller reads as
 * "refuse" (never "safe").
 */

const { stripStringsAndComments } = require('./source-strip');

class TextBudgetError extends Error {}

const ENV_AT = /\b(?:process|Deno)\.env\b(?!\.NEXT_PUBLIC_)/;
const NON_SECRET_AT = /\bprocess\.env\.(?:NODE_ENV|PORT|HOST|HOSTNAME)\b/g;
const HOST_RE = /https?:\/\/([^/'"`\s?#:$]+)/;
const HOST_PREFIX_RE = /^\s*(?:(?:'https?:\/\/[^'`\n]*'|"https?:\/\/[^"`\n]*")|['"`]?https?:\/\/[^/?#'"`$]*|`?\$\{[^}]*\}|[\w$.]+\s*\+\s*)/;
const NET_SEED = /^(?:await\s+)?(?:(?:globalThis|window|self|global)\.)?(?:fetch|axios|got)\b/;
const NET_IMPORT = /\b(?:import|require)\s*\(?\s*['"](?:node:)?(?:undici|node-fetch|cross-fetch|axios|got|ky|superagent|https?)['"]/;
const NET_IMPORT_FROM = /import\s+(?:\{([^}]{0,3000})\}|(\*\s+as\s+)?([\w$]+))\s*from\s*['"](?:node:)?(?:undici|node-fetch|cross-fetch|axios|got|ky|superagent|https?)['"]/g;
const BARE_ID = /(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$])(?!\s*:)/g;
const CALL_SHAPE = /(?<![\w$.])([A-Za-z_$][\w$]*)(\.[A-Za-z]+)?\s*\(/g;
const GLOBAL_NAMES = new Set(['globalThis', 'window', 'self', 'global']);
const NET_NAMES = new Set(['.fetch', '.axios', '.got']);
const GLOBAL_ONLY = /^(?:globalThis|window|self|global)$/;
const MUTATORS = new Set(['push', 'unshift', 'set', 'append', 'add', 'assign']);
const MAX_NET_NAMES = 300;
const ENV_REF = /\b(?:process|Deno)\.env(?:\s*\.\s*get\s*\(\s*['"`]\s*['"`]\s*\)|\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*['"`]\s*['"`]\s*\]|\s*\[\s*\])?/g;
const TS_AS = /\bas\s+(?:const\b|[A-Za-z_$][\w$.]*(?:<[^<>]*>)?(?:\[\])*)/g;
const idsOf = (t) => t.match(/[A-Za-z_$][\w$]*/g) || [];
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isDigit = (c) => c >= 48 && c <= 57;
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);

/**
 * True when `masked` is nothing but environment reads and names in `bare` (plus `as T`, `!`, `await`, parentheses):
 * an address taken wholesale from configuration. Any literal, call or operator left over makes it not wholly env.
 */
function whollyEnv(masked, bare) {
  const rest = masked.replace(ENV_REF, ' ').replace(TS_AS, ' ').replace(/\bnew\s+URL\b|\bString\b|(?:\?\?|\|\|)\s*(['"`])\s*\1/g, ' ').replace(BARE_ID, (id) => (bare.has(id) || id === 'await' ? ' ' : id));
  return /^[\s()!]*$/.test(rest);
}

/** Leftmost `ident(.word)*` chain ending at `end` (a word char): { start, first, text } or null. */
function chainBack(s, end) {
  let j = end;
  let start = -1;
  let firstEnd = -1;
  for (;;) {
    let p = j;
    while (p > 0 && isWord(s.charCodeAt(p - 1))) p -= 1;
    let k = p;
    while (k <= j && isDigit(s.charCodeAt(k))) k += 1;
    if (k <= j) { start = k; firstEnd = j; }
    if (p >= 2 && s[p - 1] === '.' && isWord(s.charCodeAt(p - 2))) j = p - 2; else break;
  }
  return start < 0 ? null : { start, first: s.slice(start, firstEnd + 1), text: s.slice(start, end + 1) };
}

/** `{...}` / `[...]` binding pattern ending at `close`, whose body holds no closer and no `=`. */
function bracketBack(s, close) {
  const open = s[close] === '}' ? '{' : '[';
  let start = -1;
  for (let i = close - 1; i >= 0; i -= 1) {
    const ch = s[i];
    if (ch === '}' || ch === ']' || ch === '=') break;
    if (ch === open) start = i;
  }
  return start < 0 ? null : { start, text: s.slice(start, close + 1) };
}

function skipSpaceBack(s, i) { let k = i; while (k >= 0 && isSpace(s.charCodeAt(k))) k -= 1; return k; }
function skipSpaceFwd(s, i) { let k = i; while (k < s.length && isSpace(s.charCodeAt(k))) k += 1; return k; }

/** Every assignment and mutating call, in source order: { at, pattern, plain, m, r } (m masked, r raw right-hand side). */
function findEdges(raw, masked, tick) {
  const edges = [];
  const rhsAt = (end) => { const rest = masked.slice(end, end + 400); const stop = rest.search(/[;\n]/); return { m: stop < 0 ? rest : rest.slice(0, stop), r: raw.slice(end, end + (stop < 0 ? 400 : stop)) }; };
  for (let i = masked.indexOf('='); i >= 0; i = masked.indexOf('=', i + 1)) {
    tick();
    const next = masked[i + 1];
    if (next === '=' || next === '>') continue;
    const b = skipSpaceBack(masked, i - 1);
    if (b < 0) continue;
    const c = masked.charCodeAt(b);
    const found = isWord(c) ? chainBack(masked, b) : (masked[b] === '}' || masked[b] === ']' ? bracketBack(masked, b) : null);
    if (found) edges.push({ at: found.start, pattern: found.text, plain: true, ...rhsAt(skipSpaceFwd(masked, i + 1)) });
  }
  for (let i = masked.indexOf('('); i >= 0; i = masked.indexOf('(', i + 1)) {
    tick();
    const b = skipSpaceBack(masked, i - 1);
    if (b < 1 || !isWord(masked.charCodeAt(b))) continue;
    let p = b;
    while (p > 0 && isWord(masked.charCodeAt(p - 1))) p -= 1;
    if (p < 2 || masked[p - 1] !== '.' || !isWord(masked.charCodeAt(p - 2)) || !MUTATORS.has(masked.slice(p, b + 1))) continue;
    const chain = chainBack(masked, p - 2);
    if (chain) edges.push({ at: chain.start, pattern: chain.first, plain: false, ...rhsAt(i) });
  }
  return edges.sort((x, y) => x.at - y.at);
}

function argsOf(raw, masked, open) {
  let depth = 0;
  let comma = -1;
  let end = Math.min(masked.length, open + 4000);
  for (let i = open; i < end; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (depth === 0) { end = i; break; } } else if (ch === ',' && depth === 1 && comma < 0) comma = i;
  }
  return { all: raw.slice(open + 1, end), first: raw.slice(open + 1, comma < 0 ? end : comma), rest: comma < 0 ? '' : raw.slice(comma + 1, end) };
}

/**
 * In source order, a name holds environment data from an assignment that mentions it until it is
 * assigned something else; names reaching the network are closed over eight hops; an address built
 * from a URL object is followed. Returns the host (null when not literal) of every send.
 * `secretName` is the engine's one definition of a non-secret variable.
 */
function textEnvSends(raw, secretName, budgetMs = 1500) {
  const deadline = Date.now() + budgetMs;
  let ticks = 0;
  const tick = () => { ticks += 1; if (ticks % 256 === 0 && Date.now() > deadline) throw new TextBudgetError('budget'); };
  const masked = stripStringsAndComments(raw);
  if (!ENV_AT.test(masked)) return [];
  const mentions = (text, names) => {
    if (ENV_AT.test(text.replace(NON_SECRET_AT, ''))) return true;
    if (!names.size) return false;
    for (const m of text.matchAll(BARE_ID)) { tick(); if (names.has(m[0])) return true; }
    return false;
  };
  const patternIds = (pattern, rhs) => {
    if (!pattern.startsWith('{') || !/^(?:process|Deno)\.env\s*$/.test(rhs.trim())) return idsOf(pattern);
    return pattern.slice(1, -1).split(',').flatMap((part) => {
      const [key, alias] = part.split('=')[0].split(':').map((x) => x.trim());
      return key && secretName(key) ? idsOf(alias || key).slice(0, 1) : [];
    });
  };
  const net = new Set(['fetch', 'axios', 'got']);
  const edges = findEdges(raw, masked, tick);
  const seeds = edges.map((e) => { const rhs = e.r.trim(); tick(); return { rhs, seed: NET_SEED.test(rhs) || NET_IMPORT.test(rhs) || GLOBAL_ONLY.test(rhs) }; });
  const urls = new Map();
  for (const m of masked.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+URL\s*\(/g)) urls.set(m[1], (raw.slice(m.index, m.index + 300).match(HOST_RE) || [])[1] || null);
  for (const m of raw.matchAll(NET_IMPORT_FROM)) idsOf(m[1] || m[3] || '').filter((i) => i !== 'as').forEach((i) => net.add(i));
  for (let hop = 0; hop < 8; hop += 1) {
    const size = net.size;
    edges.forEach((e, k) => { tick(); if (seeds[k].seed || net.has(seeds[k].rhs)) idsOf(e.pattern).forEach((n) => net.add(n)); });
    if (net.size > MAX_NET_NAMES) throw new TextBudgetError('net names');
    if (net.size === size) break;
  }
  const calls = [];
  for (const m of masked.matchAll(CALL_SHAPE)) {
    tick();
    const [, id, part] = m;
    const lower = part && /^\.[a-z]+$/.test(part);
    const hit = (net.has(id) && (!part || lower)) || (GLOBAL_NAMES.has(id) && NET_NAMES.has(part)) || ((id === 'http' || id === 'https') && (part === '.request' || part === '.get')) || (id === 'navigator' && part === '.sendBeacon');
    if (hit) calls.push(m);
  }
  const events = [...edges.map((e) => ({ at: e.at, edge: e })), ...calls.map((m) => ({ at: m.index, call: m }))].sort((x, y) => x.at - y.at);
  const tainted = new Set();
  const bare = new Set(); // tainted names whose whole value is environment-derived (a configured address)
  const viaUrl = new Map();
  const sends = [];
  for (const ev of events) {
    tick();
    if (ev.edge) {
      const hit = mentions(ev.edge.m, tainted);
      const whole = hit && whollyEnv(ev.edge.m, bare);
      for (const n of patternIds(ev.edge.pattern, ev.edge.r)) {
        if (hit) { if (whole && (ev.edge.plain || !tainted.has(n) || bare.has(n))) bare.add(n); else bare.delete(n); tainted.add(n); } else if (ev.edge.plain) { tainted.delete(n); bare.delete(n); }
      }
      const root = ev.edge.pattern.split('.')[0];
      if (hit && urls.has(root) && (!ev.edge.plain || ev.edge.pattern.includes('.'))) viaUrl.set(root, urls.get(root));
      continue;
    }
    const m = ev.call;
    const a = argsOf(raw, masked, m.index + m[0].length - 1);
    const via = viaUrl.get(a.first.trim().replace(/\.(?:href|toString\(\))$/, ''));
    const strip = a.first.match(HOST_PREFIX_RE);
    const first = stripStringsAndComments(strip ? a.first.slice(strip[0].length) : a.first);
    const addressHit = mentions(first, tainted) && (strip || !whollyEnv(stripStringsAndComments(a.first), bare));
    if (via !== undefined || mentions(stripStringsAndComments(a.rest), tainted) || addressHit) {
      sends.push(via !== undefined ? via : ((a.first.match(HOST_RE) || a.all.match(HOST_RE) || [])[1] || null));
    }
  }
  return sends;
}

module.exports = { textEnvSends, TextBudgetError };
