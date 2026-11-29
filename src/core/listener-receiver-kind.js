'use strict';

const { matchForward } = require('./js-functions');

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

module.exports = { normaliseExpr, kindOfExpr, splitTop };
