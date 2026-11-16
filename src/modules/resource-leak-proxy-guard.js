/**
 * Guard evaluation for the proxy-stream rules (resource-leak-proxy-stream.js).
 *
 * A guard before a body read only protects a stream when it points the right
 * way. Mentioning a content type is not enough: `ct !== "application/json"`
 * admits every stream, `ct.includes("text/html") || ct.startsWith("text/")`
 * admits them too, and `if (len && len > MAX) return` lets a stream (which has
 * no length) fall through. So a condition is EVALUATED for one scenario, a
 * successful text/event-stream answer from the upstream:
 *
 *   upstream.ok === true, upstream.status === 200,
 *   upstream.headers.get("content-type") === "text/event-stream",
 *   upstream.headers.get("content-length") === null
 *
 * Three-valued: anything the evaluator cannot read (another object, a call to
 * an unknown function, a header read from the request) is UNKNOWN, and an
 * UNKNOWN guard protects nothing. Only a small expression grammar is read
 * (literals, identifiers declared earlier in the function, member access,
 * calls of a few pure string/number builtins, ! + - unary, comparison, && ||
 * ?? and ?:). Nothing is executed: a user regex literal is compiled only to
 * test the 17-character scenario string.
 */

'use strict';

const UNKNOWN = Symbol('unknown');
const RESP = Symbol('upstream-response');
const HEADERS = Symbol('upstream-headers');
const STREAM_TYPE = 'text/event-stream';
const MAX_TOKENS = 400;
const MAX_DEPTH = 6;

const PUNCT = ['?.', '===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '!', '<', '>', '(', ')', '[', ']', '.', ',', '+', '-', '?', ':'];
const OPERAND_BEFORE = new Set(['(', ',', '!', '&&', '||', '??', '?', ':', '===', '!==', '==', '!=', '<', '>', '<=', '>=', '+', '-']);

/** Tokens of an expression, or null when it holds anything outside the grammar. */
function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    if (out.length > MAX_TOKENS) return null;
    const ch = src[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (src.startsWith('//', i)) { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue; }
    if (src.startsWith('/*', i)) { const e = src.indexOf('*/', i + 2); if (e < 0) return null; i = e + 2; continue; }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1; let s = '';
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\') { s += src[j + 1] || ''; j += 2; continue; }
        if (ch === '`' && src[j] === '$' && src[j + 1] === '{') return null;
        s += src[j]; j += 1;
      }
      if (j >= src.length) return null;
      out.push({ t: 'lit', v: s }); i = j + 1; continue;
    }
    if (ch === '/' && (out.length === 0 || OPERAND_BEFORE.has(out[out.length - 1].t))) {
      const r = /^\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([gimsuy]*)/.exec(src.slice(i, i + 300));
      if (!r) return null;
      let re;
      try { re = new RegExp(r[1], r[2].replace('g', '')); } catch { return null; } // not a regex this grammar reads
      out.push({ t: 'lit', v: re }); i += r[0].length; continue;
    }
    const num = /^(?:\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(src.slice(i, i + 40));
    if (num) { out.push({ t: 'lit', v: Number(num[0].replace(/_/g, '')) }); i += num[0].length; continue; }
    const id = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 200));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    const p = PUNCT.find((q) => src.startsWith(q, i));
    if (!p) return null;
    out.push({ t: p }); i += p.length;
  }
  return out;
}

const isPrim = (v) => v === null || v === undefined || ['string', 'number', 'boolean'].includes(typeof v);
const truth = (v) => (v === UNKNOWN ? UNKNOWN : (v === RESP || v === HEADERS || v instanceof RegExp || Array.isArray(v) ? true : Boolean(v)));

const STRING_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'toLowerCase', 'toUpperCase', 'trim', 'split', 'slice', 'match', 'toString']);
const BUILTINS = {
  Number: (a) => Number(a), parseInt: (a, b) => parseInt(a, b), parseFloat: (a) => parseFloat(a), String: (a) => String(a), Boolean: (a) => Boolean(a),
};

/**
 * Evaluate `src` in the stream scenario. `env.resp` is the upstream variable; `env.decl(name)` returns the
 * initializer text of a local declared before the guard, or null.
 * @returns {true|false|symbol} truthiness of the condition, or UNKNOWN
 */
function streamTruth(src, env, depth = 0) {
  return truth(evaluate(src, env, depth));
}

