'use strict';
/**
 * Bun's hidden fetch deadline: a long `fetch` cut short at 300 s.
 *
 * Bun's `fetch` throws `TimeoutError: The operation timed out.` once 300 s
 * pass with no byte from the server, headers or body, whatever `signal` the
 * caller passes, so a longer `AbortSignal.timeout(ms)` or an AbortController
 * timer never fires first. It is an idle limit, not a total one: a response
 * that keeps sending lives as long as it needs. The one opt-out is Bun's
 * RequestInit extension `timeout: false`. Measured on Bun 1.3.14 against a
 * unix-socket server:
 *   - no answer for 330 s:                         fails at 300.002 s
 *   - headers at once, then a byte every 10 s:     completes at 330.025 s
 *   - headers and a byte, then 330 s of silence:   fails at 300.002 s
 * and with `timeout: false` the first returns at 330.001 s.
 *
 * So it reaches a call that can be silent for five minutes: a long-poll that
 * answers only when something finishes, or a stream with a quiet stretch. A
 * deadline written over 300 s therefore still cannot apply to a silent call,
 * which is why the literal-deadline case below is reported as certain.
 *
 * It caused two incidents in ccantynz/Gluecron.com, both a call that is
 * silent until something slow finishes:
 *   - 2026-09-30, runner /exec: every CI step over 5 min failed while the
 *     runner was still executing it;
 *   - 2026-11-01, the Incus operation wait (`/wait?timeout=900`, a unix
 *     socket): the golden image build went RED with the create still running.
 * Tallrig carried the same shape in four deploy calls written as 10 and
 * 30 minutes. Gluecron's own selfcheck rule is `fetch-hidden-deadline`
 * (src/lib/selfcheck/rules/fetch-timeout.ts); this is the same rule for any
 * repository GateTest scans.
 *
 * A call is reported when its init is an object literal (read through `as` /
 * `satisfies` casts and parentheses) that does not opt out and either
 *   - has a `unix` option (a local daemon: Docker, Incus — where long-polls,
 *     silent until an operation finishes, live; `unix` exists only in Bun's
 *     fetch), or
 *   - has `signal: AbortSignal.timeout(<n>)` where n is a numeric literal, or
 *     a product/sum of literals (`10 * 60 * 1000`), over 300 000 ms.
 * Opting out is `timeout: false`, a spread of `NO_FETCH_TIMEOUT` or of
 * `fetchDeadline(...)`, or a spread whose every branch does
 * (`...(c ? NO_FETCH_TIMEOUT : { timeout: false })`). A spread this cannot
 * see into (`...init`, a variable, another call) may carry the opt-out and
 * counts as one; an init that is a variable is not judged at all. A
 * conditional spread with a plain-literal branch (`...(c ? {} : {...})`) is
 * read for what it is: one branch keeps Bun's deadline.
 *
 * Everything is read on the masked source (strings, comments and template
 * bodies blanked, offsets kept), so browser code shipped inside a template
 * literal, and prose about fetch, never matches.
 */

const { stripStringsAndComments } = require('./source-strip');
const { honoured } = require('./inline-markers');

/** What Bun does when nothing says otherwise. */
const BUN_FETCH_DEFAULT_TIMEOUT_MS = 300000;

/** A line (or the line above a call) carrying this marker is skipped. */
const OPT_OUT_MARKER = 'bun-timeout-ok';

const IDENT_CHAR = /[\w$]/;
const OPEN = { '(': ')', '[': ']', '{': '}' };

/** Index of the bracket closing the one at `open`, or -1. */
function matching(code, open) {
  const want = OPEN[code[open]];
  if (!want) return -1;
  const stack = [want];
  for (let i = open + 1; i < code.length; i += 1) {
    const ch = code[i];
    if (OPEN[ch]) stack.push(OPEN[ch]);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** Ranges of `code[s, e)` split on `sep` at bracket depth 0. */
function splitTop(code, s, e, sep) {
  const out = [];
  let depth = 0;
  let from = s;
  for (let i = s; i < e; i += 1) {
    const ch = code[i];
    if (OPEN[ch]) depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) { out.push([from, i]); from = i + 1; }
  }
  out.push([from, e]);
  return out;
}

function trim(code, s, e) {
  while (s < e && /\s/.test(code[s])) s += 1;
  while (e > s && /\s/.test(code[e - 1])) e -= 1;
  return [s, e];
}

/** Position of a depth-0 `as` / `satisfies` keyword in `code[s, e)`, or -1. */
function topLevelCast(code, s, e) {
  let depth = 0;
  for (let i = s; i < e; i += 1) {
    const ch = code[i];
    if (OPEN[ch]) { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || (i > s && IDENT_CHAR.test(code[i - 1]))) continue;
    for (const kw of ['as', 'satisfies']) {
      if (code.startsWith(kw, i) && /\s/.test(code[i + kw.length] || '') && i > s && /[\s)\]}]/.test(code[i - 1])) return i;
    }
  }
  return -1;
}

