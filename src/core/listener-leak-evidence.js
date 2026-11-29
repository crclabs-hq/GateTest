'use strict';
/**
 * Is there positive evidence that the listener registered at `idx` PILES UP?
 * (perf:event-cleanup, holdout b, 2026-11-25: 0 true / 13 false positives.)
 *
 * The lifetime oracle (listener-lifetime.js) answers "can this code run again?"
 * and defaults to yes when it cannot tell: an exported `initAdminCommon()` that
 * the page's entry file calls once reads as "may run any number of times", and
 * gitea's page-init listeners on form controls became a "memory leak". A rule
 * that blocks needs the opposite default. A listener is reported only when the
 * file itself shows the registration repeating while its target lives on:
 *
 *   - it sits inside a component lifecycle or effect callback: React
 *     `useEffect` / `useLayoutEffect` / `useInsertionEffect`, Vue `mounted` /
 *     `onMounted`, Svelte `onMount`, a custom element's `connectedCallback`, a `mount()` / Vue `setup()`,
 *     React / Angular `componentDidMount` / `ngOnInit` — these run again on
 *     every mount and update, and only a cleanup undoes them;
 *   - the lifetime oracle PROVES it repeats (`provenRepeating`): it sits in a
 *     handler of a repeating event (a click handler that registers more
 *     listeners adds them again on every click), a timer callback, or a
 *     function a repeating handler calls;
 *   - it sits inside a named function this file calls from two or more places,
 *     or from inside a loop: repeated setup;
 *   - it sits inside a function ANOTHER file calls from code that shows the
 *     same (`callerRepeats`: a turbo:load handler, a lifecycle callback).
 *
 * Top-level and module-init registrations, and a function nobody in the file
 * calls twice, carry no evidence and stay quiet. The caller keeps its other
 * rule: a socket or worker the file opens and never closes is its own proof.
 */

const { enclosingCall, insideLoop, rawArg } = require('./js-functions');

const LIFECYCLE_CALLS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect', 'onMounted', 'onBeforeMount', 'onUpdated', 'onMount', 'afterUpdate', 'beforeUpdate']);
const LIFECYCLE_METHODS = new Set(['mounted', 'beforeMount', 'updated', 'created', 'connectedCallback', 'componentDidMount', 'componentDidUpdate', 'ngOnInit', 'ngAfterViewInit', 'ngOnChanges', 'firstUpdated', 'attached', 'mount', 'setup', 'inserted', 'didInsertElement', 'ngAfterContentInit', 'onShow']);

const ONE_SHOT_EVENTS = new Set(['DOMContentLoaded', 'load']);

const IDENT_CHAR = /[\w$]/;
// A route handler runs once per request: `app.get('/x', (req, res) => { ... })`, `router.post(path, mw, handler)`.
const ROUTE_CALL_RE = /^(?:app|router|server|api|routes?|fastify|hono)\.(?:get|post|put|patch|delete|all|use|head|options)$/;
// A React file: imports react, or has JSX. A component or hook body runs on every render.
const REACT_FILE_RE = /(?:from\s+|require\(\s*)['"]react(?:\/[^'"]*)?['"]|<[A-Za-z][\w.]*(?:\s[^<>]*)?\/?>/;
const COMPONENT_NAME_RE = /^(?:[A-Z]\w*|use[A-Z]\w*)$/;

/** Offsets where `name` occurs as a whole identifier (no regex built from the name). */
function* identifierAt(text, name) {
  for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
    if (i > 0 && IDENT_CHAR.test(text[i - 1])) continue;
    if (IDENT_CHAR.test(text[i + name.length] || '')) continue;
    yield i;
  }
}
const last = (callee) => String(callee || '').split('.').pop();

