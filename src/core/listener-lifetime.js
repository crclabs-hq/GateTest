'use strict';
/**
 * "Can the code at this offset run again while the page is still open?" —
 * answered from the file's own structure, for perf:event-cleanup.
 *
 * A listener leaks when the code that registers it can run AGAIN while the
 * target it registered on is still alive: every re-run adds one more handler
 * (and keeps its closure). A registration that runs a bounded number of times
 * per page load cannot pile up, however long the page stays open, and there is
 * no unmount to remove it in. Django's admin scripts are that shape:
 *
 *   function ready(fn) { … document.addEventListener("DOMContentLoaded", fn) … }
 *   ready(function () { … Actions(actionsEls) … });          // actions.js:229-245
 *   window.Actions = function (…) { document.addEventListener("keydown", …) … }
 *
 * `Actions` runs once, from a DOMContentLoaded callback, so its document
 * listeners are the page's own, for the page's lifetime. Ten of them were a
 * blocking "memory leak" (2026-10-21 corpus, actions.js:108-236).
 *
 * The same walk keeps the cases that DO pile up:
 *
 *   - a handler of a REPEATING event (`turbo:load`, `formset:added`, a click)
 *     re-runs on every event — rails guides.js registers document listeners
 *     from `document.addEventListener(event, …)` where `event` is
 *     `'turbo:load'` once Turbo is on the page, i.e. on every Turbo visit;
 *   - a function exported to the page (`window.X = …`, `export`) that another
 *     source file calls — django inlines.js re-runs `DateTimeShortcuts.init()`
 *     on every "add another" row, and each run adds `document` keyup
 *     listeners for every date input again;
 *   - a function nobody in the file calls (a component, `mount()`, a hook
 *     callback handed to a framework) — its caller is unknown, so it may run
 *     any number of times.
 *
 * The default answer is "can run again": a wrong "bounded" silences a real
 * leak, a wrong "unbounded" is the finding the rule always gave.
 *
 * Structure is read from the MASKED text (strings and comments blanked,
 * offsets preserved — src/core/source-strip.js), event names from the RAW
 * text at the same offsets.
 */

const IDENT = '[A-Za-z_$][\\w$]*';
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'typeof', 'new', 'do', 'else', 'await', 'yield', 'delete', 'void', 'in', 'of', 'instanceof', 'super', 'import']);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Methods that run a callback synchronously, once per element of a finite
// collection, while the caller runs (`items.forEach(cb)`, `Array.from(x, cb)`,
// jQuery's `$(sel).each(cb)`): bounded exactly when the caller is. Only as a
// METHOD — a bare `every(cb)` is some function of the file's own, judged as one.
const SYNC_ITERATOR_METHODS = new Set(['forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'reduce', 'reduceRight', 'flatMap', 'each', 'from']);
// Callbacks run at most once per call: a promise settling (methods), one
// timer tick or frame (platform globals, bare or on window/globalThis/self).
// Bounded exactly when the call is. (`setInterval` repeats and is
// deliberately absent.)
const ONCE_PER_CALL_METHODS = new Set(['then', 'catch', 'finally']);
const ONCE_PER_CALL_GLOBALS = new Set(['setTimeout', 'requestAnimationFrame', 'queueMicrotask', 'requestIdleCallback']);
// Events the platform fires once per document.
const ONE_SHOT_EVENTS = new Set(['DOMContentLoaded', 'load']);
const GLOBAL_RECEIVER_RE = /^(?:window|document|self|globalThis)$/;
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
  const methodRe = new RegExp(`(^|[;{},\\n])([ \\t]*)((?:(?:async|static|get|set)\\s+)*\\*?\\s*)(${IDENT})\\s*\\(`, 'g');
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
    return;
  }
  if (fn.methodName) {
    fn.name = fn.methodName;
    fn.owner = enclosingOwner(text, fn.head);
    return;
  }
  let b = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\s*(?::[^=;]+)?=\\s*(?:async\\s*)?$`).exec(before);
  if (b) {
    fn.name = b[1];
    fn.nameAt = fn.head - before.length + b.index + b[0].indexOf(b[1]);
    if (/\bexport\s+$/.test(before.slice(0, b.index))) fn.exportName = b[1];
    return;
  }
  b = new RegExp(`(${IDENT}(?:\\s*\\.\\s*${IDENT})*)\\s*=\\s*(?:async\\s*)?$`).exec(before);
  if (b) {
    const target = b[1].replace(/\s+/g, '');
    const last = target.split('.').pop();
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

/** `{ once: true }` or an event the platform fires once per document. */
function isOneShotRegistration(masked, raw, callOpen, receiver) {
  const opts = rawArg(masked, raw, callOpen, 2);
  if (opts && /\bonce\s*:\s*true\b/.test(opts)) return true;
  const evt = rawArg(masked, raw, callOpen, 0);
  const lit = evt && /^\s*(["'`])([\w:-]+)\1\s*$/.exec(evt);
  if (!lit || !ONE_SHOT_EVENTS.has(lit[2])) return false;
  // `load` is once per document on the window / document; on an <img> or an
  // XHR it fires per load.
  return lit[2] === 'DOMContentLoaded' || !receiver || GLOBAL_RECEIVER_RE.test(receiver);
}

