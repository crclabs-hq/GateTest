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

const { IDENT, esc, matchForward, matchBackward, findFunctions, enclosingCall, rawArg, isIife, insideLoop } = require('./js-functions');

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

/**
 * The flag of the once-guard that protects offset `idx` in `fn`, or null. The guard is
 * the body's first statement, and it covers only what it guards (review of
 * #6978: listeners AFTER the guard's `}` run on every call):
 *   `if (!started) { started = true; … }` — offsets inside that block;
 *   `if (started) return; started = true; …` — offsets after that prefix.
 */
/**
 * Is `flag` only ever set to `true` in this file (its declaration aside)? A
 * guard whose flag is reset (`stop(){ started = false }` on
 * turbo:before-visit) re-arms, and the guarded block runs again (review of
 * #6978, round 2). Any other assignment, compound assignment or ++/-- means
 * the guard is not proven.
 */
function flagOnlySetTrue(text, flag) {
  const re = new RegExp(`(?<![\\w$.])${esc(flag)}\\s*(?:(\\+\\+|--)|(\\|\\|=|&&=|\\?\\?=|[-+*/%&|^]=|<<=|>>>?=|\\*\\*=)|=(?![=>]))`, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] || m[2]) return false;
    const before = text.slice(Math.max(0, m.index - 8), m.index);
    if (/\b(?:let|var|const)\s+$/.test(before)) continue;
    if (!/^\s*true\b/.test(text.slice(re.lastIndex, re.lastIndex + 12))) return false;
  }
  return true;
}

function onceGuardCovers(text, fn, idx) {
  const start = fn.bodyStart + 1;
  const body = text.slice(start, Math.min(fn.bodyEnd, fn.bodyStart + 400));
  const block = new RegExp(`^\\s*if\\s*\\(\\s*!\\s*(${IDENT})\\s*\\)\\s*\\{\\s*\\1\\s*=\\s*true\\b`).exec(body);
  if (block) {
    if (!flagOnlySetTrue(text, block[1])) return null;
    const open = start + block[0].indexOf('{');
    const close = matchForward(text, open);
    return close > 0 && idx > open && idx < close ? block[1] : null;
  }
  const prefix = new RegExp(`^\\s*if\\s*\\(\\s*(${IDENT})\\s*\\)\\s*\\{?\\s*return\\b[^;}]*;?\\s*\\}?\\s*\\1\\s*=\\s*true\\b`).exec(body);
  return prefix && idx >= start + prefix[0].length && flagOnlySetTrue(text, prefix[1]) ? prefix[1] : null;
}

/**
 * Does the script open with a "use strict" directive (after whitespace and
 * comments)? A linear scan: a regex over leading comments backtracks
 * across every later `*\/` in a file full of doc comments.
 */
