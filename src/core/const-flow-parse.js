'use strict';
/**
 * Expression tokenizer and parser for the constant-flow engine
 * (src/core/const-flow.js). One small grammar shared by Python and Java: the
 * subset a constant can be built from (literals, names, attribute and call
 * and index chains, arithmetic, comparisons, boolean operators, conditional
 * expressions, list and dict literals, `new T(...)`, casts). Anything outside
 * it makes `parseExpr` return null, and the caller then treats the whole
 * expression as UNKNOWN (never as a constant): the engine only ever proves
 * "this is a constant", so a construct it cannot read can only cost it a proof.
 *
 * AST nodes: { t: 'num'|'str'|'unk'|'name'|'attr'|'call'|'idx'|'slice'|'bin'|
 * 'un'|'cmp'|'bool'|'cond'|'list'|'dict'|'new'|'cast' , ... }.
 */

const PY_PREFIX = /^[rRbBuUfF]{1,2}$/;
const OPS3 = ['**=', '//=', '...', '<<=', '>>='];
const OPS2 = ['**', '//', '==', '!=', '<=', '>=', '&&', '||', '->', '::', '+=', '-=', '*=', '/=', '%=', ':=', '<<', '>>', '|=', '&=', '^='];
const UNESCAPE = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', 0: '\0' };

function readString(src, i, quote, raw, triple) {
  const close = triple ? quote.repeat(3) : quote;
  let out = '';
  let k = i;
  while (k < src.length) {
    if (src.startsWith(close, k)) return { value: out, end: k + close.length };
    const ch = src[k];
    if (ch === '\\' && k + 1 < src.length) {
      const nx = src[k + 1];
      out += raw ? ch + nx : (UNESCAPE[nx] !== undefined ? UNESCAPE[nx] : ch + nx);
      k += 2;
      continue;
    }
    if (ch === '\n' && !triple) return null;
    out += ch;
    k += 1;
  }
  return null;
}

/** Tokens of `src`, or null when it holds something this grammar cannot read. */
function tokenize(src, lang) {
  const toks = [];
  let i = 0;
  let line = 1;
  const push = (tok) => toks.push({ ...tok, line });
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { if (ch === '\n') line += 1; i += 1; continue; }
    if (lang === 'py' && ch === '#') break;
    if (lang === 'java' && src.startsWith('//', i)) break;
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(src[i + 1] || ''))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|\d[\d_]*\.?\d*(?:[eE][+-]?\d+)?|\.\d+)[LlFfDd]?/.exec(src.slice(i));
      push({ t: 'num', v: Number(m[0].replace(/_/g, '').replace(/[LlFfDd]$/, '')) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
      const id = m[0];
      const q = src[i + id.length];
      if (lang === 'py' && PY_PREFIX.test(id) && (q === '"' || q === "'")) {
        const raw = /[rR]/.test(id);
        const triple = src.startsWith(q.repeat(3), i + id.length);
        const s = readString(src, i + id.length + (triple ? 3 : 1), q, raw, triple);
        if (!s) return null;
        push(/[fFbB]/.test(id) ? { t: 'unk' } : { t: 'str', v: s.value });
        i = s.end;
        continue;
      }
      push({ t: 'id', v: id });
      i += id.length;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = lang === 'py' && src.startsWith(ch.repeat(3), i);
      const s = readString(src, i + (triple ? 3 : 1), ch, false, triple);
      if (!s) return null;
      push({ t: 'str', v: s.value, char: lang === 'java' && ch === "'" });
      i = s.end;
      continue;
    }
    const op = OPS3.find((o) => src.startsWith(o, i)) || OPS2.find((o) => src.startsWith(o, i)) || ch;
    push({ t: 'op', v: op });
    i += op.length;
  }
  return toks;
}

const BIN_PY = [['+', '-'], ['*', '/', '//', '%']];
const BIN_JAVA = [['+', '-'], ['*', '/', '%']];
const CMP_PY = ['<', '>', '<=', '>=', '==', '!='];
const PRIMS = new Set(['int', 'char', 'long', 'double', 'boolean', 'byte', 'short', 'float']);

class Parser {
  constructor(toks, lang) { this.toks = toks; this.i = 0; this.lang = lang; }
  peek(o = 0) { return this.toks[this.i + o]; }
  isOp(v, o = 0) { const t = this.peek(o); return Boolean(t) && t.t === 'op' && t.v === v; }
  isId(v, o = 0) { const t = this.peek(o); return Boolean(t) && t.t === 'id' && t.v === v; }
  next() { const t = this.toks[this.i]; this.i += 1; return t; }
  fail() { throw new SyntaxError('unreadable'); }
  expectOp(v) { if (!this.isOp(v)) this.fail(); this.i += 1; }

