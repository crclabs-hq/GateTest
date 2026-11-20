'use strict';
/**
 * Reading a JavaScript file's FUNCTIONS from its masked text (strings and
 * comments blanked, offsets kept — src/core/source-strip.js): where each
 * function's head and body are, what it is called, whether it is exported or
 * owned by an object / class, which call it is an argument of, and whether it
 * is invoked on the spot. Structure only; what a caller concludes from it
 * (src/core/listener-lifetime.js: "can this registration run again?") is the
 * caller's policy.
 *
 * Bracket matching is depth counting on the masked text, so a bracket inside
 * a string or comment cannot unbalance it. Regex literals are not masked; a
 * bracket inside one can, and the worst case is a function whose span is
 * misread, which only ever withholds a conclusion built on it.
 */

const IDENT = '[A-Za-z_$][\\w$]*';
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'typeof', 'new', 'do', 'else', 'await', 'yield', 'delete', 'void', 'in', 'of', 'instanceof', 'super', 'import']);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EXPORT_TARGET_RE = /^(?:window|globalThis|self|exports|module\.exports)\.([A-Za-z_$][\w$]*)$/;

/** Index of the bracket matching the one at `openIdx`, or -1. */
function matchForward(text, openIdx) {
  const open = text[openIdx];
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** Index of the bracket opening the one that closes at `closeIdx`, or -1. */
function matchBackward(text, closeIdx) {
  const close = text[closeIdx];
  const open = close === ')' ? '(' : close === '}' ? '{' : '[';
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = text[i];
    if (ch === close) depth++;
    else if (ch === open) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function skipWs(text, i) { while (i < text.length && /\s/.test(text[i])) i++; return i; }
function skipWsBack(text, i) { while (i >= 0 && /\s/.test(text[i])) i--; return i; }

/** End of an arrow's expression body: the first `,` `;` or unbalanced closer at depth 0. */
function expressionEnd(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) return i - 1; depth--; }
    else if ((ch === ',' || ch === ';') && depth === 0) return i - 1;
  }
  return text.length - 1;
}

function paramNames(list) {
  return list.split(',').map((p) => {
    const m = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)/.exec(p);
    return m ? m[1] : null;
  });
}

/**
 * Every function in the file: `{ head, bodyStart, bodyEnd, params, name,
 * exportName, className }`. `head` is where the function expression starts
 * (what an enclosing call or `(` sees), body offsets are inclusive.
 */
function findFunctions(text) {
  const fns = [];
  const seen = new Set();
  const add = (fn) => {
    if (fn.bodyStart < 0 || fn.bodyEnd < 0 || seen.has(fn.bodyStart)) return;
    seen.add(fn.bodyStart);
    fns.push(fn);
  };

  // `function name(…) {`, `function (…) {`, `function* (…) {`
  const fnRe = new RegExp(`\\bfunction\\b\\s*\\*?\\s*(${IDENT})?\\s*\\(`, 'g');
  let m;
  while ((m = fnRe.exec(text)) !== null) {
    const parenOpen = m.index + m[0].length - 1;
    const parenClose = matchForward(text, parenOpen);
    if (parenClose < 0) continue;
    const bodyStart = skipWs(text, parenClose + 1);
    if (text[bodyStart] !== '{') continue;
    let head = m.index;
    const asyncBefore = /\basync\s*$/.exec(text.slice(Math.max(0, head - 12), head));
    if (asyncBefore) head -= asyncBefore[0].length;
    add({ head, bodyStart, bodyEnd: matchForward(text, bodyStart), params: paramNames(text.slice(parenOpen + 1, parenClose)), declName: m[1] || null });
  }

  // Arrows: `(…) => {…}`, `x => {…}`, `(…) => expr`
  const arrowRe = /=>/g;
  while ((m = arrowRe.exec(text)) !== null) {
    const before = skipWsBack(text, m.index - 1);
    let head;
    let params;
    if (text[before] === ')') {
      const open = matchBackward(text, before);
      if (open < 0) continue;
      head = open;
      params = paramNames(text.slice(open + 1, before));
    } else {
      const id = new RegExp(`(${IDENT})$`).exec(text.slice(Math.max(0, before - 80), before + 1));
      if (!id) continue;
      head = before + 1 - id[1].length;
      params = [id[1]];
    }
    const asyncBefore = /\basync\s*$/.exec(text.slice(Math.max(0, head - 12), head));
    if (asyncBefore) head -= asyncBefore[0].length;
    const after = skipWs(text, m.index + 2);
    if (text[after] === '{') add({ head, bodyStart: after, bodyEnd: matchForward(text, after), params });
    else add({ head, bodyStart: after, bodyEnd: expressionEnd(text, after), params, expression: true });
  }

  // Method shorthand in a class or object literal: `name(…) {`
  const methodRe = new RegExp(`(^|[;{},\\n])(?![ \\t]*[\\r\\n])([ \\t]*)((?:(?:async|static|get|set)\\s+)*\\*?\\s*)(${IDENT})\\s*\\(`, 'g');
  while ((m = methodRe.exec(text)) !== null) {
    const name = m[4];
    if (KEYWORDS.has(name)) continue;
    const nameAt = m.index + m[1].length + m[2].length + m[3].length;
    const parenOpen = m.index + m[0].length - 1;
    const parenClose = matchForward(text, parenOpen);
    if (parenClose < 0) continue;
    const bodyStart = skipWs(text, parenClose + 1);
    if (text[bodyStart] !== '{') continue;
    add({ head: nameAt, bodyStart, bodyEnd: matchForward(text, bodyStart), params: paramNames(text.slice(parenOpen + 1, parenClose)), methodName: name, nameAt });
  }

  for (const fn of fns) describeBinding(text, fn);
  return fns;
}

