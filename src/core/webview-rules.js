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
 * A tag is read up to the next `<WebView` or 20,000 characters, whichever comes
 * first (a WebView nested in another WebView's own props, or a longer tag, is
 * not judged), and every walk spends from one per-file budget (webview-scan.js):
 * linear on any input. Handlers are indexed once per file (webview-handlers.js).
 *
 * Pure: text in, findings out. Strings and comments are blanked by the shared
 * mask (offsets preserved); contents are read from the raw text at the same
 * offsets. Every scan is a single forward pass, so a 1 MB single line is
 * linear.
 */

const { stripStringsAndComments } = require('./source-strip');
const { IDENT, MAX_SPAN, BudgetSpent, newBudget, spend, matchForward, topLevelPieces, lineIndex } = require('./webview-scan');
const { parseFn, judgeHandler, handlerIndex } = require('./webview-handlers');

const PKG = 'react-native-webview';

const R1 = 'webview-whitelist-bypasses-handler';
const R2 = 'webview-navigation-without-gesture';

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

/**
 * Where the opening tag that starts at `from` ends: { attrFrom, end }, { tooLong: true } past MAX_SPAN, or null.
 * One forward scan, stopped by the next tag start, a stray closer, or MAX_SPAN.
 * A generic argument (`<WebView<Props> ...>`) is skipped first.
 */
function tagEnd(masked, from, nextTag, budget) {
  const stop = Math.min(masked.length, from + MAX_SPAN, nextTag);
  let i = from;
  if (masked[i] === '<') {
    let angle = 0;
    for (; i < stop; i++) {
      if (masked[i] === '<') angle++;
      else if (masked[i] === '>' && masked[i - 1] !== '=' && --angle === 0) { i++; break; }
    }
    if (angle !== 0) { spend(budget, i - from); return from + MAX_SPAN < Math.min(masked.length, nextTag) && i >= from + MAX_SPAN ? { tooLong: true } : null; }
  }
  const attrFrom = i;
  let depth = 0;
  for (; i < stop; i++) {
    const c = masked[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') { if (--depth < 0) break; } else if (c === '>' && depth === 0 && masked[i - 1] !== '=') { spend(budget, i - from); return { attrFrom, end: i + 1 }; }
  }
  spend(budget, i - from);
  return from + MAX_SPAN < Math.min(masked.length, nextTag) && i >= from + MAX_SPAN ? { tooLong: true } : null;
}

/** Attributes at depth 0 of a tag body: name -> { start, vs, ve } (value offsets, braces/quotes excluded). */
function attributes(masked, from, to, budget) {
  const attrs = new Map();
  const re = new RegExp(`(${IDENT}(?:-[\\w-]+)?)\\s*=\\s*`, 'y');
  let i = from;
  while (i < to) {
    if (masked[i] === '{') { const e = matchForward(masked, i, budget); i = e < 0 ? to : e + 1; continue; }
    re.lastIndex = i;
    const m = /\s/.test(masked[i - 1] || ' ') ? re.exec(masked) : null;
    if (!m) { i++; continue; }
    const vs = i + m[0].length;
    if (masked[vs] === '{') { const ve = matchForward(masked, vs, budget); if (ve < 0) break; attrs.set(m[1], { start: i, vs: vs + 1, ve }); i = ve + 1; continue; }
    if (masked[vs] === '"' || masked[vs] === "'") { const ve = masked.indexOf(masked[vs], vs + 1); if (ve < 0 || ve >= to) break; attrs.set(m[1], { start: i, vs: vs + 1, ve, quoted: true }); i = ve + 1; continue; }
    i = vs;
  }
  return attrs;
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
    const key = /^\s*(?:html\s*:|(html)\s*$)/.exec(piece);
    if (!key) continue;
    if (key[1]) return 'dynamic'; // shorthand `{ html }`
    return isConstantText(piece.slice(key[0].length).trim()) ? 'constant' : 'dynamic';
  }
  return null;
}