function createLeakEvidence(masked, raw, oracle, callerRepeats = null) {
  const text = masked;
  const rawText = raw && raw.length === masked.length ? raw : masked;

  // The function or its name handed to something that calls it again and again:
  // a handler of a repeating event, a timer, a lifecycle hook, a per-element callback.
  const repeatingCallback = (call) => {
    if (!call) return false;
    const fnName = last(call.callee);
    if (ROUTE_CALL_RE.test(call.callee || '') && call.argIndex >= 1) return true;
    if (fnName === 'createServer' && call.argIndex === 0) return true;
    if (LIFECYCLE_CALLS.has(fnName) || fnName === 'setInterval' || /(?:^|\.)(?:forEach|each)$/.test(call.callee || '')) return true;
    if (fnName !== 'addEventListener' || call.argIndex !== 1) return false;
    const event = String(rawArg(text, rawText, call.callOpen, 0) || '').replace(/^\s*['"`]|['"`]\s*$/g, '');
    return !ONE_SHOT_EVENTS.has(event) && !/\bonce\s*:\s*true\b/.test(String(rawArg(text, rawText, call.callOpen, 2) || ''));
  };

  // `if (!x) x = new ...`, `x = x || new ...`, `x ??= new ...`: the author expects this
  // code to run again and keeps ONE object across the runs, so every run adds listeners to it.
  const lazilyInitialised = (fn, receiver) => {
    if (!receiver || !fn) return false;
    const n = receiver.replace(/^this\./, '');
    // Whitespace and `this.` are not part of the idiom: compare the squeezed text.
    const body = text.slice(fn.bodyStart, fn.bodyEnd + 1).replace(/\bnew\s+/g, 'new\u0001').replace(/\s+/g, '').replace(/this\./g, '');
    const shapes = [`if(!${n})${n}=new\u0001`, `${n}=${n}||new\u0001`, `${n}=${n}??new\u0001`, `${n}||=new\u0001`, `${n}??=new\u0001`];
    return shapes.some((shape) => {
      for (let i = body.indexOf(shape); i !== -1; i = body.indexOf(shape, i + 1)) {
        if (i === 0 || !IDENT_CHAR.test(body[i - 1]) || shape.startsWith('if(')) {
          return true;
        }
      }
      return false;
    });
  };

  const calledRepeatedly = (fn) => {
    if (!fn.name) return false;
    let sites = 0;
    for (const at of identifierAt(text, fn.name)) {
      if (at === fn.nameAt) continue;
      if (!/^\s*\(/.test(text.slice(at + fn.name.length, at + fn.name.length + 8))) continue;
      if (/\b(?:function|class)\s*\*?\s*$/.test(text.slice(Math.max(0, at - 12), at))) continue;
      sites += 1;
      if (insideLoop(text, 0, text.length, at)) return true;
    }
    return sites >= 2;
  };

  return {
    /** The reference at `idx` (a name passed as a value) is a repeating callback. */
    referenceRepeats(idx) {
      return repeatingCallback(enclosingCall(text, idx));
    },
    /** True when the file shows the registration at `idx` running again. */
    hasEvidence(idx, receiver = null) {
      if (oracle.provenRepeating(idx)) return true;
      const own = oracle.enclosingFunction(idx);
      // Registered inside a loop on one target: every iteration adds another.
      if (insideLoop(text, own ? own.bodyStart : 0, own ? own.bodyEnd : text.length, idx)) return true;
      // A function component (or hook) registering in its own body, outside any effect, does it on every render.
      if (own && own.name && COMPONENT_NAME_RE.test(own.name) && REACT_FILE_RE.test(rawText)) return true;
      for (let fn = own; fn; fn = oracle.enclosingFunction(fn.head)) {
        if (fn.name && LIFECYCLE_METHODS.has(fn.name)) return true;
        const call = enclosingCall(text, fn.head);
        if (repeatingCallback(call)) return true;
        if (lazilyInitialised(fn, receiver)) return true;
        if (calledRepeatedly(fn)) return true;
        if (callerRepeats && fn.name && callerRepeats(fn)) return true;
      }
      return false;
    },
  };
}

module.exports = { createLeakEvidence, LIFECYCLE_CALLS, LIFECYCLE_METHODS };
