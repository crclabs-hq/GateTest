'use strict';
/**
 * Linear, offset-preserving markup helpers for AccessibilityModule
 * (a11y:img-alt, a11y:html-lang, a11y:invalid-role, a11y:landmark-main).
 */
const { replaceMarkupComments, stripElements, bodyInner } = require('../core/scan-scope');

const TAG_SCAN_CAP = 4096;
const HOLE_CLOSERS = { '{{': '}}', '{%': '%}', '<%': '%>', '<?': '?>' };
const CODE_SAMPLE_DECL_RE = /^(?:export\s+)?const\s+[\w$]+\s*=\s*`(?:\\[\s\S]|\$\{[^}]{0,4000}\}|[^`\\$]|\$(?!\{))*`\s*;/gm;
const COMPONENT_MARKUP_RE = /\.(?:tsx|jsx|mdx|svelte|vue)$/i;
const SCRIPT_MARKUP_RE = /\.(?:[cm]?[jt]sx?|mdx)$/i;
const IMG_SPREAD_OR_SHORTHAND_RE = /^\{\s*(?:alt|\.\.\.\s*(?:props|rest|restProps|otherProps|imgProps|imageProps|\$\$restProps|attrs|attributes))\s*\}$/;

// WAI-ARIA 1.2 + 1.3 concrete roles (+ `comment`, `image`, `mark`, `suggestion`). Abstract roles stay flagged.
const VALID_ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell',
  'checkbox', 'code', 'columnheader', 'combobox', 'comment', 'complementary', 'contentinfo', 'definition',
  'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure', 'form', 'generic', 'grid',
  'gridcell', 'group', 'heading', 'image', 'img', 'insertion', 'link', 'list', 'listbox', 'listitem', 'log',
  'main', 'mark', 'marquee', 'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'meter', 'navigation', 'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar', 'radio',
  'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox', 'separator',
  'slider', 'spinbutton', 'status', 'strong', 'subscript', 'suggestion', 'superscript', 'switch', 'tab',
  'table', 'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree',
  'treegrid', 'treeitem',
]);

const blankKeepNewlines = (m) => m.replace(/[^\n\r]/g, ' ');
const maskHtml = (s, tags = ['script', 'style']) => stripElements(replaceMarkupComments(s, blankKeepNewlines), tags, blankKeepNewlines);

function braceEnd(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      for (j++; j < s.length && s[j] !== q; j++) if (s[j] === '\\') j++;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return j + 1;
  }
  return s.length;
}

function holeEnd(s, i, jsxBrace) {
  const two = s.slice(i, i + 2);
  if (HOLE_CLOSERS[two]) {
    const e = s.indexOf(HOLE_CLOSERS[two], i + 2);
    return e === -1 ? s.length : e + 2;
  }
  if (two === '${' || (jsxBrace && s[i] === '{')) return braceEnd(s, i + (two === '${' ? 1 : 0));
  return -1;
}

function readHtmlAttrValue(s, i) {
  let v = '';
  const q = s[i] === '"' || s[i] === "'" ? s[i] : '';
  if (q) i++;
  else {
    const h = holeEnd(s, i, true);
    if (h !== -1) return { value: s.slice(i, h), end: h, hole: true };
  }
  while (i < s.length && (q ? s[i] !== q : !/[\s>]/.test(s[i]))) {
    const h = holeEnd(s, i, false);
    const e = h === -1 ? i + 1 : h;
    v += s.slice(i, e);
    i = e;
  }
  return { value: v, end: q ? i + 1 : i, hole: false };
}

function maskScriptComments(s) {
  let out = '', copied = 0, nextBlock = -2, nextHtml = -2, nextTick = -2;
  const n = s.length;
  const blank = (a, b) => { out += s.slice(copied, a) + blankKeepNewlines(s.slice(a, b)); copied = b; return b; };
  const find = (needle, cur, pos) => (cur !== -1 && cur < pos ? s.indexOf(needle, pos) : cur);
  const blankHtml = (pos, inTick) => {
    nextHtml = find('-->', nextHtml, pos + 4);
    if (inTick) nextTick = find('`', nextTick, pos + 4);
    return nextHtml === -1 || (inTick && nextTick !== -1 && nextHtml >= nextTick) ? pos + 4 : blank(pos, nextHtml + 3);
  };
  for (let i = 0; i < n;) {
    const c = s[i];
    if (c === '"' || (c === "'" && !(i > 0 && /[A-Za-z0-9]/.test(s[i - 1])))) {
      let j = i + 1;
      while (j < n && s[j] !== c && s[j] !== '\n' && s[j] !== '\r') j += s[j] === '\\' ? 2 : 1;
      i = j < n && s[j] === c ? j + 1 : j;
    } else if (c === '`') {
      let j = i + 1;
      while (j < n && s[j] !== '`') {
        if (s[j] === '\\') j += 2;
        else if (s[j] === '$' && s[j + 1] === '{') j = braceEnd(s, j + 1);
        else if (s[j] === '<' && s.startsWith('<!--', j)) j = blankHtml(j, true);
        else j++;
      }
      i = j < n ? j + 1 : n;
    } else if (c === '<' && s.startsWith('<!--', i)) {
      i = blankHtml(i, false);
    } else if (c === '{' || (c === '/' && s[i + 1] === '*')) {
      let j = c === '{' ? i + 1 : i;
      if (c === '{') while (j < n && /\s/.test(s[j])) j++;
      if (s[j] !== '/' || s[j + 1] !== '*') { i = j; continue; }
      nextBlock = find('*/', nextBlock, j + 2);
      if (nextBlock === -1) { i = j + 2; continue; }
      let k = nextBlock + 2;
      if (c === '{') while (k < n && /\s/.test(s[k])) k++;
      i = c === '{' && s[k] === '}' ? blank(i, k + 1) : blank(j, nextBlock + 2);
    } else if (c === '/' && s[i + 1] === '/' && (copied === i || /[ \t\r\n;{}()]/.test(s[i - 1]))) {
      const e = s.indexOf('\n', i + 2);
      i = blank(i, e === -1 ? n : e);
    } else i++;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

const isNonUrlPath = (relPath) => typeof relPath === 'string' && !/^[a-z]+:\/\//i.test(relPath);
const isJsxScriptPath = (relPath) => isNonUrlPath(relPath) && SCRIPT_MARKUP_RE.test(relPath);

const maskMarkupForScan = (relPath, content) => (isJsxScriptPath(relPath)
  ? maskScriptComments(content).replace(CODE_SAMPLE_DECL_RE, blankKeepNewlines)
  : maskHtml(content));

function readOpeningTag(full, start) {
  const s = full.slice(start, start + TAG_SCAN_CAP);
  const head = /^<[\w$-]+/.exec(s);
  if (!head) return { closed: false };
  let i = head[0].length;
  const attrs = [];
  const holes = [];
  while (i < s.length && s[i] !== '>') {
    if (/[\s/]/.test(s[i])) { i++; continue; }
    if (s[i] === '<') return { closed: false };
    const h = holeEnd(s, i, true);
    if (h !== -1) { holes.push(s.slice(i, h)); i = h; continue; }
    const attrStart = i;
    let name = '';
    while (i < s.length && !/[\s=>/<]/.test(s[i]) && holeEnd(s, i, false) === -1) name += s[i++];
    if (!name) { i++; continue; }
    while (/\s/.test(s[i] || '')) i++;
    if (s[i] !== '=') {
      attrs.push({ name, value: '', hasValue: false, hole: false, offset: start + attrStart });
      continue;
    }
    i++;
    while (/\s/.test(s[i] || '')) i++;
    const { value, end, hole } = readHtmlAttrValue(s, i);
    if (!hole && /<[A-Za-z/]/.test(value)) return { closed: false };
    attrs.push({ name, value, hasValue: true, hole, offset: start + attrStart });
    i = end;
  }
  if (i >= s.length || s[i] !== '>') return { closed: false };
  return { closed: true, end: start + i + 1, raw: s.slice(0, i + 1), attrs, holes };
}

function findMissingAltImages(relPath, content, splicesAttrs) {
  const masked = maskMarkupForScan(relPath, content);
  // Match <img> case-sensitively in JSX/TSX/JS/TS/MDX (<Img>/<IMG> is a component, #30958), case-insensitively in HTML.
  const isJsx = isJsxScriptPath(relPath);
  const isComponentLang = isNonUrlPath(relPath) && COMPONENT_MARKUP_RE.test(relPath);
  const out = [];
  for (const m of masked.matchAll(isJsx ? /<img(?=[\s>/])/g : /<img(?=[\s>/])/gi)) {
    if (isComponentLang && content.slice(m.index, m.index + 4) === '<Img') continue;
    const tag = readOpeningTag(masked, m.index);
    if (!tag.closed || (splicesAttrs && splicesAttrs(tag.raw))) continue;
    const ok = tag.holes.some((h) => IMG_SPREAD_OR_SHORTHAND_RE.test(h)) || tag.attrs.some((a) => {
      const n = a.name.toLowerCase();
      if (/^(?:alt|:alt|v-bind:alt|\[(?:attr\.)?alt\]|th:alt|v-bind)$/.test(n)) return true;
      if (/^(?:(?:v-bind:|:)?aria-label(?:ledby)?|\[(?:attr\.)?aria-label(?:ledby)?\])$/.test(n)) return a.hole || a.value.trim() !== '';
      if (n === 'aria-hidden') return !a.hasValue || /^(?:true|\{\s*true\s*\})$/i.test(a.value.trim());
      if (n === 'role') return /^(?:presentation|none)$/i.test(a.value.trim());
      return false;
    });
    if (!ok) out.push({ index: m.index });
  }
  return out;
}

function findInvalidRoles(relPath, content) {
  const masked = maskMarkupForScan(relPath, content);
  const out = [];
  for (const m of masked.matchAll(/<([a-z][a-z0-9]*)(?=[\s>/])/g)) {
    const tag = readOpeningTag(masked, m.index);
    if (!tag.closed) continue;
    for (const a of tag.attrs) {
      if (a.name.toLowerCase() !== 'role' || !a.hasValue || a.hole) continue;
      const val = a.value.trim();
      if (/^[A-Za-z]+$/.test(val) && !VALID_ARIA_ROLES.has(val.toLowerCase())) out.push({ index: a.offset, role: val });
    }
  }
  return out;
}

function isNonLandmarkHtmlDoc(content) {
  const masked = maskHtml(content);
  if (!/<\/body\s*>/i.test(masked)) return true;
  if (/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?refresh["']?/i.test(masked) || /<frameset[\s>]/i.test(masked)) return true;
  const inner = bodyInner(content);
  if (inner !== null && /<script[\s>]/i.test(content)) {
    const body = maskHtml(inner, ['script', 'noscript', 'template', 'style']).trim();
    if (body && !/\{\{|\{%|<%/.test(body) && /^<(?:div|canvas)\b[^>]*>\s*<\/(?:div|canvas)>$/i.test(body)) return true;
  }
  return false;
}

const hasMainLandmark = (content) => /<main(?=[\s>/])|\brole\s*=\s*["']main["']/i.test(maskHtml(content));

module.exports = {
  TAG_SCAN_CAP, VALID_ARIA_ROLES, COMPONENT_MARKUP_RE, braceEnd, holeEnd, readHtmlAttrValue,
  maskMarkupForScan, readOpeningTag, findMissingAltImages, findInvalidRoles, isNonLandmarkHtmlDoc, hasMainLandmark,
};