function startsWithUseStrict(raw) {
  let i = 0;
  for (;;) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw.startsWith('//', i)) { const nl = raw.indexOf('\n', i); if (nl < 0) return false; i = nl + 1; continue; }
    if (raw.startsWith('/*', i)) { const end = raw.indexOf('*/', i + 2); if (end < 0) return false; i = end + 2; continue; }
    return /^["']use strict["']/.test(raw.slice(i, i + 13));
  }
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

  // innermost(idx): of the functions whose body contains idx, the one with the
  // greatest bodyStart (the first listed on a tie). A block body starts at its
  // `{`, so idx must be past it; an expression body (`() => fn()`) starts at its
  // first token, which is inside it. Answered in O(log n) from the functions
  // sorted by (bodyStart, reverse source order) and a max-bodyEnd tree over
  // them: the rightmost entry at or before idx whose body still reaches idx.
  // (A linear scan per call site made a 3200-function file quadratic.)
  const order = fns.map((fn, i) => i).sort((a, b) => fns[a].bodyStart - fns[b].bodyStart || b - a);
  let size = 1;
  while (size < order.length) size *= 2;
  const reach = new Float64Array(2 * size).fill(-Infinity);
  order.forEach((fi, pos) => { reach[size + pos] = fns[fi].bodyEnd; });
  for (let i = size - 1; i >= 1; i--) reach[i] = Math.max(reach[2 * i], reach[2 * i + 1]);
  // Rightmost position <= limit whose bodyEnd >= idx, or -1.
  const rightmostReaching = (limit, idx) => {
    const walk = (node, lo, hi) => {
      if (lo > limit || reach[node] < idx) return -1;
      if (lo === hi) return lo;
      const mid = (lo + hi) >> 1;
      const right = walk(2 * node + 1, mid + 1, hi);
      return right >= 0 ? right : walk(2 * node, lo, mid);
    };
    return walk(1, 0, size - 1);
  };
  const innermost = (idx) => {
    // Last position whose bodyStart <= idx.
    let lo = 0;
    let hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (fns[order[mid]].bodyStart <= idx) lo = mid + 1; else hi = mid;
    }
    for (let limit = lo - 1; limit >= 0;) {
      const pos = rightmostReaching(limit, idx);
      if (pos < 0) return null;
      const fn = fns[order[pos]];
      if (fn.expression || fn.bodyStart < idx) return fn;
      limit = pos - 1; // a block body that starts exactly at idx does not contain it
    }
    return null;
  };

  // A classic (non-module) script shares its top-level bindings with every
  // other script on the page: a flag declared there with var/let/const — or
  // never declared — is a page global another file can reset (review of
  // #6978, round 3). Such a guard holds only when no other file names the
  // flag. A module's or a CommonJS file's bindings are private to it.
  const isModule = /(?:^|[;\n{}])\s*(?:import\s*[\w{*]|import\s*\(|export\s)|\bmodule\.exports\b|\bexports\.[\w$]+\s*=|\brequire\s*\(/.test(text);
  const strict = startsWithUseStrict(rawText);
  let depthPrefix = null;
  const braceDepth = (idx) => {
    if (!depthPrefix) {
      depthPrefix = new Int32Array(text.length + 1);
      let d = 0;
      for (let i = 0; i < text.length; i++) {
        depthPrefix[i] = d;
        if (text[i] === '{') d++;
        else if (text[i] === '}') d--;
      }
      depthPrefix[text.length] = d;
    }
    return depthPrefix[idx];
  };
  // The declaration of `name` in this file: { kind, at }, or kind 'undeclared'.
  const declarations = new Map();
  const declarationOf = (name) => {
    if (!declarations.has(name)) {
      const d = new RegExp(`\\b(var|let|const|class|function)\\s+${esc(name)}\\b`).exec(text);
      declarations.set(name, d ? { kind: d[1], at: d.index } : { kind: 'undeclared', at: -1 });
    }
    return declarations.get(name);
  };
  // Is this binding shared with every other classic script on the page? A
  // `var` outside any function, a top-level let/const/class/function, a
  // function declared in a block of a sloppy-mode script (Annex B hoists
  // it), and an undeclared name all are; a module's bindings never are.
  function isPageGlobal(kind, at) {
    if (isModule) return false;
    if (kind === 'undeclared') return true;
    if (innermost(at)) return false;
    if (kind === 'var') return true;
    if (kind === 'function') return braceDepth(at) === 0 || !strict;
    return braceDepth(at) === 0;
  }
  function flagIsPrivate(flag) {
    if (isModule) return true;
    const decl = declarationOf(flag);
    return !isPageGlobal(decl.kind, decl.at) || !externallyReferenced(flag);
  }

  // Three answers, ordered by how much they prove: B_ the code runs a bounded
  // number of times, U_ nothing shows it (the caller is unknown: an export
  // another file mentions, a function nobody here calls, a callback handed to
  // a call this file cannot read), R_ the file shows it running again (a handler
  // of a repeating event, a timer callback, a callback invoked from one, a loop).
  // `runsBoundedly` is B_; `provenRepeating` is R_ - U_ is "can run again" for the
  // quiet rules and "no evidence" for the blocking ones.
  const B_ = 0;
  const U_ = 1;
  const R_ = 2;
  const worse = (a, b) => (b > a ? b : a);

  function positionStatus(idx, depth) {
    if (depth > 12) return U_;
    const fn = innermost(idx);
    if (!fn) return B_;
    const flag = onceGuardCovers(text, fn, idx);
    if (flag && flagIsPrivate(flag)) return B_;
    return fnStatus(fn, depth + 1);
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
      if (insideLoop(text, g.bodyStart, g.bodyEnd, at)) return false;
      if (/^\s*\(/.test(text.slice(at + p.length, at + p.length + 4))) continue;
      const call = enclosingCall(text, at);
      if (call && call.argIndex === 1 && /(?:^|\.)addEventListener$/.test(call.callee || '')
        && isOneShotRegistration(text, rawText, call.callOpen, call.callee.split('.').slice(0, -1).join('.'))) continue;
      return false;
    }
    return uses > 0;
  }

  // A use of `p` in `g` that runs again: inside a loop of `g`, or inside a
  // function nested in `g` that itself repeats (a turbo:load arrow, a
  // setInterval callback).
  function paramRepeats(g, p, depth) {
    if (!p) return false;
    const body = text.slice(g.bodyStart, g.bodyEnd + 1);
    const re = new RegExp(`(?<![\\w$.])${esc(p)}(?![\\w$])`, 'g');
    let m;
    while ((m = re.exec(body)) !== null) {
      const at = g.bodyStart + m.index;
      if (innermost(at) === g) { if (insideLoop(text, g.bodyStart, g.bodyEnd, at)) return true; continue; }
      if (positionStatus(at, depth) === R_) return true;
    }
    return false;
  }

  function argumentStatus(call, depth) {
    const callee = call.callee || '';
    const last = callee.split('.').pop();
    if (last === 'addEventListener') {
      if (call.argIndex !== 1) return U_;
      const receiver = callee.split('.').slice(0, -1).join('.');
      return isOneShotRegistration(text, rawText, call.callOpen, receiver) ? B_ : R_;
    }
    // jQuery's DOM-ready: `$(fn)`, `jQuery(fn)`, `$(document).ready(fn)`.
    if ((callee === '$' || callee === 'jQuery') && call.argIndex === 0) return B_;
    if (callee === 'ready' && call.argIndex === 0) {
      const recv = text.slice(Math.max(0, call.calleeEnd - 5 - 40), call.calleeEnd - 4);
      if (/(?:\$|jQuery)\s*\(\s*document\s*\)\s*\.\s*$/.test(recv)) return B_;
    }
    // `a.b.forEach(` or `$(sel).each(` / `fetch(u).then(`: a method call.
    const calleeStart = call.calleeEnd - callee.length + 1;
    const isMethod = callee.includes('.') || /[)\]]\s*\.\s*$/.test(text.slice(Math.max(0, calleeStart - 40), calleeStart));
    const globalCall = !callee.includes('.') || /^(?:window|globalThis|self)\.[\w$]+$/.test(callee);
    if (isMethod && (SYNC_ITERATOR_METHODS.has(last) || ONCE_PER_CALL_METHODS.has(last))) return positionStatus(call.callOpen, depth);
    if (globalCall && ONCE_PER_CALL_GLOBALS.has(last)) return positionStatus(call.callOpen, depth);
    // A timer that repeats calls its callback on every tick.
    if (globalCall && (last === 'setInterval' || last === 'requestAnimationFrame')) return R_;
    // A same-file helper that calls its callback at most once per call
    // (actions.js `ready(fn)`): bounded when this call is.
    if (callee && !callee.includes('.')) {
      const defs = byName.get(callee) || [];
      if (defs.length === 1) {
        const p = defs[0].params[call.argIndex];
        if (paramInvokedOnce(defs[0], p)) return positionStatus(call.callOpen, depth);
        if (paramRepeats(defs[0], p, depth)) return R_;
      }
    }
    return U_;
  }

  function referencesStatus(fn, depth) {
    const owner = fn.owner;
    const isCtor = owner && owner.isClass && fn.name === 'constructor';
    const refName = isCtor ? owner.name : fn.name;
    let exportName = fn.exportName || (owner && owner.exportName) || null;
    // A function bound to a page global of a classic script can be called by
    // any other script, exactly like a `window.X =` export (round 3).
    if (!exportName && fn.declKind && !isModule) {
      const decl = fn.declKind === 'assign' ? declarationOf(fn.name) : { kind: fn.declKind, at: fn.declAt };
      if (isPageGlobal(decl.kind, decl.at)) exportName = fn.name;
    }
    if (exportName && externallyReferenced(exportName)) return U_;
    // A method of a container exported to the page under a name another file uses.
    if (owner && !owner.isClass && owner.exportName == null) {
      const winExport = new RegExp(`\\b(?:window|globalThis|self)\\s*\\.\\s*(${IDENT})\\s*=\\s*${esc(owner.name)}\\b`).exec(text);
      if (winExport && externallyReferenced(winExport[1])) return U_;
    }
    const re = new RegExp(`(?<![\\w$])${esc(refName)}(?![\\w$])`, 'g');
    let m;
    let refs = 0;
    let status = B_;
    while ((m = re.exec(text)) !== null) {
      const at = m.index;
      if (at === fn.nameAt) continue;
      if (isCtor && owner && text.slice(Math.max(0, at - 8), at).match(/\bclass\s+$/)) continue;
      const lineStart = text.lastIndexOf('\n', at) + 1;
      const lineEnd = text.indexOf('\n', at);
      const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
      // `window.X = X;` / `export { X }` — the export itself, judged above.
      if (new RegExp(`^\\s*(?:window|globalThis|self|exports|module\\.exports)\\s*\\.\\s*${IDENT}\\s*=\\s*${esc(refName)}\\s*;?\\s*$`).test(line)) continue;
      if (/^\s*export\s*\{[^}]*\}\s*;?\s*$/.test(line)) { if (externallyReferenced(refName)) return U_; continue; }
      refs++;
      const after = text.slice(at + refName.length, at + refName.length + 4);
      if (/^\s*\(/.test(after)) {
        if (isCtor && !/\bnew\s+$/.test(text.slice(Math.max(0, at - 10), at))) return U_;
        status = worse(status, positionStatus(at, depth));
        continue;
      }
      // Passed as a value: bounded only as the handler of a one-shot event or
      // the callback of a bounded iteration.
      let start = at;
      const qual = new RegExp(`(${IDENT}\\s*\\.\\s*)+$`).exec(text.slice(Math.max(0, at - 120), at));
      if (qual) start = at - qual[0].length;
      const call = enclosingCall(text, start);
      if (!call) { status = worse(status, U_); continue; }
      status = worse(status, argumentStatus(call, depth));
    }
    return refs > 0 ? status : U_;
  }

  function fnStatus(fn, depth) {
    if (memo.has(fn)) return memo.get(fn);
    memo.set(fn, U_); // a cycle is "unproven" until proven otherwise
    let verdict = U_;
    if (isIife(text, fn)) verdict = positionStatus(fn.head, depth);
    else {
      const call = enclosingCall(text, fn.head);
      if (call) verdict = argumentStatus(call, depth);
      else if (fn.name) verdict = referencesStatus(fn, depth);
    }
    memo.set(fn, verdict);
    return verdict;
  }

  return {
    /** True when the code at `idx` runs a bounded number of times per page load. */
    runsBoundedly(idx) { return positionStatus(idx, 0) === B_; },
    /**
     * True when the file itself shows the code at `idx` running again: a handler
     * of a repeating event, a timer callback, a callback a helper invokes from
     * one, or a call inside a loop. Unknown callers are NOT evidence.
     */
    provenRepeating(idx) { return positionStatus(idx, 0) === R_; },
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


// ---------------------------------------------------------------------------
// What does `X.addEventListener` listen ON? (GT-F.263)
//
// A listener only piles up on a target that OUTLIVES the registering code. The
// answer is read from the receiver expression and the binding it names:
//   'global'  window / document / globalThis / self, `document.body`,
//             `documentElement`, `defaultView`, `ownerDocument`, `matchMedia()`,
//             `querySelector('body' | 'html' | '#app')`, and any alias of one
//             (`const w = window`, `init(w = window)`, `this.w = window`);
//   'element' a node this run was handed or looked up: a parameter without a
//             default, a `for (const el of …)` variable, a binding from
//             `querySelector` / `getElementById` / `closest`, a ref's `.current`;
//   'new'     an object built with `new` (judged by the resource rules);
//   null      cannot be resolved (`getDoc()`, an import, a module binding).
// Only 'element' is quiet. null NEVER defaults to quiet.
// ---------------------------------------------------------------------------
const GLOBAL_EXPR_RE = /^(?:window|document|globalThis|self|top|parent|opener|frames)(?:\.(?:document|body|documentElement|defaultView|top|parent|opener|visualViewport|screen|fonts|navigator|scrollingElement|head))*$/;
const GLOBAL_API_RE = /^(?:(?:window|globalThis|self)\.)?(?:screen|navigator|visualViewport|performance|history|location)(?:\.[\w$]+)*$/;
const MEDIA_RE = /^(?:(?:window|globalThis|self)\.)?matchMedia\s*\(/;
const OWNER_RE = /(?:^|\.)(?:ownerDocument|defaultView)$/;
const GLOBAL_LOOKUP_RE = /(?:querySelector|getElementById|getElementsByTagName|getElementsByClassName)\s*(?:<[^>]*>)?\s*\(\s*(['"`])(?:body|html|head|#?app|#?root|#__next)\1/;
const ELEMENT_CALL_RE = /(?:querySelector(?:All)?|getElementById|getElementsBy\w+|closest|createElement(?:NS)?|cloneNode|\$|jQuery|find|item|parentElement|parentNode|firstElementChild|lastElementChild|nextElementSibling|previousElementSibling)\s*(?:<[^>]*>)?\s*\(/;

/** Strip optional-chain / non-null marks, a trailing index, and outer `( … as T)` parens. */
function normaliseExpr(expr) {
  let e = String(expr).replace(/\s+/g, ' ').trim();
  for (let guard = 0; guard < 4 && e.startsWith('(') && matchForward(e, 0) === e.length - 1; guard++) {
    e = e.slice(1, -1).trim().replace(/\s+as\s+[\w$.<>[\]| ]+$/, '').replace(/^<[^>]*>\s*/, '').trim();
  }
  return e.replace(/\?\./g, '.').replace(/!(?=\.|\[|$)/g, '').replace(/\[\s*\d+\s*\]$/, '');
}

function kindOfExpr(expr) {
  const e = normaliseExpr(expr);
  if (GLOBAL_EXPR_RE.test(e) || GLOBAL_API_RE.test(e) || MEDIA_RE.test(e) || OWNER_RE.test(e) || GLOBAL_LOOKUP_RE.test(e)) return 'global';
  if (/^(?:await\s+)?new\b/.test(e)) return 'new';
  if (ELEMENT_CALL_RE.test(e)) return 'element';
  return null;
}

/** Top-level comma split of a short expression list. */
function splitTop(src) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of src) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * @param {string} masked source with strings/comments blanked (offsets kept)
 * @param {string} raw    the same source, unmasked
 * @param {object} oracle the createLifetimeOracle() of the same text
 */
function createReceiverResolver(masked, raw, oracle, hooks = {}) {
  const text = raw.length === masked.length ? raw : masked;
  const sliceRaw = (a, b) => text.slice(a, b);

  /** The receiver expression of the `addEventListener` whose name starts at `nameAt`, or null for a bare call (window's). */
  function exprBefore(nameAt) {
    let i = nameAt - 1;
    while (i >= 0 && /\s/.test(masked[i])) i--;
    if (masked[i] !== '.') return null;
    i--;
    while (i >= 0 && (masked[i] === '?' || masked[i] === '!' || /\s/.test(masked[i]))) i--;
    let end = i + 1;
    if (masked[i] === ']') { const open = matchBackward(masked, i); if (open < 0) return ''; i = open - 1; end = open; }
    if (masked[i] === ')') {
      const open = matchBackward(masked, i);
      if (open < 0) return '';
      let j = open - 1;
      while (j >= 0 && /\s/.test(masked[j])) j--;
      if (masked[j] === '>') { const lt = masked.lastIndexOf('<', j); if (lt >= 0) j = lt - 1; }
      let k = j;
      while (k >= 0 && /[\w$.?!]/.test(masked[k])) k--;
      return sliceRaw(k + 1, i + 1) || sliceRaw(open, i + 1);
    }
    let k = i;
    while (k >= 0 && /[\w$.]/.test(masked[k])) k--;
    return sliceRaw(k + 1, end);
  }

  const paramDefault = (fn, name) => {
    const m = new RegExp(`(?<![\\w$])${esc(name)}\\s*(?::[^=,)]+)?=(?!=)\\s*([^,)]+)`).exec(masked.slice(fn.head, fn.bodyStart));
    return m ? sliceRaw(fn.head + m.index + m[0].length - m[1].length, fn.head + m.index + m[0].length).trim() : null;
  };

  /**
   * What a plain identifier used inside the function at `idx` is bound to:
   * `{ kind }` (resolved), `{ texts }` (every expression assigned to it before
   * `idx`: its declaration and any later `name = …`), or null when it is no
   * local binding. A reassigned parameter or local resolves through ALL of
   * its values.
   */
  function binding(name, idx) {
    for (let fn = oracle.enclosingFunction(idx); fn; fn = oracle.enclosingFunction(fn.head)) {
      const scope = masked.slice(fn.bodyStart, idx);
      const assigned = [];
      for (const a of scope.matchAll(new RegExp(`(?<![\\w$.])${esc(name)}\\s*=(?![=>])\\s*([^;\\n]+)`, 'g'))) {
        assigned.push(sliceRaw(fn.bodyStart + a.index + a[0].length - a[1].length, fn.bodyStart + a.index + a[0].length).trim());
      }
      if (fn.params.includes(name)) {
        const n = fn.params.indexOf(name);
        if (hooks.callerPassesGlobal && hooks.callerPassesGlobal(fn, n)) return { kind: 'global' };
        const dflt = paramDefault(fn, name);
        return { texts: [dflt || null, ...assigned].map((t) => t || '\u0000element') };
      }
      const loop = new RegExp(`\\bfor\\s*(?:await\\s*)?\\(\\s*(?:const|let|var)\\s+${esc(name)}\\s+(?:of|in)\\s+([^)]+)\\)`).exec(scope);
      if (loop) return { texts: [`\u0000iter ${sliceRaw(fn.bodyStart + loop.index + loop[0].length - loop[1].length - 1, fn.bodyStart + loop.index + loop[0].length - 1).trim()}`] };
      if (new RegExp(`\\b(?:const|let|var)\\s+${esc(name)}\\b`).test(scope)) {
        const d = new RegExp(`\\b(?:const|let|var)\\s+${esc(name)}\\b(?:\\s*:[^=;]+)?\\s*=[ \\t]*(?![ \\t=])([^;\\n]+)`).exec(scope);
        const texts = d ? [sliceRaw(fn.bodyStart + d.index + d[0].length - d[1].length, fn.bodyStart + d.index + d[0].length).trim()] : [];
        // a declaration without a value, or filled later: only the assignments say what it is
        return { texts: [...texts, ...assigned.filter((t) => !texts.includes(t))] };
      }
    }
    return null;
  }

  function thisMember(prop, depth) {
    const re = new RegExp(`\\bthis\\s*\\.\\s*${esc(prop)}\\s*(?::[^=;]+)?=(?!=)\\s*([^;\\n]+)`, 'g');
    let any = false;
    let kind = 'element';
    for (const a of masked.matchAll(re)) {
      any = true;
      const rhs = sliceRaw(a.index + a[0].length - a[1].length, a.index + a[0].length).replace(/^(?:[\w$.]+\s*=\s*)+/, '').trim();
      const k = kindOfExpr(rhs) || (/^[A-Za-z_$][\w$]*$/.test(rhs) && depth < 3 ? resolveText(rhs, a.index, depth + 1) : null);
      if (k === 'global' || k === 'new') return k;
      if (k !== 'element') kind = null;
    }
    return any ? kind : 'element'; // a typed field never assigned here is assigned elsewhere from what the class was handed
  }

  const REF_RE = /^(?:React\.)?(?:useRef|createRef)\s*(?:<[^>]*>)?\s*\(\s*([^)]*)\)/;

  /** Combine the kinds of several values: any global wins, any unknown makes it unknown, else element. */
  function combine(kinds) {
    if (kinds.includes('global')) return 'global';
    if (kinds.includes('new')) return 'new';
    if (!kinds.length || kinds.some((k) => k !== 'element')) return null;
    return 'element';
  }

  function resolveText(expr, idx, depth = 0) {
    if (expr === '\u0000element') return 'element';
    if (depth > 6) return null;
    // `for (const t of ITER)`: an element only when every item of ITER is one.
    if (expr.startsWith('\u0000iter ')) {
      const it = normaliseExpr(expr.slice(6));
      if (it.startsWith('[') && matchForward(it, 0) === it.length - 1) {
        const items = splitTop(it.slice(1, -1));
        return combine(items.map((x) => resolveText(x, idx, depth + 1)));
      }
      return resolveText(it, idx, depth + 1);
    }
    const e = normaliseExpr(expr);
    const direct = kindOfExpr(e);
    if (direct) return direct;
    const m = /^([A-Za-z_$][\w$]*)((?:\.[\w$]+)*)$/.exec(e);
    if (!m) return null;
    const [, root, rest] = m;
    if (root === 'this') {
      const prop = /^\.([\w$]+)/.exec(rest);
      return prop ? thisMember(prop[1], depth) : null;
    }
    const b = binding(root, idx);
    if (!b) return null;
    if (b.kind) return b.kind;
    // `ref.current` is an element only when `ref` is a useRef/createRef holding one (or nothing yet).
    if (rest === '.current') {
      return combine(b.texts.map((t) => {
        const r = REF_RE.exec(t);
        if (!r) return null;
        return r[1].trim() && r[1].trim() !== 'null' && r[1].trim() !== 'undefined' ? (kindOfExpr(r[1]) === 'global' ? 'global' : 'element') : 'element';
      }));
    }
    return combine(b.texts.map((t) => (t.startsWith('\u0000') ? resolveText(t, idx, depth + 1) : resolveText(t + rest, idx, depth + 1))));
  }

  return { exprBefore, resolve: (expr, idx) => resolveText(expr, idx) };
}

module.exports = { createLifetimeOracle, createReceiverResolver, kindOfExpr };