/** Strip `as T`, `satisfies T`, `<T>x` and wrapping parentheses. */
function unwrap(code, s, e) {
  for (;;) {
    [s, e] = trim(code, s, e);
    if (s >= e) return [s, e];
    if (code[s] === '(' && matching(code, s) === e - 1) { s += 1; e -= 1; continue; }
    if (code[s] === '<') {
      // `<RequestInit>{ ... }`: a type assertion before the expression.
      let depth = 0; let j = s;
      for (; j < e; j += 1) {
        if (code[j] === '<') depth += 1;
        else if (code[j] === '>') { depth -= 1; if (depth === 0) break; }
      }
      if (j < e && depth === 0) { s = j + 1; continue; }
    }
    const cast = topLevelCast(code, s, e);
    if (cast >= 0) { e = cast; continue; }
    return [s, e];
  }
}

function isObjectLiteral(code, s, e) {
  return code[s] === '{' && matching(code, s) === e - 1;
}

/** `cond ? a : b` at depth 0 of `code[s, e)`: the `?` and `:` positions, or null. */
function topLevelTernary(code, s, e) {
  let depth = 0;
  let q = -1;
  let nested = 0;
  for (let i = s; i < e; i += 1) {
    const ch = code[i];
    if (OPEN[ch]) { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (ch === '?') {
      if (code[i + 1] === '.' || code[i + 1] === '?' || code[i - 1] === '?') continue;
      if (q < 0) q = i; else nested += 1;
    } else if (ch === ':' && q >= 0) {
      if (nested === 0) return [q, i];
      nested -= 1;
    }
  }
  return null;
}

/** The literal's properties: `{ spread: [s, e] }` or `{ name, value: [s, e] | null }`. */
function properties(code, raw, s, e) {
  const props = [];
  for (const [ps, pe] of splitTop(code, s + 1, e - 1, ',')) {
    const [a, b] = trim(code, ps, pe);
    if (a >= b) continue;
    if (code.startsWith('...', a)) { props.push({ spread: [a + 3, b] }); continue; }
    const colon = splitTop(code, a, b, ':');
    if (colon.length > 1) {
      const name = raw.slice(a, colon[0][1]).trim().replace(/^['"`]|['"`]$/g, '');
      props.push({ name, value: [colon[0][1] + 1, b] });
    } else {
      props.push({ name: raw.slice(a, b).trim(), value: null });
    }
  }
  return props;
}

/** Does this spread turn Bun's deadline off? 'yes' | 'no' | 'unknown' (counts as yes). */
function spreadOptsOut(code, raw, s, e) {
  [s, e] = unwrap(code, s, e);
  const text = code.slice(s, e);
  if (isObjectLiteral(code, s, e)) return literalOptsOut(code, raw, s, e) ? 'yes' : 'no';
  const tern = topLevelTernary(code, s, e);
  if (tern) {
    const a = spreadOptsOut(code, raw, tern[0] + 1, tern[1]);
    const b = spreadOptsOut(code, raw, tern[1] + 1, e);
    if (a === 'yes' && b === 'yes') return 'yes';
    if (a === 'no' || b === 'no') return a === 'unknown' || b === 'unknown' ? 'unknown' : 'no';
    return 'unknown';
  }
  if (/^[\w$.]+$/.test(text)) return /(?:^|\.)NO_FETCH_TIMEOUT$/.test(text) ? 'yes' : 'unknown';
  const call = /^([\w$.]+)\s*\(/.exec(text);
  if (call && matching(code, s + call[0].length - 1) === e - 1) {
    return /(?:^|\.)fetchDeadline$/.test(call[1]) ? 'yes' : 'unknown';
  }
  return 'unknown';
}

/** Has this init literal turned Bun's deadline off (or may it have)? */
function literalOptsOut(code, raw, s, e) {
  return properties(code, raw, s, e).some((p) => {
    if (p.spread) return spreadOptsOut(code, raw, p.spread[0], p.spread[1]) !== 'no';
    return p.name === 'timeout' && p.value && code.slice(p.value[0], p.value[1]).trim() === 'false';
  });
}

/** Value of `1_800_000`, `10 * 60 * 1000`, `(5 + 5) * 60_000`; null for anything else. */
function constantMs(text) {
  const src = text.replace(/_/g, '');
  if (!/^[\d\s+*().]+$/.test(src)) return null;
  let i = 0;
  const ws = () => { while (src[i] === ' ' || src[i] === '\t' || src[i] === '\n') i += 1; };
  const atom = () => {
    ws();
    if (src[i] === '(') { i += 1; const v = sum(); ws(); if (src[i] !== ')') return NaN; i += 1; return v; }
    const m = /^\d+(?:\.\d+)?/.exec(src.slice(i));
    if (!m) return NaN;
    i += m[0].length;
    return Number(m[0]);
  };
  const product = () => { let v = atom(); ws(); while (src[i] === '*') { i += 1; v *= atom(); ws(); } return v; };
  function sum() { let v = product(); ws(); while (src[i] === '+') { i += 1; v += product(); ws(); } return v; }
  const v = sum();
  ws();
  return i === src.length && Number.isFinite(v) ? v : null;
}

/** `signal: AbortSignal.timeout(<constant>)` over 300 s, as ms, or null. */
function literalDeadlineOver(code, raw, s, e) {
  const sig = properties(code, raw, s, e).find((p) => p.name === 'signal' && p.value);
  if (!sig) return null;
  const [a, b] = trim(code, sig.value[0], sig.value[1]);
  const m = /^AbortSignal\s*\.\s*timeout\s*\(/.exec(code.slice(a, b));
  if (!m || matching(code, a + m[0].length - 1) !== b - 1) return null;
  const ms = constantMs(raw.slice(a + m[0].length, b - 1));
  return ms !== null && ms > BUN_FETCH_DEFAULT_TIMEOUT_MS ? ms : null;
}

/**
 * Every `fetch` in `content` that can outlive Bun's hidden 300 s without
 * opting out: `[{ line, kind: 'unix' | 'deadline', ms }]` (1-based lines).
 *
 * @param {string} content JS / TS source
 * @returns {{ line: number, kind: 'unix'|'deadline', ms: number|null }[]}
 */
function findHiddenDeadlines(content) {
  const raw = String(content);
  const code = stripStringsAndComments(raw);
  const rawLines = raw.split(/\r?\n/);
  const lineStarts = [0];
  for (let i = 0; i < raw.length; i += 1) if (raw[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (idx) => {
    let lo = 0; let hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };

  const hits = [];
  const re = /\bfetch\s*\(/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    const before = code.slice(Math.max(0, m.index - 40), m.index);
    if (/\bfunction[\s*]*$/.test(before)) continue; // `function fetch(` is a declaration
    const open = m.index + m[0].length - 1;
    const close = matching(code, open);
    if (close < 0) continue;
    if (/^\s*(?::[^;{]*)?\{/.test(code.slice(close + 1, close + 200)) && !/[=(,:?]\s*$/.test(before)) {
      // `fetch(req) {` / `async fetch(req): Promise<Response> {` — a method definition.
      continue;
    }
    const args = splitTop(code, open + 1, close, ',');
    if (args.length < 2) continue;
    const [s, e] = unwrap(code, args[1][0], args[1][1]);
    if (!isObjectLiteral(code, s, e) || literalOptsOut(code, raw, s, e)) continue;
    const unix = properties(code, raw, s, e).some((p) => p.name === 'unix');
    const over = literalDeadlineOver(code, raw, s, e);
    if (!unix && over === null) continue;
    const line = lineOf(m.index);
    if (honoured('bun-timeout-ok', (rawLines[line - 1] || '').includes(OPT_OUT_MARKER) || (rawLines[line - 2] || '').includes(OPT_OUT_MARKER))) continue;
    hits.push({ line, kind: over !== null ? 'deadline' : 'unix', ms: over });
  }
  return hits;
}

/**
 * Does the code under this manifest run on Bun? Any of: `packageManager:
 * "bun@…"`, an `engines.bun`, a script that runs `bun` / `bunx`, `@types/bun`
 * or `bun-types` in the dependencies, or a `bun.lock` / `bun.lockb` /
 * `bunfig.toml` beside the manifest.
 *
 * @param {{ dir: string, json: object } | null} manifest from `nearestManifest`
 * @param {(rel: string) => boolean} exists repo-relative existence check
 */
function manifestRunsOnBun(manifest, exists) {
  if (!manifest) return false;
  const json = manifest.json || {};
  if (typeof json.packageManager === 'string' && /^bun@/.test(json.packageManager)) return true;
  if (json.engines && json.engines.bun) return true;
  const scripts = json.scripts && typeof json.scripts === 'object' ? Object.values(json.scripts) : [];
  if (scripts.some((cmd) => typeof cmd === 'string' && /(?:^|[\s;&|(])bunx?(?:\s|$)/.test(cmd))) return true;
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = json[field];
    if (deps && typeof deps === 'object' && (deps['@types/bun'] || deps['bun-types'])) return true;
  }
  const dir = manifest.dir ? `${manifest.dir}/` : '';
  return ['bun.lock', 'bun.lockb', 'bunfig.toml'].some((f) => exists(`${dir}${f}`));
}

module.exports = {
  BUN_FETCH_DEFAULT_TIMEOUT_MS,
  OPT_OUT_MARKER,
  findHiddenDeadlines,
  manifestRunsOnBun,
  constantMs,
};