  parseTop() {
    const e = this.lang === 'py' ? this.pyTernary() : this.javaTernary();
    if (this.i < this.toks.length) this.fail();
    return e;
  }

  pyTernary() {
    const a = this.pyOr();
    if (!this.isId('if')) return a;
    this.i += 1;
    const c = this.pyOr();
    if (!this.isId('else')) this.fail();
    this.i += 1;
    return { t: 'cond', c, a, b: this.pyTernary() };
  }
  pyOr() {
    let l = this.pyAnd();
    while (this.isId('or')) { this.i += 1; l = { t: 'bool', op: 'or', l, r: this.pyAnd() }; }
    return l;
  }
  pyAnd() {
    let l = this.pyNot();
    while (this.isId('and')) { this.i += 1; l = { t: 'bool', op: 'and', l, r: this.pyNot() }; }
    return l;
  }
  pyNot() {
    if (this.isId('not')) { this.i += 1; return { t: 'un', op: '!', e: this.pyNot() }; }
    return this.pyCmp();
  }
  pyCmp() {
    const l = this.arith(0);
    let op = null;
    const t = this.peek();
    if (t && t.t === 'op' && CMP_PY.includes(t.v)) { op = t.v; this.i += 1; }
    else if (this.isId('in')) { op = 'in'; this.i += 1; }
    else if (this.isId('not') && this.isId('in', 1)) { op = 'not in'; this.i += 2; }
    if (!op) return l;
    return { t: 'cmp', op, l, r: this.arith(0) };
  }

  javaTernary() {
    const c = this.javaOr();
    if (!this.isOp('?')) return c;
    this.i += 1;
    const a = this.javaTernary();
    this.expectOp(':');
    return { t: 'cond', c, a, b: this.javaTernary() };
  }
  javaOr() {
    let l = this.javaAnd();
    while (this.isOp('||')) { this.i += 1; l = { t: 'bool', op: 'or', l, r: this.javaAnd() }; }
    return l;
  }
  javaAnd() {
    let l = this.javaCmp();
    while (this.isOp('&&')) { this.i += 1; l = { t: 'bool', op: 'and', l, r: this.javaCmp() }; }
    return l;
  }
  javaCmp() {
    const l = this.arith(0);
    const t = this.peek();
    if (!t || t.t !== 'op' || !CMP_PY.includes(t.v)) return l;
    this.i += 1;
    return { t: 'cmp', op: t.v, l, r: this.arith(0) };
  }

  arith(level) {
    const table = this.lang === 'py' ? BIN_PY : BIN_JAVA;
    if (level >= table.length) return this.unary();
    let l = this.arith(level + 1);
    for (;;) {
      const t = this.peek();
      if (!t || t.t !== 'op' || !table[level].includes(t.v)) return l;
      this.i += 1;
      l = { t: 'bin', op: t.v, l, r: this.arith(level + 1) };
    }
  }

  unary() {
    if (this.isOp('-') || this.isOp('+')) { const op = this.next().v; return { t: 'un', op, e: this.unary() }; }
    if (this.lang === 'java' && this.isOp('!')) { this.i += 1; return { t: 'un', op: '!', e: this.unary() }; }
    if (this.lang === 'java' && this.isOp('(') && this.looksLikeCast()) {
      this.i += 1;
      let last = '';
      while (!this.isOp(')')) { if (this.peek().t === 'id') last = this.peek().v; this.i += 1; }
      this.i += 1;
      return { t: 'cast', prim: PRIMS.has(last), e: this.unary() };
    }
    return this.postfix(this.atom());
  }

  looksLikeCast() {
    let k = 1;
    const parts = [];
    while (this.peek(k) && !this.isOp(')', k)) {
      const t = this.peek(k);
      if (t.t === 'id') parts.push(t.v);
      else if (!(t.t === 'op' && (t.v === '.' || t.v === '<' || t.v === '>' || t.v === ','))) return false;
      k += 1;
    }
    if (!this.peek(k) || !parts.length) return false;
    const last = parts[parts.length - 1];
    const typeLike = PRIMS.has(last) || /^[A-Z]/.test(last);
    const after = this.peek(k + 1);
    return typeLike && Boolean(after) && (after.t === 'id' || after.t === 'str' || after.t === 'num' || (after.t === 'op' && (after.v === '(' || after.v === '!')));
  }