/** name -> true for every `const name = { ..., html: <non-constant> }` in the file, built once and only on demand. */
function bindingIndex(masked, budget) {
  let map = null;
  return (name) => {
    if (!map) {
      map = new Map();
      const re = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\b[^=;{]{0,200}=\\s*\\{`, 'g');
      for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
        const open = m.index + m[0].length - 1;
        const close = matchForward(masked, open, budget);
        if (close >= 0 && htmlOfObject(masked, open + 1, close) === 'dynamic') map.set(m[1], true);
      }
    }
    return map.get(name) === true;
  };
}

/** 'dynamic' when the `source` attribute carries non-constant html; otherwise null. */
function dynamicHtml(masked, attr, bindings, budget) {
  if (!attr || attr.quoted) return null;
  const raw = masked.slice(attr.vs, attr.ve);
  const v = raw.trim();
  if (v.startsWith('{')) {
    const base = attr.vs + raw.indexOf('{');
    const close = matchForward(masked, base, budget);
    return close < 0 ? null : (htmlOfObject(masked, base + 1, close) === 'dynamic' ? 'dynamic' : null);
  }
  return new RegExp(`^${IDENT}$`).test(v) && bindings(v) ? 'dynamic' : null;
}

/** true / false for an originWhitelist that is an array literal; null when it cannot be judged. */
function whitelistHasStar(text, masked, attr, budget) {
  const v = masked.slice(attr.vs, attr.ve);
  const open = v.indexOf('[');
  if (open < 0 || v.slice(0, open).trim() !== '') return null;
  const lo = attr.vs + open;
  const hi = matchForward(masked, lo, budget);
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

/**
 * Judge one file: { findings, notChecked }. `notChecked` is null, or says what
 * was not judged: { reason: 'budget', line } (the work budget ran out; nothing
 * from that line on was judged) or { reason: 'long-tag', line, count } (tags
 * longer than MAX_SPAN characters, first at `line`, were skipped).
 */
function judgeWebViewFile(raw) {
  const text = String(raw);
  const none = { findings: [], notChecked: null };
  if (!text.includes(PKG)) return none;
  // The shared mask reads the `/` of a JSX self-closing `/>` as a regex start and
  // blanks the `>` (KI 121); same-length rewrite (offsets kept) before masking.
  const masked = stripStringsAndComments(text.replace(/(?<!\*)\/>/g, '> '));
  const tags = webviewTags(text, masked);
  if (tags.size === 0) return none;
  const findings = [];
  const state = { at: 0, long: [] };
  let notChecked = null;
  try {
    scanTags(text, masked, tags, newBudget(text.length), findings, state);
  } catch (e) {
    if (!(e instanceof BudgetSpent)) throw e; // out of budget: what is left of the file is not judged
    notChecked = { reason: 'budget', line: lineIndex(text)(state.at) };
  }
  if (!notChecked && state.long.length > 0) {
    notChecked = { reason: 'long-tag', line: lineIndex(text)(state.long[0]), count: state.long.length };
  }
  return { findings, notChecked };
}

/** Findings only (see judgeWebViewFile for what was not judged). */
function findWebViewHtmlIssues(raw) {
  return judgeWebViewFile(raw).findings;
}

function scanTags(text, masked, tags, budget, out, state) {
  const tagRe = new RegExp(`<(${[...tags].map((t) => t.replace(/[.$]/g, '\\$&')).join('|')})(?=[\\s/><])`, 'g');
  const starts = [];
  for (let m = tagRe.exec(masked); m !== null; m = tagRe.exec(masked)) starts.push(m.index + m[0].length);
  const lineOf = lineIndex(text);
  const bindings = bindingIndex(masked, budget);
  const verdictOf = handlerIndex(masked, budget);
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k];
    const next = k + 1 < starts.length ? starts[k + 1] : masked.length;
    state.at = from;
    const t = tagEnd(masked, from, next, budget);
    if (!t) continue;
    if (t.tooLong) { state.long.push(from); continue; }
    const attrs = attributes(masked, t.attrFrom, t.end, budget);
    if (dynamicHtml(masked, attrs.get('source'), bindings, budget) !== 'dynamic') continue;
    const wl = attrs.get('originWhitelist');
    const hd = attrs.get('onShouldStartLoadWithRequest');
    if (wl && hd && whitelistHasStar(text, masked, wl, budget) === false) {
      out.push({
        rule: R1,
        line: lineOf(wl.start),
        message: 'this WebView renders HTML that is not a constant, and its `originWhitelist` has no "*": react-native-webview sends any URL outside the whitelist straight to the operating system (`Linking.openURL`) WITHOUT calling `onShouldStartLoadWithRequest`, so a `<meta http-equiv="refresh">` or script redirect in the HTML opens another app (tel:, sms:, an app scheme) the moment it is shown, and the handler that looks like a guard is never consulted (CWE-939)',
        fix: 'Set `originWhitelist={["*"]}` so every navigation reaches the handler, decide there, and require `navigationType === "click"` before opening anything (allow only http(s) and mailto).',
      });
    }
    if (hd && !hd.quoted) out.push(...handlerFindings(masked, hd, verdictOf, lineOf, budget));
  }
}

function inlineUngated(masked, fn) {
  const j = judgeHandler(masked, fn);
  return !(j.reads || j.delegated) && j.canOpen;
}

function handlerFindings(masked, hd, verdictOf, lineOf, budget) {
  const v = masked.slice(hd.vs, hd.ve).trim();
  const vstart = hd.vs + masked.slice(hd.vs, hd.ve).indexOf(v);
  let verdict;
  if (new RegExp(`^${IDENT}$`).test(v)) verdict = verdictOf(v);
  else {
    const fn = parseFn(masked, vstart, budget);
    verdict = fn ? (inlineUngated(masked, fn) ? 'ungated' : 'quiet') : null;
  }
  if (verdict !== 'ungated') return []; // imported, a prop, unreadable, gated or unable to open anything: not reported
  return [{
    rule: R2,
    line: lineOf(hd.start),
    message: 'the `onShouldStartLoadWithRequest` handler of a WebView that renders non-constant HTML never reads `navigationType`, so a redirect the HTML performs on its own (meta refresh, script) is treated like a tap and can open a link or return true with no user gesture (CWE-601)',
    fix: 'Return false unless `request.navigationType === "click"`, then allow only http(s) and mailto and hand those to `Linking.openURL`.',
  }];
}

module.exports = { findWebViewHtmlIssues, judgeWebViewFile, MAX_TAG_CHARS: MAX_SPAN, WEBVIEW_RULES: Object.freeze({ R1, R2 }) };