function evaluate(src, env, depth) {
  if (depth > MAX_DEPTH) return UNKNOWN;
  const toks = tokenize(src);
  if (!toks || !toks.length) return UNKNOWN;
  let k = 0;
  const peek = () => (toks[k] ? toks[k].t : null);
  const eat = (t) => { if (peek() !== t) throw new GuardSyntax(); k += 1; };

  function primary() {
    const tok = toks[k];
    if (!tok) throw new GuardSyntax();
    k += 1;
    if (tok.t === 'lit') return tok.v;
    if (tok.t === '(') { const v = ternary(); eat(')'); return v; }
    if (tok.t !== 'id') throw new GuardSyntax();
    const name = tok.v;
    if (name === 'true') return true;
    if (name === 'false') return false;
    if (name === 'null') return null;
    if (name === 'undefined') return undefined;
    if (name === env.resp) return RESP;
    if (Object.prototype.hasOwnProperty.call(BUILTINS, name)) return { builtin: name };
    const init = env.decl(name);
    return init === null ? UNKNOWN : evaluate(init, env, depth + 1);
  }

  function member(obj, prop) {
    if (obj === UNKNOWN) return UNKNOWN;
    if (obj === RESP) return prop === 'ok' ? true : prop === 'status' ? 200 : prop === 'headers' ? HEADERS : UNKNOWN;
    if (obj === HEADERS) return prop === 'get' ? { method: 'get', self: HEADERS } : UNKNOWN;
    if (obj instanceof RegExp) return prop === 'test' ? { method: 'test', self: obj } : UNKNOWN;
    if (typeof obj === 'string') {
      if (prop === 'length') return obj.length;
      return STRING_METHODS.has(prop) ? { method: prop, self: obj } : UNKNOWN;
    }
    if (Array.isArray(obj)) return prop === 'length' ? obj.length : UNKNOWN;
    return UNKNOWN;
  }

  function header(name) {
    if (typeof name !== 'string') return UNKNOWN;
    const n = name.toLowerCase();
    if (n === 'content-type') return STREAM_TYPE;
    if (n === 'content-length') return null;
    return UNKNOWN;
  }

  function call(fn, args) {
    if (fn === UNKNOWN || !fn || typeof fn !== 'object') return UNKNOWN;
    if (args.some((a) => a === UNKNOWN)) return UNKNOWN;
    if (fn.builtin) return args.every(isPrim) ? BUILTINS[fn.builtin](...args) : UNKNOWN;
    if (fn.method === 'get' && fn.self === HEADERS) return header(args[0]);
    if (fn.method === 'test') return typeof args[0] === 'string' ? fn.self.test(args[0]) : UNKNOWN;
    if (typeof fn.self === 'string') {
      if (fn.method === 'match') return args[0] instanceof RegExp ? fn.self.match(args[0]) : UNKNOWN;
      if (!args.every(isPrim)) return UNKNOWN;
      return String.prototype[fn.method].apply(fn.self, args);
    }
    return UNKNOWN;
  }

  function postfix() {
    let v = primary();
    for (;;) {
      const t = peek();
      if (t === '.' || t === '?.') {
        k += 1;
        if (t === '?.' && peek() === '(') { k += 1; const args = argList(); v = v === null || v === undefined ? undefined : call(v, args); continue; }
        if (t === '?.' && peek() === '[') { k += 1; const key = ternary(); eat(']'); v = v === null || v === undefined ? undefined : index(v, key); continue; }
        const id = toks[k];
        if (!id || id.t !== 'id') throw new GuardSyntax();
        k += 1;
        v = t === '?.' && (v === null || v === undefined) ? undefined : member(v, id.v);
      } else if (t === '[') {
        k += 1; const key = ternary(); eat(']'); v = index(v, key);
      } else if (t === '(') {
        k += 1; v = call(v, argList());
      } else return v;
    }
  }

  function index(obj, key) {
    if (obj === HEADERS) return header(key);
    if (Array.isArray(obj) && typeof key === 'number') return obj[key];
    if (typeof obj === 'string' && typeof key === 'number') return obj[key];
    return UNKNOWN;
  }

  function argList() {
    const args = [];
    if (peek() === ')') { k += 1; return args; }
    for (;;) {
      args.push(ternary());
      if (peek() === ',') { k += 1; continue; }
      eat(')');
      return args;
    }
  }

  function unary() {
    const t = peek();
    if (t === '!') { k += 1; const v = truth(unary()); return v === UNKNOWN ? UNKNOWN : !v; }
    if (t === '+' || t === '-') { k += 1; const v = unary(); if (!isPrim(v)) return UNKNOWN; return t === '+' ? +v : -v; }
    if (t === 'id' && toks[k].v === 'typeof') { k += 1; const v = unary(); return isPrim(v) ? typeof v : UNKNOWN; }
    return postfix();
  }

  const REL = new Set(['<', '>', '<=', '>=']);
  const EQ = new Set(['===', '!==', '==', '!=']);
  function compare(a, op, b) {
    if (!isPrim(a) || !isPrim(b)) return UNKNOWN;
    switch (op) {
      case '<': return a < b;
      case '>': return a > b;
      case '<=': return a <= b;
      case '>=': return a >= b;
      case '===': return a === b;
      case '!==': return a !== b;
      // Loose equality between primitives only, so no user code can run.
      case '==': return a == b;
      default: return a != b;
    }
  }
  function relational() {
    let v = unary();
    while (REL.has(peek())) { const op = peek(); k += 1; v = compare(v, op, unary()); }
    return v;
  }
  function equality() {
    let v = relational();
    while (EQ.has(peek())) { const op = peek(); k += 1; v = compare(v, op, relational()); }
    return v;
  }
  function and() {
    let v = equality();
    while (peek() === '&&') {
      k += 1;
      const r = equality();
      const tv = truth(v);
      if (tv === false) continue;
      if (tv === true) { v = r; continue; }
      v = truth(r) === false ? false : UNKNOWN;
    }
    return v;
  }
  function or() {
    let v = and();
    while (peek() === '||' || peek() === '??') {
      const op = peek(); k += 1;
      const r = and();
      if (op === '??') { v = v === UNKNOWN ? UNKNOWN : (v === null || v === undefined ? r : v); continue; }
      const tv = truth(v);
      if (tv === true) continue;
      if (tv === false) { v = r; continue; }
      v = truth(r) === true ? true : UNKNOWN;
    }
    return v;
  }
  function ternary() {
    const c = or();
    if (peek() !== '?') return c;
    k += 1; const a = ternary(); eat(':'); const b = ternary();
    const tc = truth(c);
    return tc === UNKNOWN ? UNKNOWN : (tc ? a : b);
  }

  try {
    const v = ternary();
    return k === toks.length ? v : UNKNOWN;
  } catch (e) {
    if (e instanceof GuardSyntax) return UNKNOWN;
    throw e;
  }
}

class GuardSyntax extends Error {}

module.exports = { streamTruth, UNKNOWN };