function isIife(text, fn) {
  const prev = skipWsBack(text, fn.head - 1);
  if (text[prev] === '!' || /\bvoid$/.test(text.slice(Math.max(0, prev - 4), prev + 1))) return true;
  if (text[prev] !== '(') return false;
  const after = text.slice(fn.bodyEnd + 1, fn.bodyEnd + 40);
  return /^\s*\)\s*(?:\(|\.\s*(?:call|apply)\s*\()/.test(after) || /^\s*\(/.test(after);
}

/**
 * Is offset `idx` inside the part of `fn` a once-guard protects? The guard is
 * the body's first statement, and it covers only what it guards (review of
 * #6978: listeners AFTER the guard's `}` run on every call):
 *   `if (!started) { started = true; … }` — offsets inside that block;
 *   `if (started) return; started = true; …` — offsets after that prefix.
 */
function onceGuardCovers(text, fn, idx) {
  const start = fn.bodyStart + 1;
  const body = text.slice(start, Math.min(fn.bodyEnd, fn.bodyStart + 400));
  const block = new RegExp(`^\\s*if\\s*\\(\\s*!\\s*(${IDENT})\\s*\\)\\s*\\{\\s*\\1\\s*=\\s*true\\b`).exec(body);
  if (block) {
    const open = start + block[0].indexOf('{');
    const close = matchForward(text, open);
    return close > 0 && idx > open && idx < close;
  }
  const prefix = new RegExp(`^\\s*if\\s*\\(\\s*(${IDENT})\\s*\\)\\s*\\{?\\s*return\\b[^;}]*;?\\s*\\}?\\s*\\1\\s*=\\s*true\\b`).exec(body);
  return Boolean(prefix) && idx >= start + prefix[0].length;
}

/**
 * @param {string} masked  source with strings/comments blanked, offsets kept
 * @param {string} raw     the same source, unmasked (event names live in strings)
 * @param {object} [opts]
 * @param {(name: string) => boolean} [opts.isExternallyReferenced]
 *   does another (non-test) source file of the project name this export?
 *   Absent: an export is assumed to be called from elsewhere.
 */
function createLifetimeOracle(masked, raw = masked, opts = {}) {
  const text = masked;
  const rawText = raw.length === masked.length ? raw : masked;
  const externallyReferenced = opts.isExternallyReferenced || (() => true);
  const fns = findFunctions(text);
  const memo = new Map();
  const byName = new Map();
  for (const fn of fns) {
    if (!fn.name) continue;
    if (!byName.has(fn.name)) byName.set(fn.name, []);
    byName.get(fn.name).push(fn);
  }

  const innermost = (idx) => {
    let best = null;
    for (const fn of fns) {
      // A block body starts at its `{`; an expression body (`() => fn()`)
      // starts at its first token, which is inside it.
      const inside = (fn.expression ? fn.bodyStart <= idx : fn.bodyStart < idx) && idx <= fn.bodyEnd;
      if (inside && (!best || fn.bodyStart > best.bodyStart)) best = fn;
    }
    return best;
  };

  function positionBounded(idx, depth) {
    if (depth > 12) return false;
    const fn = innermost(idx);
    if (!fn) return true;
    if (onceGuardCovers(text, fn, idx)) return true;
    return fnBounded(fn, depth + 1);
  }

  // Does every use of parameter `p` inside `g` invoke it at most once per
  // call of `g` — a direct call, or a one-shot event registration, made by
  // `g` ITSELF? A use inside a function nested in `g` (a turbo:load arrow, a
  // setInterval callback) runs whenever that function runs (review of #6978).
  function paramInvokedOnce(g, p) {
    if (!p) return false;
    const body = text.slice(g.bodyStart, g.bodyEnd + 1);
    const re = new RegExp(`(?<![\\w$.])${esc(p)}(?![\\w$])`, 'g');
    let m;
    let uses = 0;
    while ((m = re.exec(body)) !== null) {
      uses++;
      const at = g.bodyStart + m.index;
      if (innermost(at) !== g) return false;
      if (/^\s*\(/.test(text.slice(at + p.length, at + p.length + 4))) continue;
      const call = enclosingCall(text, at);
      if (call && call.argIndex === 1 && /(?:^|\.)addEventListener$/.test(call.callee || '')
        && isOneShotRegistration(text, rawText, call.callOpen, call.callee.split('.').slice(0, -1).join('.'))) continue;
      return false;
    }
    return uses > 0;
  }

  function argumentBounded(call, depth) {
    const callee = call.callee || '';
    const last = callee.split('.').pop();
    if (last === 'addEventListener') {
      if (call.argIndex !== 1) return false;
      const receiver = callee.split('.').slice(0, -1).join('.');
      return isOneShotRegistration(text, rawText, call.callOpen, receiver);
    }
    // jQuery's DOM-ready: `$(fn)`, `jQuery(fn)`, `$(document).ready(fn)`.
    if ((callee === '$' || callee === 'jQuery') && call.argIndex === 0) return true;
    if (callee === 'ready' && call.argIndex === 0) {
      const recv = text.slice(Math.max(0, call.calleeEnd - 5 - 40), call.calleeEnd - 4);
      if (/(?:\$|jQuery)\s*\(\s*document\s*\)\s*\.\s*$/.test(recv)) return true;
    }
    // `a.b.forEach(` or `$(sel).each(` / `fetch(u).then(`: a method call.
    const calleeStart = call.calleeEnd - callee.length + 1;
    const isMethod = callee.includes('.') || /[)\]]\s*\.\s*$/.test(text.slice(Math.max(0, calleeStart - 40), calleeStart));
    const globalCall = !callee.includes('.') || /^(?:window|globalThis|self)\.[\w$]+$/.test(callee);
    if (isMethod && (SYNC_ITERATOR_METHODS.has(last) || ONCE_PER_CALL_METHODS.has(last))) return positionBounded(call.callOpen, depth);
    if (globalCall && ONCE_PER_CALL_GLOBALS.has(last)) return positionBounded(call.callOpen, depth);
    // A same-file helper that calls its callback at most once per call
    // (actions.js `ready(fn)`): bounded when this call is.
    if (callee && !callee.includes('.')) {
      const defs = byName.get(callee) || [];
      if (defs.length === 1 && paramInvokedOnce(defs[0], defs[0].params[call.argIndex])) return positionBounded(call.callOpen, depth);
    }
    return false;
  }

  function referencesBounded(fn, depth) {
    const owner = fn.owner;
    const isCtor = owner && owner.isClass && fn.name === 'constructor';
    const refName = isCtor ? owner.name : fn.name;
    const exportName = fn.exportName || (owner && owner.exportName) || null;
    if (exportName && externallyReferenced(exportName)) return false;
    // A method of a container exported to the page under a name another file uses.
    if (owner && !owner.isClass && owner.exportName == null) {
      const winExport = new RegExp(`\\b(?:window|globalThis|self)\\s*\\.\\s*(${IDENT})\\s*=\\s*${esc(owner.name)}\\b`).exec(text);
      if (winExport && externallyReferenced(winExport[1])) return false;
    }
    const re = new RegExp(`(?<![\\w$])${esc(refName)}(?![\\w$])`, 'g');
    let m;
    let refs = 0;
    while ((m = re.exec(text)) !== null) {
      const at = m.index;
      if (at === fn.nameAt) continue;
      if (isCtor && owner && text.slice(Math.max(0, at - 8), at).match(/\bclass\s+$/)) continue;
      const lineStart = text.lastIndexOf('\n', at) + 1;
      const lineEnd = text.indexOf('\n', at);
      const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
      // `window.X = X;` / `export { X }` — the export itself, judged above.
      if (new RegExp(`^\\s*(?:window|globalThis|self|exports|module\\.exports)\\s*\\.\\s*${IDENT}\\s*=\\s*${esc(refName)}\\s*;?\\s*$`).test(line)) continue;
      if (/^\s*export\s*\{[^}]*\}\s*;?\s*$/.test(line)) { if (externallyReferenced(refName)) return false; continue; }
      refs++;
      const after = text.slice(at + refName.length, at + refName.length + 4);
      if (/^\s*\(/.test(after)) {
        if (isCtor && !/\bnew\s+$/.test(text.slice(Math.max(0, at - 10), at))) return false;
        if (!positionBounded(at, depth)) return false;
        continue;
      }
      // Passed as a value: bounded only as the handler of a one-shot event or
      // the callback of a bounded iteration.
      let start = at;
      const qual = new RegExp(`(${IDENT}\\s*\\.\\s*)+$`).exec(text.slice(Math.max(0, at - 120), at));
      if (qual) start = at - qual[0].length;
      const call = enclosingCall(text, start);
      if (!call) return false;
      if (!argumentBounded(call, depth)) return false;
    }
    return refs > 0;
  }

  function fnBounded(fn, depth) {
    if (memo.has(fn)) return memo.get(fn);
    memo.set(fn, false); // a cycle is "unbounded" until proven otherwise
    let verdict = false;
    if (isIife(text, fn)) verdict = positionBounded(fn.head, depth);
    else {
      const call = enclosingCall(text, fn.head);
      if (call) verdict = argumentBounded(call, depth);
      else if (fn.name) verdict = referencesBounded(fn, depth);
    }
    memo.set(fn, verdict);
    return verdict;
  }

  return {
    /** True when the code at `idx` runs a bounded number of times per page load. */
    runsBoundedly(idx) { return positionBounded(idx, 0); },
    /**
     * True when the code at `idx` runs while the script itself is being
     * evaluated: top level, or only inside immediately-invoked functions —
     * before a `<head>` script returns control to the parser.
     */
    runsAtEvaluation(idx) {
      for (let fn = innermost(idx); fn; fn = innermost(fn.head)) {
        if (!isIife(text, fn)) return false;
      }
      return true;
    },
    /** The innermost function containing `idx`, or null at top level. */
    enclosingFunction(idx) { return innermost(idx); },
    /** Every function found, with its name and body offsets. */
    functions() { return fns; },
  };
}

module.exports = { createLifetimeOracle, findFunctions };
