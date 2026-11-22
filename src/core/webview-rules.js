'use strict';
/**
 * Untrusted HTML in a React Native WebView (2026-11-23; security module).
 *
 * react-native-webview 13.x decides a navigation in this order: the URL's
 * origin is checked against `originWhitelist` FIRST; a URL that fails it is
 * handed straight to the operating system (`Linking.canOpenURL` then
 * `Linking.openURL`) and the app's own `onShouldStartLoadWithRequest` is never
 * consulted, with no user-gesture check and for any scheme (tel:, sms:, a
 * third-party app scheme). So a component that renders untrusted e-mail HTML
 * with `originWhitelist={["about:blank"]}` and a handler that "only allows
 * http(s)/mailto" is open to a `<meta http-equiv="refresh">` or script
 * redirect that launches another app the moment the message is shown.
 *
 * Two rules, both on a `<WebView` imported from `react-native-webview` whose
 * `source` carries HTML that is not a constant:
 *
 *   webview-whitelist-bypasses-handler   the same tag has an `originWhitelist`
 *     array literal with no "*" AND an `onShouldStartLoadWithRequest`. Fix:
 *     whitelist "*" so every navigation reaches the handler.
 *   webview-navigation-without-gesture   the handler (inline, or a function /
 *     const / `useCallback` / `useMemo` defined in the same file) never reads
 *     `navigationType` and can return true or open a URL. Fix: require
 *     `navigationType === "click"`.
 *
 * Judged from facts in the file, never a guess. Quiet, and listed so nothing
 * is silently dropped:
 *   - html content: `source={{ html: X, ... }}` (extra keys are fine) where X
 *     is not a string literal, a literal concatenation or a template without
 *     `${}`; `source={name}` only when the same file binds `name` to an object
 *     literal that has an `html` key. Any other `source` expression is not
 *     judged.
 *   - `originWhitelist` that is absent (the library default admits only
 *     http/https, which has the same bypass for other schemes: a separate,
 *     wider question), is not an array literal, or has a non-literal element:
 *     R1 is not judged.
 *   - a handler that is imported, a prop, or otherwise not defined in the
 *     file, or one that hands its whole request object to another function:
 *     R2 is not judged.
 *   - a handler that can only `return false` and never opens a URL.
 *
 * Pure: text in, findings out. Strings and comments are blanked by the shared
 * mask (offsets preserved); contents are read from the raw text at the same
 * offsets. Every scan is a single forward pass, so a 1 MB single line is
 * linear.
 */

const { stripStringsAndComments } = require('./source-strip');
const { matchForward } = require('./js-functions');

const PKG = 'react-native-webview';
const IDENT = '[A-Za-z_$][\\w$]*';

const R1 = 'webview-whitelist-bypasses-handler';
const R2 = 'webview-navigation-without-gesture';

const lineOf = (text, at) => { let n = 1; for (let i = 0; i < at; i++) if (text.charCodeAt(i) === 10) n++; return n; };
const skipWs = (t, i) => { let k = i; while (k < t.length && /\s/.test(t[k])) k++; return k; };

/** Local JSX tag names that name the library's WebView in this file. */
function webviewTags(text, masked) {
  const tags = new Set();
  const re = new RegExp(`(?:import\\s+(?:type\\s+)?([^;'"]{1,400}?)\\s+from\\s*|(?:const|let|var)\\s+([^;'"]{1,400}?)\\s*=\\s*(?:await\\s+)?require\\s*\\(\\s*)(['"])${PKG}\\3`, 'g');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (masked[m.index] !== text[m.index]) continue; // inside a comment
    const clause = (m[1] || m[2]).trim();
    const star = new RegExp(`\\*\\s*as\\s+(${IDENT})`).exec(clause);
    if (star) tags.add(`${star[1]}.WebView`);
    const braces = /\{([^{}]*)\}/.exec(clause);
    if (braces) {
      for (const part of braces[1].split(',')) {
        const p = /^\s*(?:type\s+)?([\w$]+)(?:\s*(?::|as)\s*([\w$]+))?\s*$/.exec(part);
        if (p && (p[1] === 'WebView' || p[1] === 'default')) tags.add(p[2] || p[1]);
      }
    }
    const def = new RegExp(`^(?:type\\s+)?(${IDENT})\\s*(?:,|$)`).exec(clause.replace(/^\{[^{}]*\}\s*/, ''));
    if (def && !clause.startsWith('{') && !clause.startsWith('*')) tags.add(def[1]);
  }
  tags.delete('default');
  return tags;
}