/** Name, export and owning class of a function, read from the text around its head. */
function describeBinding(text, fn) {
  const before = text.slice(Math.max(0, fn.head - 200), fn.head);
  if (fn.declName) {
    fn.name = fn.declName;
    fn.nameAt = text.indexOf(fn.declName, fn.head);
    if (/\bexport\s+(?:default\s+)?(?:async\s+)?$/.test(before)) fn.exportName = fn.declName;
    // A declaration binds its name in the enclosing scope; a named function
    // EXPRESSION (`x = function name(){}`) binds it only inside itself.
    if (/(?:^|[;{}\n])\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?$/.test(before)) {
      fn.declKind = 'function';
      fn.declAt = fn.head;
    }
    return;
  }
  if (fn.methodName) {
    fn.name = fn.methodName;
    fn.owner = enclosingOwner(text, fn.head);
    return;
  }
  let b = new RegExp(`\\b(const|let|var)\\s+(${IDENT})\\s*(?::[^=;]+)?=\\s*(?:async\\s*)?$`).exec(before);
  if (b) {
    fn.declKind = b[1];
    fn.declAt = fn.head - before.length + b.index;
    b = [b[0], b[2]].concat([]);
    b.index = fn.declAt - (fn.head - before.length);
    fn.name = b[1];
    fn.nameAt = fn.head - before.length + b.index + b[0].indexOf(b[1]);
    if (/\bexport\s+$/.test(before.slice(0, b.index))) fn.exportName = b[1];
    return;
  }
  b = new RegExp(`(${IDENT}(?:\\s*\\.\\s*${IDENT})*)\\s*=\\s*(?:async\\s*)?$`).exec(before);
  if (b) {
    const target = b[1].replace(/\s+/g, '');
    const last = target.split('.').pop();
    // `name = function(){}` with no object: binds whatever `name` already is.
    if (!target.includes('.')) fn.declKind = 'assign';
    fn.name = last;
    fn.nameAt = fn.head - before.length + b.index + b[0].lastIndexOf(last);
    const exp = EXPORT_TARGET_RE.exec(target);
    if (exp) fn.exportName = exp[1];
    return;
  }
  b = new RegExp(`(?:^|[{,\\s])(${IDENT})\\s*:\\s*(?:async\\s*)?$`).exec(before);
  if (b) {
    fn.name = b[1];
    fn.nameAt = fn.head - before.length + b.index + b[0].indexOf(b[1]);
    fn.owner = enclosingOwner(text, fn.head);
  }
}

/**
 * The object literal or class a method / property function belongs to:
 * `{ name, exportName, isClass }`, or null. A container bound to `window.X`
 * or exported carries that export to every function inside it.
 */