  atom() {
    const t = this.next();
    if (!t) this.fail();
    if (t.t === 'num') return { t: 'num', v: t.v };
    if (t.t === 'unk') return { t: 'unk' };
    if (t.t === 'str') {
      let v = t.v;
      while (this.lang === 'py' && this.peek() && this.peek().t === 'str') v += this.next().v;
      return { t: 'str', v };
    }
    if (t.t === 'id') return this.identAtom(t.v);
    if (t.v === '(') {
      const e = this.lang === 'py' ? this.pyTernary() : this.javaTernary();
      this.expectOp(')');
      return e;
    }
    if (this.lang === 'py' && t.v === '[') return this.pyList();
    if (this.lang === 'py' && t.v === '{') return this.pyDict();
    return this.fail();
  }

  identAtom(id) {
    if (this.lang === 'py' && (id === 'True' || id === 'False')) return { t: 'num', v: id === 'True', bool: true };
    if (this.lang === 'java' && (id === 'true' || id === 'false')) return { t: 'num', v: id === 'true', bool: true };
    if (this.lang === 'py' && id === 'lambda') this.fail();
    if (this.lang === 'java' && id === 'new') return this.javaNew();
    return { t: 'name', n: id };
  }

  javaNew() {
    const parts = [];
    let depth = 0;
    while (this.peek() && !(depth === 0 && this.isOp('('))) {
      const t = this.next();
      if (t.t === 'op' && t.v === '<') depth += 1;
      else if (t.t === 'op' && t.v === '>') depth -= 1;
      else if (t.t === 'op' && t.v === '[') this.fail();
      else if (t.t === 'id' && depth === 0) parts.push(t.v);
    }
    return { t: 'new', cls: parts[parts.length - 1] || '', args: this.callArgs().args };
  }

  pyList() {
    const items = [];
    while (!this.isOp(']')) {
      items.push(this.pyTernary());
      if (this.isId('for')) this.fail();
      if (this.isOp(',')) this.i += 1; else if (!this.isOp(']')) this.fail();
    }
    this.i += 1;
    return { t: 'list', items };
  }
  pyDict() {
    const pairs = [];
    while (!this.isOp('}')) {
      const k = this.pyTernary();
      this.expectOp(':');
      pairs.push([k, this.pyTernary()]);
      if (this.isId('for')) this.fail();
      if (this.isOp(',')) this.i += 1; else if (!this.isOp('}')) this.fail();
    }
    this.i += 1;
    return { t: 'dict', pairs };
  }

  callArgs() {
    this.expectOp('(');
    const args = [];
    const kw = {};
    while (!this.isOp(')')) {
      if (this.isOp('*') || this.isOp('**')) this.fail();
      if (this.peek() && this.peek().t === 'id' && this.isOp('=', 1) && this.lang === 'py') {
        const name = this.next().v;
        this.i += 1;
        kw[name] = this.pyTernary();
      } else {
        args.push(this.lang === 'py' ? this.pyTernary() : this.javaTernary());
        if (this.isId('for')) this.fail();
      }
      if (this.isOp(',')) this.i += 1; else if (!this.isOp(')')) this.fail();
    }
    this.i += 1;
    return { args, kw };
  }

  postfix(e) {
    let cur = e;
    for (;;) {
      if (this.isOp('.') && this.peek(1) && this.peek(1).t === 'id') {
        cur = { t: 'attr', o: cur, n: this.peek(1).v };
        this.i += 2;
      } else if (this.isOp('(')) {
        const { args, kw } = this.callArgs();
        cur = { t: 'call', f: cur, args, kw };
      } else if (this.isOp('[')) {
        this.i += 1;
        cur = this.subscript(cur);
      } else return cur;
    }
  }

  subscript(o) {
    const parse = () => (this.lang === 'py' ? this.pyTernary() : this.javaTernary());
    let lo = null;
    if (!this.isOp(':')) lo = parse();
    if (this.isOp(':')) {
      this.i += 1;
      const hi = this.isOp(']') ? null : parse();
      this.expectOp(']');
      return { t: 'slice', o, lo, hi };
    }
    this.expectOp(']');
    return { t: 'idx', o, i: lo };
  }
}

/** AST of a token list (a single expression), or null when it is not readable. */
function parseTokens(toks, lang) {
  if (!toks || !toks.length) return null;
  try { return new Parser(toks, lang).parseTop(); } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

/** AST of `src` (a single expression), or null when it is not readable. */
const parseExpr = (src, lang) => parseTokens(tokenize(src, lang), lang);

module.exports = { tokenize, parseExpr, parseTokens };