/** End offset (exclusive) of the opening tag that starts at `from`, or -1. */
function tagEnd(masked, from) {
  let depth = 0;
  for (let i = from; i < masked.length; i++) {
    const c = masked[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') depth--;
    else if (c === '>' && depth === 0 && masked[i - 1] !== '=') return i + 1;
  }
  return -1;
}

/** Attributes at depth 0 of a tag body: name -> { start, vs, ve } (value offsets, braces/quotes excluded). */
function attributes(masked, from, to) {
  const attrs = new Map();
  const re = new RegExp(`(${IDENT}(?:-[\\w-]+)?)\\s*=\\s*`, 'y');
  let i = from;
  while (i < to) {
    if (masked[i] === '{') { const e = matchForward(masked, i); i = e < 0 ? to : e + 1; continue; }
    re.lastIndex = i;
    const m = /[\s]/.test(masked[i - 1] || ' ') ? re.exec(masked) : null;
    if (!m) { i++; continue; }
    let vs = i + m[0].length;
    let ve;
    if (masked[vs] === '{') { ve = matchForward(masked, vs); if (ve < 0) break; attrs.set(m[1], { start: i, vs: vs + 1, ve }); i = ve + 1; continue; }
    if (masked[vs] === '"' || masked[vs] === "'") { ve = masked.indexOf(masked[vs], vs + 1); if (ve < 0) break; attrs.set(m[1], { start: i, vs: vs + 1, ve, quoted: true }); i = ve + 1; continue; }
    i = vs;
  }
  return attrs;
}

/** Split masked[from,to) at depth-0 commas; returns [start, end) pairs. */
function topLevelPieces(masked, from, to) {
  const out = [];
  let depth = 0;
  let s = from;
  for (let i = from; i < to; i++) {
    const c = masked[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) { out.push([s, i]); s = i + 1; }
  }
  out.push([s, to]);
  return out;
}

/** True when the masked value text is only string literals joined by `+` (blank content, no `${`). */
function isConstantText(maskedValue) {
  if (maskedValue.includes('${')) return false;
  return maskedValue.replace(/(["'`])[^"'`]*\1/g, '').replace(/[\s+()]/g, '') === '';
}

/** 'dynamic' | 'constant' | null for the `html` key of the object literal spanning [os, oe) (braces excluded). */
function htmlOfObject(masked, os, oe) {
  for (const [s, e] of topLevelPieces(masked, os, oe)) {
    const piece = masked.slice(s, e);
    const key = new RegExp(`^\\s*(?:html\\s*:|(html)\\s*$)`).exec(piece);
    if (!key) continue;
    if (key[1]) return 'dynamic'; // shorthand `{ html }`
    return isConstantText(piece.slice(key[0].length).trim()) ? 'constant' : 'dynamic';
  }
  return null;
}

/** `const name = { ... }` in the file: html kind of that object, else null (unresolved). */
function htmlOfBinding(masked, name) {
  const re = new RegExp(`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\b[^=;{]*=\\s*\\{`, 'g');
  for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
    const open = m.index + m[0].length - 1;
    const close = matchForward(masked, open);
    if (close < 0) continue;
    const kind = htmlOfObject(masked, open + 1, close);
    if (kind) return kind;
  }
  return null;
}

/** 'dynamic' when the `source` attribute carries non-constant html; otherwise null. */
function dynamicHtml(masked, attr) {
  if (!attr || attr.quoted) return null;
  const v = masked.slice(attr.vs, attr.ve).trim();
  if (v.startsWith('{')) {
    const base = attr.vs + masked.slice(attr.vs, attr.ve).indexOf('{');
    const close = matchForward(masked, base);
    return close < 0 ? null : (htmlOfObject(masked, base + 1, close) === 'dynamic' ? 'dynamic' : null);
  }
  return new RegExp(`^${IDENT}$`).test(v) && htmlOfBinding(masked, v) === 'dynamic' ? 'dynamic' : null;
}

/** true / false for an originWhitelist that is an array literal; null when it cannot be judged. */
function whitelistHasStar(text, masked, attr) {
  const v = masked.slice(attr.vs, attr.ve);
  const open = v.indexOf('[');
  if (open < 0 || v.slice(0, open).trim() !== '') return null;
  const lo = attr.vs + open;
  const hi = matchForward(masked, lo);
  if (hi < 0 || masked.slice(hi + 1, attr.ve).trim() !== '') return null;
  let star = false;
  for (const [s, e] of topLevelPieces(masked, lo + 1, hi)) {
    const m = masked.slice(s, e).trim();
    if (m === '') continue; // empty element or trailing comma
    if (!/^(["'`])\s*\1$/.test(m)) return null; // an identifier or expression: not judged
    if (text.slice(s, e).trim().slice(1, -1) === '*') star = true;
  }
  return star;
}

/** Parse a function expression starting at `i`: { params, bs, be } (body offsets, braces excluded for a block). */
function parseFn(masked, from, depthLeft = 2) {
  let i = skipWs(masked, from);
  const wrap = new RegExp(`^(?:React\\s*\\.\\s*)?(?:useCallback|useMemo)\\s*\\(`).exec(masked.slice(i, i + 40));
  if (wrap) {
    const open = i + wrap[0].length - 1;
    const close = matchForward(masked, open);
    const inner = parseFn(masked, open + 1, depthLeft);
    if (!inner) return null;
    if (/useMemo/.test(wrap[0])) { // `() => fn`: the memo's value is the function
      const again = depthLeft > 0 && !inner.block ? parseFn(masked, inner.bs, depthLeft - 1) : null;
      return again || inner;
    }
    return close < 0 ? null : inner;
  }
  const asy = /^async\b\s*/.exec(masked.slice(i, i + 12));
  if (asy) i += asy[0].length;
  let params;
  let after;
  const fnKw = new RegExp(`^function\\b\\s*\\*?\\s*(?:${IDENT})?\\s*(?:<[^>(]*>)?\\s*\\(`).exec(masked.slice(i, i + 200));
  if (fnKw) {
    const open = i + fnKw[0].length - 1;
    const close = matchForward(masked, open);
    if (close < 0) return null;
    params = masked.slice(open + 1, close);
    let b = skipWs(masked, close + 1);
    if (masked[b] === ':') { b = masked.indexOf('{', b); if (b < 0) return null; }
    if (masked[b] !== '{') return null;
    const be = matchForward(masked, b);
    return be < 0 ? null : { params, bs: b + 1, be, block: true };
  }
  if (masked[i] === '(') {
    const close = matchForward(masked, i);
    if (close < 0) return null;
    params = masked.slice(i + 1, close);
    after = close + 1;
  } else {
    const id = new RegExp(`^(${IDENT})\\s*=>`).exec(masked.slice(i, i + 200));
    if (!id) return null;
    params = id[1];
    after = i + id[1].length;
  }
  const arrow = masked.indexOf('=>', after);
  if (arrow < 0 || masked.slice(after, arrow).replace(/[\s\w$:<>,.|&?[\]{}]/g, '') !== '') return null;
  const b = skipWs(masked, arrow + 2);
  if (masked[b] === '{') { const be = matchForward(masked, b); return be < 0 ? null : { params, bs: b + 1, be, block: true }; }
  let depth = 0;
  let e = b;
  for (; e < masked.length; e++) {
    const c = masked[e];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; } else if ((c === ',' || c === ';') && depth === 0) break;
  }
  return { params, bs: b, be: e, block: false };
}

/** Every declaration of function `name` in the file. */
function declarationsOf(masked, name) {
  const out = [];
  const n = name.replace(/\$/g, '\\$');
  const fre = new RegExp(`\\bfunction\\s+${n}\\s*[(<]`, 'g');
  for (let m = fre.exec(masked); m !== null; m = fre.exec(masked)) {
    const f = parseFn(masked, m.index);
    if (f) out.push(f);
  }
  const vre = new RegExp(`\\b(?:const|let|var)\\s+${n}\\b`, 'g');
  for (let m = vre.exec(masked); m !== null; m = vre.exec(masked)) {
    let i = m.index + m[0].length;
    let depth = 0;
    for (; i < masked.length; i++) { // the `=` of this declarator, past any type annotation
      const c = masked[i];
      if (c === '(' || c === '[' || c === '{' || c === '<') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (c === '>' && masked[i - 1] !== '=') depth--;
      else if (c === '=' && depth <= 0 && masked[i + 1] !== '>' && masked[i + 1] !== '=') break;
      else if (c === ';' && depth <= 0) { i = masked.length; break; }
    }
    if (i >= masked.length) continue;
    const f = parseFn(masked, i + 1);
    if (f) out.push(f);
  }
  return out;
}

/** Judge one handler: { reads, canOpen, delegated } over its body. */
function judgeHandler(masked, fn) {
  const body = masked.slice(fn.bs, fn.be);
  const reads = /\bnavigationType\b/.test(body) || /\bnavigationType\b/.test(fn.params);
  const first = fn.params.trim().replace(/^\(|\)$/g, '').split(',')[0].replace(/[:=][\s\S]*$/, '').trim();
  const simple = new RegExp(`^${IDENT}$`).test(first);
  const delegated = simple && new RegExp(`(?<![\\w$.])${first.replace(/\$/g, '\\$')}\\b(?!\\s*[.[?])`).test(body);
  const returnsOther = fn.block ? /\breturn\b(?!\s*false\b)(?!\s*;)/.test(body) : body.trim() !== 'false';
  const canOpen = returnsOther || /\bLinking\s*\.\s*openURL\b|\bopenURL\s*\(/.test(body);
  return { reads, canOpen, delegated };
}

/**
 * Findings for one file.
 * @param {string} raw
 * @returns {Array<{rule: string, line: number, message: string, fix: string}>}
 */
function findWebViewHtmlIssues(raw) {
  const text = String(raw);
  if (!text.includes(PKG)) return [];
  // The shared mask reads the `/` of a JSX self-closing `/>` as a regex start and
  // blanks the `>`; same-length rewrite (offsets kept) before masking.
  const masked = stripStringsAndComments(text.replace(/(?<!\*)\/>/g, '> '));
  const tags = webviewTags(text, masked);
  if (tags.size === 0) return [];
  const out = [];
  const tagRe = new RegExp(`<(${[...tags].map((t) => t.replace(/[.$]/g, '\\$&')).join('|')})(?=[\\s/>])`, 'g');
  for (let m = tagRe.exec(masked); m !== null; m = tagRe.exec(masked)) {
    const from = m.index + m[0].length;
    const end = tagEnd(masked, from);
    if (end < 0) continue;
    const attrs = attributes(masked, from, end);
    if (dynamicHtml(masked, attrs.get('source')) !== 'dynamic') continue;
    const wl = attrs.get('originWhitelist');
    const hd = attrs.get('onShouldStartLoadWithRequest');
    if (wl && hd && whitelistHasStar(text, masked, wl) === false) {
      out.push({
        rule: R1,
        line: lineOf(text, wl.start),
        message: 'this WebView renders HTML that is not a constant, and its `originWhitelist` has no "*": react-native-webview sends any URL outside the whitelist straight to the operating system (`Linking.openURL`) WITHOUT calling `onShouldStartLoadWithRequest`, so a `<meta http-equiv="refresh">` or script redirect in the HTML opens another app (tel:, sms:, an app scheme) the moment it is shown, and the handler that looks like a guard is never consulted (CWE-939)',
        fix: 'Set `originWhitelist={["*"]}` so every navigation reaches the handler, decide there, and require `navigationType === "click"` before opening anything (allow only http(s) and mailto).',
      });
    }
    if (hd && !hd.quoted) out.push(...handlerFindings(text, masked, hd));
  }
  return out;
}

function handlerFindings(text, masked, hd) {
  const v = masked.slice(hd.vs, hd.ve).trim();
  const vstart = hd.vs + masked.slice(hd.vs, hd.ve).indexOf(v);
  const fns = new RegExp(`^${IDENT}$`).test(v) ? declarationsOf(masked, v) : [parseFn(masked, vstart)].filter(Boolean);
  if (fns.length === 0) return []; // imported, a prop, or not a function we can read: not judged
  const judged = fns.map((f) => judgeHandler(masked, f));
  if (judged.some((j) => j.reads || j.delegated) || !judged.some((j) => j.canOpen)) return [];
  return [{
    rule: R2,
    line: lineOf(text, hd.start),
    message: 'the `onShouldStartLoadWithRequest` handler of a WebView that renders non-constant HTML never reads `navigationType`, so a redirect the HTML performs on its own (meta refresh, script) is treated like a tap and can open a link or return true with no user gesture (CWE-601)',
    fix: 'Return false unless `request.navigationType === "click"`, then allow only http(s) and mailto and hand those to `Linking.openURL`.',
  }];
}

module.exports = { findWebViewHtmlIssues, WEBVIEW_RULES: Object.freeze({ R1, R2 }) };