function enclosingOwner(text, idx) {
  let depth = 0;
  for (let i = idx - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === '}') depth++;
    else if (ch === '{') {
      if (depth > 0) { depth--; continue; }
      const before = text.slice(Math.max(0, i - 200), i);
      const cls = new RegExp(`\\bclass\\s+(${IDENT})(?:\\s+extends\\s+[^{]+)?\\s*$`).exec(before);
      if (cls) {
        const exported = /\bexport\s+(?:default\s+)?$/.test(before.slice(0, cls.index));
        return { name: cls[1], isClass: true, exportName: exported ? cls[1] : null };
      }
      const decl = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\s*(?::[^=;]+)?=\\s*$`).exec(before);
      if (decl) {
        const exported = /\bexport\s+$/.test(before.slice(0, decl.index));
        return { name: decl[1], isClass: false, exportName: exported ? decl[1] : null };
      }
      const assign = new RegExp(`(${IDENT}(?:\\s*\\.\\s*${IDENT})*)\\s*=\\s*$`).exec(before);
      if (assign) {
        const target = assign[1].replace(/\s+/g, '');
        const exp = EXPORT_TARGET_RE.exec(target);
        return { name: target.split('.').pop(), isClass: false, exportName: exp ? exp[1] : null };
      }
      return null;
    }
  }
  return null;
}

/**
 * The call a function expression is an argument of: `{ callOpen, callee,
 * argIndex }`, or null when the function is not directly an argument.
 */
function enclosingCall(text, head) {
  const prev = skipWsBack(text, head - 1);
  if (text[prev] !== '(' && text[prev] !== ',') return null;
  let depth = 0;
  let commas = 0;
  for (let i = prev; i >= 0; i--) {
    const ch = text[i];
    if (ch === ')' || ch === ']' || ch === '}') depth++;
    else if (ch === '(' || ch === '[' || ch === '{') {
      if (depth > 0) { depth--; continue; }
      if (ch !== '(') return null;
      const calleeEnd = skipWsBack(text, i - 1);
      const callee = new RegExp(`(${IDENT}(?:\\s*\\.\\s*${IDENT})*)$`).exec(text.slice(Math.max(0, calleeEnd - 200), calleeEnd + 1));
      return { callOpen: i, callee: callee ? callee[1].replace(/\s+/g, '') : null, calleeEnd, argIndex: commas };
    } else if (ch === ',' && depth === 0) commas++;
  }
  return null;
}

/** The raw text of argument `index` of the call whose `(` is at `callOpen`. */
function rawArg(masked, raw, callOpen, index) {
  const close = matchForward(masked, callOpen);
  if (close < 0) return null;
  let depth = 0;
  let start = callOpen + 1;
  let n = 0;
  for (let i = callOpen + 1; i < close; i++) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      if (n === index) return raw.slice(start, i);
      n++;
      start = i + 1;
    }
  }
  return n === index ? raw.slice(start, close) : null;
}


/** Is this function invoked where it is written — `(function(){…})()`, `(() => {…})()`, `!function(){…}()`? */
function isIife(text, fn) {
  const prev = skipWsBack(text, fn.head - 1);
  if (text[prev] === '!' || /\bvoid$/.test(text.slice(Math.max(0, prev - 4), prev + 1))) return true;
  if (text[prev] !== '(') return false;
  const after = text.slice(fn.bodyEnd + 1, fn.bodyEnd + 40);
  return /^\s*\)\s*(?:\(|\.\s*(?:call|apply)\s*\()/.test(after) || /^\s*\(/.test(after);
}

/**
 * Is offset `at` inside the body of a loop (`for`, `for await`, `while`,
 * `do`) that lies within `start..end`? A body is a `{…}` block, or the single
 * statement after the loop head up to its `;` or line end. A call there runs
 * once per iteration (review of #6978: `for await (const ev of visits()) fn(ev)`;
 * `const xhr = new …; for (;;) { xhr.addEventListener(…) }`).
 */
function insideLoop(text, start, end, at) {
  const re = /\b(?:for|while)\s*(?:await\s*)?\(|\bdo\s*\{/g;
  re.lastIndex = start;
  let m;
  while ((m = re.exec(text)) !== null && m.index < end) {
    let bodyStart;
    if (m[0].endsWith('{')) bodyStart = m.index + m[0].length - 1;
    else {
      const close = matchForward(text, m.index + m[0].length - 1);
      if (close < 0) return true; // unreadable: not proven once
      bodyStart = skipWs(text, close + 1);
    }
    let bodyEnd;
    if (text[bodyStart] === '{') bodyEnd = matchForward(text, bodyStart);
    else {
      const semi = text.indexOf(';', bodyStart);
      const nl = text.indexOf('\n', bodyStart);
      bodyEnd = [semi, nl, end].filter((n) => n >= 0).reduce((a, b) => Math.min(a, b));
    }
    if (bodyEnd < 0) return true;
    if (at >= bodyStart && at <= bodyEnd) return true;
  }
  return false;
}

module.exports = {
  IDENT, esc, matchForward, matchBackward, skipWs, skipWsBack,
  findFunctions, enclosingCall, rawArg, isIife, insideLoop,
};
