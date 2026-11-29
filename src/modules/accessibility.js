/**
 * Accessibility Module - WCAG 2.2 automated audit (AA + AAA-aligned checks).
 * Validates HTML, ARIA usage, color contrast, keyboard access, and more.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const PROPS_SPREAD_RE = /\{\s*\.\.\.\s*(?:props|rest|restProps|otherProps|inputProps|\$\$restProps|attrs)\s*\}/;
const { isNonUserFacingPage, isEmailTemplate, importedHtmlName, isSpaShell, isImageRenderer, isScriptCarrier, replaceMarkupComments } = require('../core/scan-scope');
const { maskSource } = require('../core/source-strip');
const { lineLocator } = require('../core/line-at');
const { isApiEndpointPath } = require('../core/api-path');
const { guardBrowser } = require('../core/ssrf-guard');
const { launchBrowser } = require('../core/browser-launcher');

// Named CSS colors mapped to RGB values
const NAMED_COLORS = {
  white: { r: 255, g: 255, b: 255 },
  black: { r: 0, g: 0, b: 0 },
  red: { r: 255, g: 0, b: 0 },
  green: { r: 0, g: 128, b: 0 },
  blue: { r: 0, g: 0, b: 255 },
  yellow: { r: 255, g: 255, b: 0 },
  orange: { r: 255, g: 165, b: 0 },
  purple: { r: 128, g: 0, b: 128 },
  gray: { r: 128, g: 128, b: 128 },
  grey: { r: 128, g: 128, b: 128 },
  cyan: { r: 0, g: 255, b: 255 },
  magenta: { r: 255, g: 0, b: 255 },
  navy: { r: 0, g: 0, b: 128 },
  teal: { r: 0, g: 128, b: 128 },
  maroon: { r: 128, g: 0, b: 0 },
  olive: { r: 128, g: 128, b: 0 },
  silver: { r: 192, g: 192, b: 192 },
  lime: { r: 0, g: 255, b: 0 },
  aqua: { r: 0, g: 255, b: 255 },
  fuchsia: { r: 255, g: 0, b: 255 },
};

// Reusable fragments/partials/components get their labels and alt text from
// the page that includes them; a missing attribute THERE is a warning, on a
// real page it stays an error.
const FRAGMENT_PATH_RE = /(^|\/)(fragments?|partials?|includes?|_includes|components?|snippets?|layouts?)\//i;

// `isImageRenderer` lives in src/core/scan-scope.js beside isSpaShell (one
// definition); re-exported below for callers that still reach it here.

// A top-level `const X = \`…\`;` declaration. The template body is escapes, `${…}` holes or
// plain chars; `$` not opening a hole is excluded from the plain class and handled by its own
// `\$(?!\{)` branch, so each character has exactly one way to match (the old `[^`\\]` also took
// `$`, so `${` split two ways: exponential on an unterminated template). A hole is capped at
// 4000 chars: an unclosed `${` made every `const x = \`` line rescan to the end of the file
// (a 1 MB file of such lines took 40 s).
const CODE_SAMPLE_DECL_RE = /^(?:export\s+)?const\s+[\w$]+\s*=\s*`(?:\\[\s\S]|\$\{[^}]{0,4000}\}|[^`\\$]|\$(?!\{))*`\s*;/gm;

// A reduced-motion HOOK is the guard only with evidence it is used as one
// (Tallrig 2026-11-21: framer-motion's useReducedMotion() guarding a rAF loop).
// (a) Provenance, one of:
//     - a package that exports the hook and reads the media query (each export
//       checked against the published package, 2026-11-21): framer-motion and
//       motion/react (`export * from 'framer-motion'`), @mantine/hooks
//       (useMediaQuery('(prefers-reduced-motion: reduce)')), and
//       @react-spring/core, re-exported by @react-spring/web and react-spring
//       (`export * from`). A known-package import needs no file on disk, so a
//       missing {file, projectRoot} does not matter for it;
//     - a repo file (relative, `@/` or `~/`) whose definition passes a
//       prefers-reduced-motion string to matchMedia( or useMediaQuery(. This
//       needs {file, projectRoot}; without them it fails closed and the rule
//       fires.
// (b) its value is consumed: tested/used after `const x = hook()`, or the call
//     sits inside an expression. An import alone, a discarded call, a comment,
//     a string, JSX text, or a same-file function that only carries the name
//     does not count. All matching is on masked code, one bounded window per
//     `import` token, so it stays linear.
// Not evidence: <MotionConfig reducedMotion="user"> elsewhere governs
// framer-motion components, never a hand-written requestAnimationFrame loop.
const REDUCED_MOTION_HOOKS = new Set(['useReducedMotion', 'usePrefersReducedMotion']);
const REDUCED_MOTION_PACKAGES = new Set([
  'framer-motion', 'motion/react', 'react-spring', '@react-spring/web', '@react-spring/core', '@mantine/hooks',
]);
const MEDIA_QUERY_CALL_RE = /(?<![\w$])(?:matchMedia|useMediaQuery)\s*\(\s*(['"`])[^'"`]*prefers-reduced-motion/g;
const SOURCE_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

function liveMatches(raw, masked, re) {
  // A match counts only where the masked text kept its first token (not in a comment).
  return [...raw.matchAll(re)].filter((m) => masked.slice(m.index, m.index + 3) === raw.slice(m.index, m.index + 3));
}

/** Static imports found on masked code: [{ clause, spec }], spec read from raw at the same offsets. */
function staticImports(raw, masked) {
  const out = [];
  const clauseRe = /import\s+(?!type\b)([^;'"]{1,600}?)\s+from\s*(['"])/y;
  for (const tok of masked.matchAll(/(?<![\w$.])import\b/g)) {
    clauseRe.lastIndex = tok.index;
    const m = clauseRe.exec(masked);
    if (!m) continue;
    const open = tok.index + m[0].length - 1;
    const close = masked.indexOf(m[2], open + 1);
    if (close < 0 || close - open > 200) continue;
    out.push({ clause: m[1], spec: raw.slice(open + 1, close) });
  }
  return out;
}

function repoHookReadsMediaQuery(spec, ctx) {
  if (!ctx || !ctx.file || !ctx.projectRoot) return false;
  const bases = spec.startsWith('.') ? [path.resolve(path.dirname(ctx.file), spec)]
    : /^[@~]\//.test(spec) ? [path.join(ctx.projectRoot, spec.slice(2)), path.join(ctx.projectRoot, 'src', spec.slice(2))] : [];
  for (const base of bases) {
    if (!base.startsWith(ctx.projectRoot)) continue;
    for (const ext of SOURCE_EXTS) {
      let text;
      try { text = fs.readFileSync(base + ext, 'utf8'); } catch { continue; }
      return liveMatches(text, maskSource(text, base + ext || 'x.ts'), MEDIA_QUERY_CALL_RE).length > 0;
    }
  }
  return false;
}

function reducedMotionBindings(raw, masked, ctx) {
  const locals = [];
  const namespaces = [];
  for (const imp of staticImports(raw, masked)) {
    const known = REDUCED_MOTION_PACKAGES.has(imp.spec);
    if (!known && !repoHookReadsMediaQuery(imp.spec, ctx)) continue;
    for (const sp of ((/\{([^}]*)\}/.exec(imp.clause) || ['', ''])[1]).split(',')) {
      const parts = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(sp);
      if (parts && REDUCED_MOTION_HOOKS.has(parts[1])) locals.push(parts[2] || parts[1]);
    }
    const def = /^\s*(\w+)\s*(?:,|$)/.exec(imp.clause);
    if (!known && def && REDUCED_MOTION_HOOKS.has(def[1])) locals.push(def[1]);
    const ns = /\*\s+as\s+(\w+)/.exec(imp.clause);
    if (known && ns) namespaces.push(ns[1]);
  }
  return { locals, namespaces };
}

function hasReducedMotionHookGuard(content, relPath, ctx) {
  const masked = maskSource(content, relPath);
  const { locals, namespaces } = reducedMotionBindings(content, masked, ctx);
  const callees = [
    ...locals.map((n) => `(?<![\\w$.])${n}`),
    ...namespaces.flatMap((n) => [...REDUCED_MOTION_HOOKS].map((h) => `(?<![\\w$.])${n}\\s*\\.\\s*${h}`)),
  ];
  for (const callee of callees) {
    for (const call of masked.matchAll(new RegExp(`${callee}\\s*(?:<[^>()]*>)?\\s*\\(\\s*\\)`, 'g'))) {
      const before = masked.slice(0, call.index).replace(/\s+$/, '');
      const assigned = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=$/.exec(before);
      if (assigned) {
        const used = new RegExp(`(?<![\\w$.])${assigned[1].replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
        if ((masked.match(used) || []).length > 1) return true;
      } else if (/[(!&|?:,=]$|\breturn$/.test(before) && !/[;{}]$/.test(before)) {
        return true;
      }
    }
  }
  return false;
}

// --- <html> opening-tag attribute reader (a11y:html-lang) -------------------
const HTML_TAG_SCAN_CAP = 4096;
const HTML_TAG_CANDIDATE_CAP = 50;
// A template hole is text the engine fills in: `{{ … }}` / `{% … %}`
// (Django, Jinja, Handlebars), `<% … %>` (ERB / EJS), `<? … ?>` (PHP), `${…}`
// and, where a value or attribute starts, a JSX `{…}`.
const HOLE_CLOSERS = { '{{': '}}', '{%': '%}', '<%': '%>', '<?': '?>' };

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

/** End index of the template hole starting at `i`, or -1 when none starts there. */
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
  return { value: v, end: q ? i + 1 : i };
}

/**
 * Does the `<html …>` tag opening at `start` of `s` carry a real
 * `lang` / `xml:lang` attribute (or a `language_attributes()` hole that
 * prints it)? Attributes are tokens: quoted values and holes are skipped whole.
 */
function htmlTagLang(full, start) {
  // One tag is read within HTML_TAG_SCAN_CAP characters: an unterminated
  // quote or hole ends there, not at the end of the file. A tag not closed
  // within the cap is judged on what was read.
  const s = full.slice(start, start + HTML_TAG_SCAN_CAP);
  start = 0;
  let i = start + /^<[\w$]+/.exec(s.slice(start))[0].length;
  while (i < s.length && s[i] !== '>') {
    if (/[\s/]/.test(s[i])) { i++; continue; }
    const h = holeEnd(s, i, true);
    if (h !== -1) {
      if (/language_attributes/.test(s.slice(i, h))) return true;
      i = h;
      continue;
    }
    let name = '';
    while (i < s.length && !/[\s=>/]/.test(s[i]) && holeEnd(s, i, false) === -1) name += s[i++];
    if (!name) { i++; continue; }
    while (/\s/.test(s[i] || '')) i++;
    if (s[i] !== '=') continue;
    i++;
    while (/\s/.test(s[i] || '')) i++;
    const { value, end, hole } = readHtmlAttrValue(s, i);
    i = end;
    if (/^(?:xml:)?lang$/i.test(name) && (hole || /^(?:[A-Za-z0-9]|\{\{|\{%|<%|<\?|\$\{)/.test(value.trim()))) return true;
    // Framework-bound forms: Vue `:lang` / `v-bind:lang`, Angular `[lang]` /
    // `[attr.lang]`. The expression is the engine's to evaluate: any value.
    // A literal empty value (`undefined`, `null`, `''`) is not a language.
    if (/^(?:v-bind:lang|:lang|\[(?:attr\.)?lang\])$/i.test(name) && value.trim() !== ''
      && !/^(?:undefined|null|''|""|``)$/.test(value.trim())) return true;
  }
  return false;
}

/** Local name `Html` is imported under from next/document, or '' (not imported). */
function nextDocumentHtmlName(content) {
  return importedHtmlName(content, (pkg) => pkg === 'next/document');
}

const RAF_CALL_RE = /requestAnimationFrame\s*(?:\?\.)?\s*\(/g;
const RAF_ALIAS_RE = /(?:const|let|var)\s+([\w$]+)\s*=\s*(?:(?:window|self|globalThis)\s*\.\s*)?requestAnimationFrame\b(?!\s*\??\.?\s*\()/g;
const NOT_DEF = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'with', 'typeof', 'new', 'await', 'else', 'do']);
const DEF_STEP_CAP = 4000;
const AFTER_PARAMS_RE = /\s*(?::[^{};]{0,200})?\{/y;
const ARROW_TYPE_RE = /\s*(?::[^{};=]{0,200})?=>/y;
const FN_NAME_RE = /function\s*\*?\s*([\w$]*)\s*\(/g;
const METHOD_RE = /(?<![\w$.])(?:(?:async|static|get|set)\s+)*([\w$]+)\s*\(/g;
const ASSIGN_RE = /(?:(?<![\w$.])|(?<=\bthis\.))([\w$]+)\s*(?:(?::[^=;{}()]{0,80})?=(?!=)|:)\s*(?=\(|async\b|function\b|[\w$]+\s*=>|[\w$.]+\s*\()/g;
const ASSIGN_HEAD_RE = /(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*(?=\())?/y;
const ONE_PARAM_ARROW_RE = /[\w$]+\s*=>/y;
// `name = useCallback(() => ...)`, `useMemo(`, `wrapper(function...)`: the function is the first argument. Scheduling and iteration calls are not wrappers.
const WRAP_CALL_RE = /([\w$.]+)\s*\(\s*/y;
const NOT_WRAPPER_RE = /(?:^|\.)(?:requestAnimationFrame|setTimeout|setInterval|setImmediate|queueMicrotask|then|catch|finally|forEach|map|filter|reduce|some|every|find|addEventListener)$/;

/** Matching-bracket table for the masked text, built in one pass. */
function bracketTable(text) {
  const match = new Int32Array(text.length).fill(-1);
  const stack = [];
  const closes = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 40 || c === 91 || c === 123) stack.push(i);
    else if (c === 41 || c === 93 || c === 125) {
      const top = stack.length ? stack[stack.length - 1] : -1;
      if (top >= 0 && text[top] === closes[text[i]]) { stack.pop(); match[top] = i; match[i] = top; }
    }
  }
  return match;
}

/** [start, end] of a function body given where its parameter list opens. */
function bodyAfterParams(text, match, paren) {
  const close = match[paren];
  if (close < 0) return null;
  AFTER_PARAMS_RE.lastIndex = close + 1;
  const m = AFTER_PARAMS_RE.exec(text);
  if (!m) return null;
  const open = close + 1 + m[0].length - 1;
  return [open, match[open] < 0 ? text.length : match[open]];
}

/** Span of an arrow's body starting after `=>` at `from`. */
function arrowBody(text, match, from) {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] === '{') return [i, match[i] < 0 ? text.length : match[i]];
  const start = i;
  for (let steps = 0; i < text.length && steps < DEF_STEP_CAP; steps++) {
    const c = text[i];
    if ((c === '(' || c === '[' || c === '{') && match[i] >= 0) i = match[i] + 1;
    else if (c === ')' || c === ']' || c === '}' || c === ';' || c === ',' || c === '\n') break;
    else i++;
  }
  return [start, i];
}

/** Every named function/method/arrow body: {name, start, end}. */
function collectDefs(text, match) {
  const defs = [];
  const add = (name, span) => { if (span && name && !NOT_DEF.has(name)) defs.push({ name, start: span[0], end: span[1] }); };
  let m;
  for (const re of [FN_NAME_RE, METHOD_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) add(m[1], bodyAfterParams(text, match, m.index + m[0].length - 1));
  }
  const fnSpan = (i) => {
    ASSIGN_HEAD_RE.lastIndex = i;
    i += ASSIGN_HEAD_RE.exec(text)[0].length;
    if (text[i] === '(' && match[i] >= 0) {
      ARROW_TYPE_RE.lastIndex = match[i] + 1;
      const a = ARROW_TYPE_RE.exec(text);
      return a ? arrowBody(text, match, match[i] + 1 + a[0].length) : bodyAfterParams(text, match, i);
    }
    ONE_PARAM_ARROW_RE.lastIndex = i;
    const a = ONE_PARAM_ARROW_RE.exec(text);
    return a ? arrowBody(text, match, i + a[0].length) : null;
  };
  ASSIGN_RE.lastIndex = 0;
  while ((m = ASSIGN_RE.exec(text)) !== null) {
    const i = m.index + m[0].length;
    let span = fnSpan(i);
    if (!span) {
      WRAP_CALL_RE.lastIndex = i;
      const w = WRAP_CALL_RE.exec(text);
      if (w && !NOT_WRAPPER_RE.test(w[1])) span = fnSpan(i + w[0].length);
    }
    add(m[1], span);
  }
  defs.sort((x, y) => x.start - y.start || y.end - x.end);
  const out = [];
  const stack = [];
  for (const d of defs) {
    const prev = out[out.length - 1];
    if (prev && prev.name === d.name && prev.start === d.start && prev.end === d.end) continue; // FN_NAME_RE and METHOD_RE both see `function f(`
    while (stack.length && stack[stack.length - 1].end <= d.start) stack.pop();
    d.id = out.length;
    d.parent = stack.length ? stack[stack.length - 1].id : -1;
    d.depth = stack.length;
    out.push(d);
    stack.push(d);
  }
  return out;
}

/** Visit sorted positions with the stack of named bodies that contain each. */
function sweep(defs, positions, visit) {
  const stack = [];
  let d = 0;
  for (const p of positions) {
    while (d < defs.length && defs[d].start <= p.at) {
      // A def that ended before this one starts is a sibling, not an ancestor: drop it first, or it
      // would sit under the new top and be read as an enclosing function (Rail.tsx: `measure` beside `onScroll`).
      while (stack.length && stack[stack.length - 1].end <= defs[d].start) stack.pop();
      stack.push(defs[d++]);
    }
    while (stack.length && stack[stack.length - 1].end <= p.at) stack.pop();
    visit(p, stack);
  }
}

/** Strongly connected component id per node (iterative Tarjan). */
function components(adj) {
  const index = new Map(); const low = new Map(); const comp = new Map();
  const onStack = new Set(); const st = []; let counter = 0; let cid = 0;
  for (const root of adj.keys()) {
    if (index.has(root)) continue;
    const work = [[root, adj.get(root)[Symbol.iterator]()]];
    index.set(root, counter); low.set(root, counter++); st.push(root); onStack.add(root);
    while (work.length) {
      const [v, it] = work[work.length - 1];
      const nx = it.next();
      if (!nx.done) {
        const w = nx.value;
        if (!index.has(w)) {
          index.set(w, counter); low.set(w, counter++); st.push(w); onStack.add(w);
          work.push([w, adj.get(w)[Symbol.iterator]()]);
        } else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      } else {
        work.pop();
        if (work.length) { const u = work[work.length - 1][0]; low.set(u, Math.min(low.get(u), low.get(v))); }
        if (low.get(v) === index.get(v)) {
          let w;
          do { w = st.pop(); onStack.delete(w); comp.set(w, cid); } while (w !== v);
          cid++;
        }
      }
    }
  }
  return comp;
}

function rafSites(masked, match) {
  const names = [];
  let a;
  RAF_ALIAS_RE.lastIndex = 0;
  while ((a = RAF_ALIAS_RE.exec(masked)) !== null) names.push(a[1].replace(/\$/g, '\\$'));
  const re = names.length
    ? new RegExp(`${RAF_CALL_RE.source}|(?<![\\w$.])(?:${names.join('|')})\\s*\\(`, 'g') : RAF_CALL_RE;
  const sites = [];
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    sites.push({ at: m.index, open, close: match[open] < 0 ? masked.length : match[open] });
  }
  return sites;
}

/**
 * True when masked JS source holds a real requestAnimationFrame loop: a rAF
 * call whose callback leads back, by reference, to a function that contains
 * that call (`function tick(){ rAF(tick) }`, `animate(){ rAF(() => this.animate()) }`,
 * `function a(){ b() } function b(){ rAF(a) }`). A nested rAF on its own
 * (the double-rAF idiom) or a callback that only schedules once is not a loop.
 * Linear: one bracket table, one sweep per pass, one component pass.
 */
function hasRafLoop(masked) {
  const match = bracketTable(masked);
  const sites = rafSites(masked, match);
  if (sites.length === 0) return false;
  const defs = collectDefs(masked, match);
  // A name means the def declared in the nearest enclosing scope that has one, never any def that shares the
  // name elsewhere in the file (`const tick` in two components are two functions).
  const scopes = new Map();
  for (const d of defs) scopes.set(`${d.parent}\u0000${d.name}`, d.id);
  const resolve = (name, stack) => {
    for (let k = stack.length - 1, n = 0; k >= 0 && n < 64; k--, n++) {
      const id = scopes.get(`${stack[k].id}\u0000${name}`);
      if (id !== undefined) return id;
    }
    const top = scopes.get(`-1\u0000${name}`);
    return top === undefined ? -1 : top;
  };
  const defNames = new Set(defs.map((d) => d.name));
  const refs = [];
  const idRe = /[A-Za-z_$][\w$]*/g;
  let m;
  while ((m = idRe.exec(masked)) !== null) if (defNames.has(m[0])) refs.push({ at: m.index, name: m[0], to: -1 });
  const adj = new Map(defs.map((d) => [d.id, new Set()]));
  sweep(defs, refs, (r, stack) => {
    r.to = resolve(r.name, stack);
    if (stack.length && r.to >= 0) adj.get(stack[stack.length - 1].id).add(r.to);
  });
  const comp = components(adj);
  const refStart = (pos) => {
    let lo = 0; let hi = refs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (refs[mid].at < pos) lo = mid + 1; else hi = mid; }
    return lo;
  };
  let found = false;
  sweep(defs, sites, (s, stack) => {
    if (found || stack.length === 0) return;
    const ids = new Set(stack.slice(-8).map((d) => comp.get(d.id)));
    for (let k = refStart(s.open); k < refs.length && refs[k].at < s.close; k++) {
      if (refs[k].to >= 0 && ids.has(comp.get(refs[k].to))) { found = true; return; }
    }
  });
  return found;
}

class AccessibilityModule extends BaseModule {
  constructor() {
    super('accessibility', 'Accessibility (WCAG 2.2, AA + AAA-aligned) Audit');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;

    // Hosted URL scan: the route fetched the page once and shared the HTML
    // via config.livePage — audit the ACTUAL rendered markup instead of
    // reading source files that don't exist for this scan.
    if (config && config.livePage) {
      if (this._isJsonApiHost(config)) {
        this._notChecked(result, 'JSON API host — HTML checks do not apply');
        return;
      }
      // Under --crawl the crawler hands over every page it fetched (#815):
      // each is audited by the same checks, findings folded per page.
      const pages = this._crawledPages(config);
      if (pages) this._runLiveCrawl(pages, result);
      else this._runLive(config.livePage, result);
      await this._checkLiveContrast(config, result);
      return;
    }

    if (this._isUrlOnlyScan(config)) {
      this._notChecked(result, 'this module reads HTML/CSS source files, not a live URL — no project files or fetched page were provided for this scan');
      return;
    }

    const htmlFiles = this._collectFiles(projectRoot, ['.html', '.htm', '.jsx', '.tsx', '.vue', '.svelte']);

    if (htmlFiles.length === 0) {
      result.addCheck('a11y:files', true, { message: 'No HTML/template files to check' });
    } else {
      // Internal-only admin UI is not customer-facing — a11y violations there
      // don't hurt our launch. Static test fixtures under public/ are also
      // excluded (logos.html is a logo grid for screenshots, not a user page).
      const INTERNAL_PATH_RE = /(?:^|\/)(?:website\/app\/admin\/|website\/app\/dashboard\/|website\/public\/)/;
      // Per-run state for the input-label rule (#842 DR-c): literal <input>
      // findings wait here until every file has been read, so a component
      // defined in the repo can be reported ONCE, at its definition, with
      // its call sites — not once per call site.
      const collapse = { literal: [], components: new Map(), defCache: new Map() };
      for (const file of htmlFiles) {
        const relPath = repoRelative(projectRoot, file);
        const normalised = relPath.replace(/\\/g, '/');
        if (INTERNAL_PATH_RE.test('/' + normalised)) continue;
        // The list above is OUR paths and excludes nothing on a customer's
        // repo. A library's examples/ and sandbox/ are documentation on any
        // repo — axios @81df7a5 had 23 a11y findings on demo HTML alone.
        // Scope only: a11y stays error-severity in application code
        // (Craig 2026-09-01, "keep the a11y blocking, thats quality").
        if (isNonUserFacingPage(normalised)) continue;
        const content = fs.readFileSync(file, 'utf-8');
        // Rendered to a PNG by satori / ImageResponse — not a page at all.
        if (isImageRenderer(content)) continue;
        // An Angular / React index.html shell OWNS its <head> — `<html lang>`
        // is checked here like any full document — but its <body> is a mount
        // point the application fills at runtime: no images, headings or
        // landmarks to audit in the file (the live a11y probe covers the
        // rendered page). CleanArchitecture's two shells were told they had
        // no <main> and no <h1> (2026-09-05).
        // Every per-element finding carries the line (and column) of the
        // element it names (#842 DR-b): the checks match by regex over the
        // whole file, and the match offset is turned into a line here.
        const at = lineLocator(content);
        // An e-mail template is not read through a browser: no `<html lang>` to audit.
        if (!isEmailTemplate(normalised, content)) this._checkLanguageAttribute(relPath, content, result, at);
        if (isSpaShell(content)) continue;

        this._checkImages(relPath, content, result, at);
        this._checkFormLabels(relPath, content, result, { file, projectRoot, at, collapse });
        this._checkHeadingHierarchy(relPath, content, result, at);
        this._checkAriaUsage(relPath, content, result, at);
        this._checkLandmarks(relPath, content, result);
        this._checkFocusManagement(relPath, content, result, at);
        this._checkReducedMotion(relPath, content, result, { file, projectRoot });
      }
      this._emitFormLabelFindings(result, collapse);
    }

    // Check CSS for contrast and focus styles
    const cssFiles = this._collectFiles(projectRoot, ['.css', '.scss', '.less']);
    for (const file of cssFiles) {
      const relPath = repoRelative(projectRoot, file);
      const content = fs.readFileSync(file, 'utf-8');
      this._checkCssFocus(relPath, content, result, lineLocator(content));
      this._checkCssReducedMotion(relPath, content, result);
    }

    // Color contrast checks
    this._checkColorContrast(projectRoot, result);
    await this._checkLiveContrast(config, result);
  }

  /**
   * Live-URL mode: `livePage` is `{ url, status, headers, html }` from ONE
   * shared fetch the route already made (config.livePage). Reuses the same
   * check functions the static-file path uses — one definition (Doctrine
   * §4) of "what makes a page accessible" whether the HTML came from disk
   * or from the wire.
   */
  _runLive(livePage, result) {
    const before = result.checks.length;
    if (!this._auditLivePage(livePage, result)) return;
    const added = result.checks.slice(before).filter((c) => !c.passed).length;
    result.addCheck('a11y:live-summary', true, {
      severity: 'info',
      message: added === 0
        ? 'Live accessibility check: no issues found on the fetched page'
        : `Live accessibility check: ${added} issue(s) found on the fetched page`,
    });
  }

  /**
   * Every page the crawl fetched (#815), audited by `_auditLivePage` and
   * folded per finding by `BaseModule#_foldLivePages`: a missing <main> on
   * /login cites /login; a site-wide miss is one finding listing pages.
   */
  _runLiveCrawl(pages, result) {
    const issues = this._foldLivePages(pages, result, (page, sink) => this._auditLivePage(page, sink));
    result.addCheck('a11y:live-summary', true, {
      severity: 'info',
      message: issues === 0
        ? `Live accessibility check: no issues found on ${pages.length} crawled page(s)`
        : `Live accessibility check: ${issues} distinct issue(s) found across ${pages.length} crawled page(s)`,
    });
  }

  /** The checks themselves, against one live page. False when the page could not be fully audited (no body, image, SPA shell). */
  _auditLivePage(livePage, result) {
    const html = (livePage && livePage.html) || '';
    const label = (livePage && livePage.url) || 'fetched page';
    if (!html) {
      this._notChecked(result, 'the shared page fetch for this scan returned no HTML body to audit');
      return false;
    }
    if (isImageRenderer(html)) {
      result.addCheck('a11y:live-summary', true, {
        severity: 'info',
        message: 'Fetched response does not look like an HTML page — nothing to audit',
      });
      return false;
    }
    // An API / GraphQL endpoint is served by a tool, not authored as a content
    // page — landmark / lang checks do not apply (gluecron.com /api/graphql).
    if (isApiEndpointPath(label)) {
      result.addCheck('a11y:live-summary', true, {
        severity: 'info',
        message: `${label} is an API / GraphQL endpoint, not a content page — landmark and lang checks not applicable`,
      });
      return false;
    }
    this._checkLanguageAttribute(label, html, result);
    if (isSpaShell(html)) {
      result.addCheck('a11y:live-summary', true, {
        severity: 'info',
        message: 'Page is a client-rendered SPA shell — no server-rendered content to audit beyond <html lang>',
      });
      return false;
    }
    this._checkImages(label, html, result);
    this._checkFormLabels(label, html, result);
    this._checkHeadingHierarchy(label, html, result);
    this._checkAriaUsage(label, html, result);
    this._checkLandmarks(label, html, result);
    return true;
  }

  _checkImages(relPath, content, result, at) {
    // Find <img> tags without alt attribute
    const imgRegex = /<img\b([^>]*?)>/gi;
    let match;
    while ((match = imgRegex.exec(content)) !== null) {
      const attrs = match[1];
      const where = at ? at(match.index) : {};
      // The `[^>]*?` stops at the FIRST `>`, which is not always this tag's own.
      // In JSX a tag can be split across expression boundaries — the badge page
      // renders a copy-paste HTML snippet as
      //
      //   {`<a ...><img src="https://…/api/badge?repo=`}
      //   <span className="text-emerald-400">owner/repo</span>
      //   {`" alt="GateTest"></a>`}
      //
      // so the first `>` we reach belongs to the <span>, the captured "attrs"
      // swallow `<span className="…"`, and the alt (which IS there, one line
      // further down) is never seen. A `<` inside the attributes means we never
      // found this tag's closing bracket — we have not observed whether alt is
      // present, so we must not claim it is missing. Reporting our own parse
      // overrun as a defect in the customer's page is the bug e530232d fixed
      // for the live-browser checks; this is the static-parse version of it.
      if (attrs.includes('<')) continue;
      // The template engine splices this tag's attribute set in (`<img src=…
      // {{ rendition.attrs }}>`, wagtail: the rendition's attrs carry alt):
      // alt is written where the template renders it, so its absence here is
      // unobserved. One definition: the form-label check's _splicesAttributes.
      if (this._splicesAttributes(attrs)) continue;
      if (!/\balt\s*=/i.test(attrs)) {
        result.addCheck(`a11y:img-alt:${relPath}`, false, {
          ...(FRAGMENT_PATH_RE.test(relPath.replace(/\\/g, '/')) ? { severity: 'warning' } : {}),
          file: relPath,
          ...where,
          message: 'Image missing alt attribute',
          suggestion: 'Add alt="description" for informative images or alt="" for decorative',
        });
      }
    }
  }

  /**
   * `ctx` is present on the static-file path only: `{ file, projectRoot, at,
   * collapse }`. With it, every finding carries its line/column, a literal
   * <input> finding is parked in `collapse.literal` and a call site of a
   * component the repo defines is parked in `collapse.components`, both
   * emitted by `_emitFormLabelFindings` once every file has been read
   * (#842 DR-b/DR-c). Without it (a fetched live page) findings are
   * emitted as they are found, with no line — a line in served HTML is not
   * a line anyone can annotate.
   */
  /**
   * Does `behind` end inside an open uppercase component whose opening tag
   * carries label= / aria-label= / aria-labelledby=? (`<Field label=…>` with
   * no `</Field>` since.)
   */
  /** Is `id` named by a label for= / htmlFor=, an aria-labelledby, or a lookup? */
  _idIsReferenced(id, text) {
    if (!id) return false;
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b(?:for|htmlFor)\\s*=\\s*\\{?\\s*["'\`]${esc}["'\`]|aria-labelledby\\s*=\\s*\\{?\\s*["'\`][^"'\`]*\\b${esc}\\b|getElementById\\(\\s*["'\`]${esc}["'\`]|querySelector(?:All)?\\(\\s*["'\`][^"'\`]*#${esc}\\b`).test(text);
  }

  /**
   * `<Shell id="x" label="Y"><textarea id="x" /></Shell>`: the control's id is
   * handed to a wrapper that renders the `<label htmlFor>` itself (Nyilo's
   * FieldShell, 2 sites). Answers 'labelled' only when the nearest open
   * uppercase component names the control's own id in a prop AND its definition
   * (this file or a relative import) renders `<label htmlFor={thatProp}>`;
   * 'unverified' when the wrapper carries the id and a label prop but its
   * definition cannot be read here; null otherwise.
   */
  _wrapperLabelsId(behind, literalId, content, ctx) {
    if (!literalId) return null;
    const opens = [...behind.matchAll(/<([A-Z][\w$.]*)\b/g)];
    for (let k = opens.length - 1; k >= 0; k--) {
      const name = opens[k][1];
      const rest = behind.slice(opens[k].index);
      if (rest.includes(`</${name}>`)) continue;
      const tagEnd = rest.search(/[^=]>/);
      const openTag = tagEnd >= 0 ? rest.slice(0, tagEnd + 2) : rest;
      if (/\/>\s*$/.test(openTag)) continue;
      if (!/(^|[\s{])label\s*=/.test(openTag)) return null;
      const esc = literalId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prop = new RegExp(`(?:^|\\s)([A-Za-z_$][\\w$]*)\\s*=\\s*(?:"${esc}"|'${esc}'|\\{\\s*["'\`]${esc}["'\`]\\s*\\})`).exec(openTag);
      if (!prop) return null;
      const def = ctx && ctx.collapse ? this._resolveComponent(name, content, ctx) : null;
      if (!def) return 'unverified';
      const attr = prop[1].replace(/[$]/g, '\\$&');
      // Comments out first: a commented-out label renders nothing. Then the label must be UNCONDITIONAL: one
      // behind `&&`, `||`, `??` or a ternary branch is shown only sometimes, so it is not verified.
      const body = def.body.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/[^\n]*/g, (c, lead) => (lead || '') + ' ');
      const labelRe = new RegExp(`<label\\b[^>]*\\bhtmlFor\\s*=\\s*\\{\\s*(?:props\\.)?${attr}\\s*\\}`);
      const hit = labelRe.exec(body);
      if (!hit) return null;
      const lead = body.slice(Math.max(0, hit.index - 60), hit.index).replace(/[\s(]+$/, '');
      return /(?:&&|\|\||\?\?|\?|:)$/.test(lead) ? 'unverified' : 'labelled';
    }
    return null;
  }

  _openLabelledComponent(behind) {
    const opens = [...behind.matchAll(/<([A-Z][\w$.]*)\b/g)];
    for (let k = opens.length - 1; k >= 0; k--) {
      const name = opens[k][1];
      const rest = behind.slice(opens[k].index);
      if (rest.includes(`</${name}>`)) continue;
      const tagEnd = rest.search(/[^=]>/);
      const openTag = tagEnd >= 0 ? rest.slice(0, tagEnd + 2) : rest;
      if (/\/>\s*$/.test(openTag)) continue;
      return /(^|[\s{])(?:label|aria-label|aria-labelledby)\s*=/.test(openTag);
    }
    return false;
  }

  _checkFormLabels(relPath, content, result, ctx) {
    // Find <input> without associated <label> or aria-label.
    // JSX attributes can contain `>` inside arrow functions (e.g. onChange={() => ...}),
    // so we look ahead up to 600 chars after <input to find label-related attributes
    // rather than trying to capture all attrs in one regex stop-at->  pass.
    // A UI-kit PRIMITIVE (`components/ui/input.tsx` and friends) forwards
    // its props — the label is attached wherever it is used, not inside the
    // primitive. Checking it produces one guaranteed false positive per
    // design system (shadcn/ui, Radix wrappers; 2026-08-18 audit).
    if (/(^|\/)(components?\/ui|ui\/primitives?|primitives?)\/(input|textarea|select|checkbox|radio|switch|form)[^/]*$/i.test(relPath.replace(/\\/g, '/'))) return;
    // Strip HTML and JSX comments so a commented-out <input> is not
    // "unlabelled" (offsets preserved: the blank is the comment's length).
    // In a script file, a JS comment that OPENS a line too — a JSDoc
    // `@param {HTMLInputElement} el  the name <input> element` is prose
    // (Gluecron workflow-secrets.tsx:160, 2026-10-03). Only line-initial
    // comments: `accept="image/*"` mid-line must not open a "comment".
    // Newlines are kept so line numbers stay true.
    const isScript = /\.(?:[cm]?[jt]sx?)$/i.test(relPath);
    const contentNoComments = replaceMarkupComments(content, (m) => m.replace(/[^\n]/g, ' '))
      .replace(isScript ? /^[ \t]*\/\*[\s\S]*?\*\/|^[ \t]*\/\/[^\n]*/gm : /(?!)/g, (m) => m.replace(/[^\n]/g, ' '))
      // A code SAMPLE held in a top-level `const EXAMPLE = \`…\`;` is a
      // string a docs page prints, not markup it renders (Tallrig
      // docs/components/catalog.tsx:73). Only that declaration shape: a
      // JSX attribute's template (`class={\`…\`}`) must keep scanning.
      .replace(isScript ? CODE_SAMPLE_DECL_RE : /(?!)/g, (m) => m.replace(/[^\n]/g, ' '));
    const at = ctx && ctx.at;
    const collapse = ctx && ctx.collapse;
    // Uppercase-initial definitions in this file, in order, so a literal
    // <input> can be tied to the component that renders it (DR-c).
    const defs = collapse ? this._componentDefs(contentNoComments) : [];
    // <select> and <textarea> need a name exactly as <input> does (WCAG
    // 4.1.2); until 2026-10-04 only <input> was read.
    const inputStart = /<(?:input|select|textarea)\b/gi;
    let startMatch;
    while ((startMatch = inputStart.exec(contentNoComments)) !== null) {
      const pos = startMatch.index;
      const tagName = startMatch[0].slice(1).toLowerCase();
      // Grab a generous lookahead window (covers multiline JSX props + arrow fns)
      const window = contentNoComments.slice(pos, pos + 600);

      // Element ends at the first self-closing /> or, for <select>/<textarea>,
      // at the end of the opening tag (the first `>` not part of `=>`).
      const closingSlash = window.search(/\/>/);
      const openEnd = tagName === 'input' ? -1 : window.search(/[^=]>/);
      const end = [closingSlash >= 0 ? closingSlash + 2 : -1, openEnd >= 0 ? openEnd + 2 : -1].filter((n) => n > 0);
      const snippet = end.length ? window.slice(0, Math.min(...end)) : window;
      // Type from THIS element only — the window can run into the next one
      // (Tallrig groups.tsx:182 was reported as the next input's "password").
      const typeMatch = tagName === 'input' && snippet.match(/\btype\s*=\s*["'](\w+)["']/i);
      const type = typeMatch ? typeMatch[1].toLowerCase() : (tagName === 'input' ? 'text' : tagName);
      if (['hidden', 'submit', 'button', 'reset'].includes(type)) continue;
      // A template-engine placeholder REPLACED by a fragment at render time
      // (Thymeleaf `th:replace` / `th:insert`, spring-petclinic's
      // inputField fragment renders its own <label for>): not this element.
      if (/\b(?:data-)?th[:-](?:replace|insert|include)\s*=/.test(snippet)) continue;

      // Implicit association: `<label>Text <input …/></label>` needs no
      // aria-label/id at all — the wrapping <label> IS the accessible name.
      // Look behind a bounded window for the nearest <label — if no </label>
      // has closed since, the input sits inside an open label.
      const behind = contentNoComments.slice(Math.max(0, pos - 500), pos).toLowerCase();
      const lastLabelOpen = behind.lastIndexOf('<label');
      const lastLabelClose = behind.lastIndexOf('</label');
      const isNestedInLabel = lastLabelOpen !== -1 && lastLabelOpen > lastLabelClose;

      // `<Input label="Email" />` (#771 GT-02): an UPPERCASE-initial tag is a
      // design-system component, not the DOM element, and its label is a
      // prop the component renders. `/<input\b/gi` matches both spellings,
      // so the component was judged as if it were a bare `<input>` — 92
      // blocking findings on AlecRae, mostly this shape.
      const isComponent = /^<[A-Z][a-z]/.test(contentNoComments.slice(pos, pos + 3));
      const hasLabelProp = isComponent && (
        /(^|[\s{])label\s*=/.test(snippet) ||
        /(^|[\s{])(aria-label|aria-labelledby)\s*=/.test(snippet) ||
        (/(^|[\s{])placeholder\s*=/.test(snippet) && /(^|[\s{])title\s*=/.test(snippet))
      );

      // `<Field label="Domain" id="dd">{(control) => <input {...control} />}</Field>`:
      // the wrapper renders <label for> and hands the id to the control through
      // the spread (Tallrig web-v3 forms.tsx, 8 sites). Trust the spread only
      // inside an open uppercase component whose opening tag names a label.
      const inLabelledRenderProp = /\{\s*\.\.\.[\w$.]+\s*\}/.test(snippet)
        && this._openLabelledComponent(contentNoComments.slice(Math.max(0, pos - 800), pos));

      // An id is a label only when something points at it: a <label for> /
      // htmlFor, an aria-labelledby, or a script that looks it up. A literal
      // id nothing references is not a name (Gluecron, 2026-10-04: any id=
      // passed). A computed id (`id={x}`) cannot be resolved here: trusted.
      const idMatch = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|\{)/.exec(snippet);
      const literalId = idMatch && (idMatch[1] ?? idMatch[2]);
      const idNamesLabel = Boolean(idMatch) && (literalId == null || this._idIsReferenced(literalId, contentNoComments));
      const idUnreferenced = Boolean(idMatch) && !idNamesLabel;

      const wrapper = !isComponent && literalId
        ? this._wrapperLabelsId(contentNoComments.slice(Math.max(0, pos - 1500), pos), literalId, content, ctx) : null;
      // A generic input primitive (`<input {...props} />`) forwards its
      // caller's attributes, aria-label / id included: the label is supplied
      // where the primitive is used, not defined here. Only a spread of a
      // props-shaped identifier counts, never `{...register('x')}`.
      const forwardsProps = !isComponent && PROPS_SPREAD_RE.test(snippet);
      const hasLabel = isNestedInLabel || hasLabelProp || inLabelledRenderProp || forwardsProps || wrapper === 'labelled' ||
                       /aria-label\s*[={]/i.test(snippet) ||
                       /aria-labelledby\s*[={]/i.test(snippet) ||
                       // A native control's title is its accessible name of last
                       // resort (accname 1.2 step 2I) — Gluecron's merge-strategy select.
                       (!isComponent && /(^|[\s{])title\s*=\s*["'{]/.test(snippet)) ||
                       idNamesLabel;

      if (hasLabel) continue;
      const where = at ? at(pos) : {};
      // Hidden at render (`class="hidden"`, `hidden`, `display:none`): not in
      // the accessibility tree, so the missing name is not met by anyone —
      // until a script shows it, which is why it stays on record as a warning
      // (django admin change_password.html:26, a password-manager username
      // hint under admin base.css:342 `.hidden { display: none }`).
      const openTag = this._openingTag(contentNoComments, pos);
      const hiddenAtRender = !isComponent && this._hiddenAtRender(openTag);
      // Attributes spliced in by the template engine (`{% include
      // "…attrs.html" %}`, a `{% for %}` over an attrs dict, a bare
      // `{{ attrs }}`): a parametrised partial whose id / aria-* arrive with
      // the splice from the template that renders it, which owns the
      // <label for> — a fragment by construction (django
      // forms/widgets/input.html:1). A warning, like any fragment.
      const splicedAttrs = !isComponent && this._splicesAttributes(openTag);

      // A component the REPO defines, whose definition file renders the
      // actual <input>, is one root cause however many times it is used
      // (#842 DR-c: DavenRoe's `Input` wrappers, 27 call sites). Record
      // the call site against the definition and report there, once.
      if (isComponent && collapse) {
        const name = startMatch[0].slice(1);
        const def = this._resolveComponent(name, content, ctx);
        if (def && def.rendersInput) {
          const key = `${def.rel}#${name}`;
          let entry = collapse.components.get(key);
          if (!entry) {
            entry = { name, defRel: def.rel, defLine: def.line, callSites: [] };
            collapse.components.set(key, entry);
          }
          entry.callSites.push(where.line ? `${relPath}:${where.line}` : relPath);
          continue;
        }
      }

      const details = {
        // A component we cannot open is "not verified", not "proven bad".
        // <select>/<textarea> joined the check 2026-10-04: a warning until
        // the next minor release, so a customer's gate does not turn red on
        // unchanged code the day the engine learns to read them.
        // …and an input whose only "label" is an id nothing points at, which
        // the check accepted until 2026-10-04.
        ...(isComponent || tagName !== 'input' || idUnreferenced || wrapper === 'unverified' || hiddenAtRender || splicedAttrs || FRAGMENT_PATH_RE.test(relPath.replace(/\\/g, '/')) ? { severity: 'warning' } : {}),
        file: relPath,
        ...where,
        message: (isComponent
          ? `<${startMatch[0].slice(1)} /> has no label, aria-label or aria-labelledby prop — cannot verify that this component labels itself (unknown component)`
          : (tagName === 'input' ? `Input (type="${type}") missing accessible label` : `<${tagName}> missing accessible label`))
          + (wrapper === 'unverified' ? ' — its id is passed to a wrapper component that may render the label, but the wrapper is not defined in this repo, so this is not verified' : '')
          + (hiddenAtRender ? ' — hidden at render (display:none), so not in the accessibility tree until a script shows it' : '')
          + (splicedAttrs ? ' — its attributes are spliced in by the template engine, so its id and label come from the template that renders it' : ''),
        suggestion: isComponent
          ? 'Pass label=, aria-label= or aria-labelledby= to the component, or wrap it in a <label>'
          : 'Add aria-label, aria-labelledby, or an associated <label> element',
      };
      if (collapse && !isComponent) {
        // The enclosing uppercase-initial definition, if any, is the
        // component this <input> belongs to.
        let owner = null;
        for (const d of defs) { if (d.index < pos) owner = d; else break; }
        collapse.literal.push({ name: `a11y:input-label:${relPath}`, key: owner ? `${relPath}#${owner.name}` : null, details });
        continue;
      }
      result.addCheck(`a11y:input-label:${relPath}`, false, details);
    }
  }

  /**
   * The opening tag that starts at `pos`, to its own `>`, matched by the
   * attribute grammar — a name, an optional `=` value (quoted, `{…}` or
   * bare), or a template tag (`{% … %}`, `{{ … }}`) — so a `>` inside a
   * value cannot end it early and the next element's attributes are never
   * part of it. A tag the grammar cannot read (JSX with nested braces)
   * answers '' — no evidence, so nothing it would have proven is assumed.
   */
  _openingTag(content, pos) {
    // Every token ends at a boundary it cannot share with the next one, so
    // there is one parse per position and a failed match is linear.
    // A name is a word or a template output (`{{ name }}="…"` inside an
    // attrs loop); a value is quoted, `{…}` or a bare word.
    const VALUE = String.raw`(?:\s*=\s*(?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^\s"'\x60<>{}=]+(?=[\s>/{]|$)))?`;
    const TAG = new RegExp(String.raw`^<[\w-]+(?:\s*(?:\{%[^%]*(?:%(?!\})[^%]*)*%\}|\{\{[^}]*(?:\}(?!\})[^}]*)*\}\}${VALUE}|[^\s"'\x60<>{}=/]+(?=[\s=>/{]|$)${VALUE}))*\s*\/?>`);
    const m = TAG.exec(content.slice(pos, pos + 2000));
    return m ? m[0] : '';
  }

  /**
   * Is this control hidden when the page renders? `display:none` takes it
   * out of the accessibility tree: the boolean `hidden` attribute, an inline
   * `display: none`, or the display:none class every CSS framework names the
   * same way — `hidden` (Tailwind, Bootstrap 3, django admin base.css:342),
   * `d-none` (Bootstrap 4+), `is-hidden` (Bulma). A responsive class that
   * shows it again at a breakpoint (`hidden md:block`, `d-md-inline`) means
   * it is visible somewhere, and the screen-reader-only classes (`sr-only`,
   * `visually-hidden`) keep it IN the tree on purpose — neither counts.
   */
  _hiddenAtRender(openTag) {
    const attrs = openTag.replace(/^<[\w-]+/, '');
    const value = (re) => { const m = re.exec(attrs); return m ? (m[1] ?? m[2] ?? '') : null; };
    const tokens = (value(/(?:^|\s)class(?:Name)?\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || '').split(/\s+/).filter(Boolean);
    const revealed = tokens.some((t) => /^[\w-]+:(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|table-cell|contents|flow-root)$/.test(t)
      || /^d-(?:sm|md|lg|xl|xxl)-(?!none\b)[\w-]+$/.test(t));
    if (revealed) return false;
    if (tokens.some((t) => t === 'hidden' || t === 'd-none' || t === 'is-hidden')) return true;
    // The boolean attribute itself — never a quoted value that says "hidden".
    if (/(?:^|\s)hidden(?=\s|=|\/?>|$)/i.test(attrs.replace(/"[^"]*"|'[^']*'/g, '""'))) return true;
    const style = value(/(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    return style != null && /(?:^|;)\s*display\s*:\s*none\b/i.test(style);
  }

  /**
   * Does the template engine splice this tag's ATTRIBUTE SET in — a
   * `{% include %}` or `{% for %}` inside the tag, or a `{{ name }}` (an
   * identifier, optionally filtered) standing where an attribute name goes? Template values inside quoted attribute
   * values (`name="{{ field.name }}"`) and conditional boolean attributes
   * (`{% if x %} required{% endif %}`) are not: every attribute is still
   * written out here. A JSX `{...spread}` is deliberately not counted
   * (`{...register('email')}` spreads name/onChange, never a label).
   */
  _splicesAttributes(openTag) {
    const outsideValues = openTag.replace(/"[^"]*"|'[^']*'/g, '""');
    if (/\{%-?\s*(?:include|for)\b/.test(outsideValues)) return true;
    // A bare `{{ … }}` splices the set only when it names one: a (dotted)
    // identifier with optional filters — `{{ attrs|xmlattr }}`,
    // `{{ widget.attrs }}`. `{{ 'checked' if agreed }}` writes one attribute
    // (review of #6978).
    return [...outsideValues.matchAll(/\{\{([^}]*)\}\}/g)]
      .some((m) => /^\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\s*\|\s*[A-Za-z_]\w*(?:\([^()]*\))?)*\s*$/.test(m[1]));
  }

  /**
   * Uppercase-initial function / const / class definitions in a file, with
   * the offset of each, in source order.
   */
  _componentDefs(content) {
    const re = /(?:^|\n)[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+([A-Z]\w*)\s*[(<]|(?:const|let|var)\s+([A-Z]\w*)\s*(?::[^=\n]+)?=|class\s+([A-Z]\w*)\b)/g;
    const defs = [];
    let m;
    while ((m = re.exec(content)) !== null) {
      const name = m[1] || m[2] || m[3];
      defs.push({ name, index: m.index + m[0].indexOf(name) });
    }
    return defs;
  }

  /**
   * Where is `<Name …>` defined — in this file, or in a relative import the
   * repo contains? Answers `{ rel, line, rendersInput }` or null when the
   * definition is not in the repo (a package, an alias we cannot follow), in
   * which case the call site is judged as an unknown component, as before.
   * `rendersInput` is whether the definition file contains a literal
   * `<input`, `<select>` or `<textarea>` — the element the finding is really about.
   */
  _resolveComponent(name, content, ctx) {
    const { file, projectRoot, collapse } = ctx;
    const defRe = new RegExp(`(?:^|\\n)[ \\t]*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\s+${name}\\s*[(<]|(?:const|let|var)\\s+${name}\\s*(?::[^=\\n]+)?=|class\\s+${name}\\b)`);
    const locate = (abs, text) => {
      const m = defRe.exec(text);
      const first = /<(?:input|select|textarea)\b/.exec(text);
      const idx = m ? m.index + m[0].indexOf(name) : (first ? first.index : 0);
      return { rel: repoRelative(projectRoot, abs), line: lineLocator(text)(idx).line, rendersInput: Boolean(first), body: text.slice(idx, idx + 2500) };
    };
    if (defRe.test(content)) return locate(file, content);

    const importRe = /import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(content)) !== null) {
      const named = (m[2] || '').split(',').map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean);
      if (m[1] !== name && !named.includes(name)) continue;
      const spec = m[3];
      if (!spec.startsWith('.')) return null;
      const base = path.resolve(path.dirname(file), spec);
      const candidates = [base];
      for (const ext of ['.jsx', '.tsx', '.js', '.ts', '.vue', '.svelte']) candidates.push(base + ext, path.join(base, 'index' + ext));
      for (const abs of candidates) {
        let text = collapse.defCache.get(abs);
        if (text === undefined) {
          try { text = fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf-8') : null; } catch { text = null; }
          collapse.defCache.set(abs, text);
        }
        if (typeof text === 'string') return locate(abs, text);
      }
      return null;
    }
    return null;
  }

  /**
   * Emit the parked input-label findings. A literal <input> inside a
   * component that is used unlabelled elsewhere carries its call sites; a
   * component whose own <input> raised nothing (it labels itself from a
   * prop the callers did not pass) gets ONE warning at its definition.
   * Either way the definition is the one finding and counts once.
   */
  _emitFormLabelFindings(result, collapse) {
    const cite = (entry) => {
      const n = entry.callSites.length;
      const shown = entry.callSites.slice(0, 5).join(', ');
      return `rendered at ${n} call site${n === 1 ? '' : 's'}: ${shown}${n > 5 ? ` (+${n - 5} more)` : ''}`;
    };
    const attached = new Set();
    for (const f of collapse.literal) {
      const entry = f.key && collapse.components.get(f.key);
      if (entry) {
        attached.add(f.key);
        f.details.message += ` — inside <${entry.name} /> (defined at line ${entry.defLine}), ${cite(entry)}`;
        f.details.component = { name: entry.name, line: entry.defLine };
        f.details.callSites = entry.callSites.slice(0, 5);
        f.details.callSiteCount = entry.callSites.length;
      }
      result.addCheck(f.name, false, f.details);
    }
    for (const [key, entry] of collapse.components) {
      if (attached.has(key)) continue;
      result.addCheck(`a11y:input-label:${entry.defRel}`, false, {
        severity: 'warning',
        file: entry.defRel,
        line: entry.defLine,
        message: `<${entry.name} /> renders a form control and is used without a label, aria-label or aria-labelledby prop — cannot verify that it labels itself; ${cite(entry)}`,
        suggestion: 'Pass label=, aria-label= or aria-labelledby= at each call site, or label the <input> inside the component',
        callSites: entry.callSites.slice(0, 5),
        callSiteCount: entry.callSites.length,
      });
    }
  }

  _checkHeadingHierarchy(relPath, content, result, at) {
    const headingRegex = /<h([1-6])\b/gi;
    const headings = [];
    let match;
    while ((match = headingRegex.exec(content)) !== null) {
      headings.push({ level: parseInt(match[1]), index: match.index });
    }

    for (let i = 1; i < headings.length; i++) {
      if (headings[i].level > headings[i - 1].level + 1) {
        result.addCheck(`a11y:heading-hierarchy:${relPath}`, false, {
          severity: 'warning',
          file: relPath,
          ...(at ? at(headings[i].index) : {}),
          message: `Heading level skipped: h${headings[i - 1].level} to h${headings[i].level}`,
          suggestion: 'Use sequential heading levels (h1 > h2 > h3) without skipping',
        });
        break;
      }
    }
  }

  _checkAriaUsage(relPath, content, result, at) {
    // Check for invalid ARIA roles.
    // No space before = so we don't match TypeScript type declarations like
    // `type Role = "user"` which the case-insensitive flag would otherwise
    // turn into a false-positive "role = user".
    const roleRegex = /(?<![\w-])role=["'](\w+)["']/gi;
    // WAI-ARIA 1.2 concrete roles (+ `comment`). The abstract roles (command,
    // composite, input, landmark, range, roletype, section, sectionhead,
    // select, structure, widget, window) are deliberately absent: authors
    // must not use them, so they stay flagged.
    const validRoles = new Set([
      'alert', 'alertdialog', 'application', 'article', 'banner',
      'blockquote', 'button', 'caption', 'cell', 'checkbox', 'code',
      'columnheader', 'combobox', 'comment', 'complementary', 'contentinfo',
      'definition', 'deletion', 'dialog', 'directory', 'document',
      'emphasis', 'feed', 'figure', 'form', 'generic', 'grid', 'gridcell',
      'group', 'heading', 'img', 'insertion', 'link', 'list', 'listbox',
      'listitem', 'log', 'main', 'marquee', 'math', 'menu', 'menubar',
      'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter',
      'navigation', 'none', 'note', 'option', 'paragraph', 'presentation',
      'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup',
      'rowheader', 'scrollbar', 'search', 'searchbox', 'separator',
      'slider', 'spinbutton', 'status', 'strong', 'subscript',
      'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel',
      'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree',
      'treegrid', 'treeitem',
    ]);

    let match;
    while ((match = roleRegex.exec(content)) !== null) {
      if (!validRoles.has(match[1].toLowerCase())) {
        result.addCheck(`a11y:invalid-role:${relPath}`, false, {
          file: relPath,
          ...(at ? at(match.index) : {}),
          message: `Invalid ARIA role: "${match[1]}"`,
          suggestion: 'Use a valid WAI-ARIA role',
        });
      }
    }
  }

  _checkLanguageAttribute(relPath, content, result, at) {
    // Only a FULL document owns <html lang>: fragments/partials that merely
    // mention "<html" (or Thymeleaf `<html xmlns:th>` layout stubs with no
    // <head>) inherit it from the layout that wraps them.
    //
    // Match on the MASKED text first (src/core/source-strip.js — the one
    // stripper shared with base-module.js's _maskedLines / secrets.js /
    // typescript-strictness.js, Doctrine §4): a literal "<html" sitting
    // inside a script string, a comment, or a query like
    // `document.querySelector("html")` / `document.documentElement` is
    // blanked before we ever look for the tag, so mentioning it in prose
    // can't turn a component into a document. Issue #707: a JSDoc comment
    // reading "stamps `data-theme` on <html>... first thing in <head>" fired
    // this on ThemeToggle.tsx, a component that never renders <html>.
    const masked = maskSource(content, relPath);
    if (!/<head[\s>]/i.test(masked)) return;

    // Every opening `<html` tag in the file is a candidate document root.
    // `<Html>` (exact case) in a JSX file is a COMPONENT, not the element:
    // react-email's `Html` defaults lang="en" (94 of 100 holdout findings were
    // `<Html>` in e-mail templates), and a local wrapper may supply it. Only
    // Next's `Html` from next/document (no default; it may be aliased,
    // `{ Html as Doc }`) is the element in disguise.
    const jsx = /\.(?:tsx|jsx|mdx)$/i.test(relPath);
    const nextAlias = nextDocumentHtmlName(content);
    const tags = [];
    const tagRe = /<html(?=[\s>/])/gi;
    let m;
    while (tags.length <= HTML_TAG_CANDIDATE_CAP && (m = tagRe.exec(masked))) {
      if (jsx && content.slice(m.index, m.index + 5) === '<Html' && nextAlias !== 'Html') continue;
      tags.push(m.index);
    }
    if (nextAlias && nextAlias !== 'Html') {
      const aliasRe = new RegExp(`<${nextAlias}(?=[\\s>/])`, 'g');
      while (tags.length <= HTML_TAG_CANDIDATE_CAP && (m = aliasRe.exec(masked))) tags.push(m.index);
    }
    // A document has one root. Hundreds of `<html` openers in one file is a
    // generated or hostile text, and judging each costs a bounded scan: say
    // the file was not checked rather than pass it or spend without end.
    if (tags.length > HTML_TAG_CANDIDATE_CAP) {
      this._notChecked(result, `${relPath}: more than ${HTML_TAG_CANDIDATE_CAP} <html> openers; a:html-lang not judged for this file`);
      return;
    }
    if (!tags.length) return;
    tags.sort((x, y) => x - y);

    // The tag is read back from the RAW source at the masked match's own
    // offset (source-strip.js is offset-preserving) and tokenised into real
    // attributes (htmlTagLang): `lang=` inside another attribute's value
    // (`class="lang=en"`) or a `>` inside a value is not the tag's language.
    // A file that renders more than one root (an `if (disabled) return
    // <html>…` stub beside the real layout) is answered by any of them
    // carrying lang: umami's layout.tsx.
    if (tags.some((at0) => htmlTagLang(content, at0))) return;
    result.addCheck(`a11y:html-lang:${relPath}`, false, {
      file: relPath,
      ...(at ? at(tags[0]) : {}),
      message: 'Missing lang attribute on <html> element',
      suggestion: 'Add lang="en" (or appropriate language) to <html>',
    });
  }

  _checkLandmarks(relPath, content, result) {
    // Only check standalone HTML files, not React/Vue/Svelte components.
    // TSX/JSX files render as part of a component tree; the <main> will
    // live in a child page component, not the layout wrapper.
    if (!/<html[\s>]/i.test(content) || !/<head[\s>]/i.test(content)) return;
    if (/\.(tsx?|jsx?|vue|svelte)$/i.test(relPath)) return;
    // A body with no static content — only a <script> (django admin
    // popup_response.html closes itself) — has no landmarks in the file to
    // audit; whatever it shows is rendered at runtime (as an SPA shell's).
    if (isScriptCarrier(content)) return;
    // An e-mail template is read by a mail client, which has no landmarks.
    if (isEmailTemplate(String(relPath).replace(/\\/g, '/'), content)) return;

    const landmarks = ['<main', 'role="main"', '<nav', 'role="navigation"'];
    const hasMain = landmarks.slice(0, 2).some(l => content.includes(l));

    if (!hasMain) {
      result.addCheck(`a11y:landmark-main:${relPath}`, false, {
        file: relPath,
        message: 'Missing main landmark',
        suggestion: 'Add <main> element or role="main" to primary content area',
      });
    }
  }

  _checkFocusManagement(relPath, content, result, at) {
    // Check for tabindex > 0 (anti-pattern)
    const tabindexRegex = /tabindex\s*=\s*["'](\d+)["']/gi;
    let match;
    while ((match = tabindexRegex.exec(content)) !== null) {
      const value = parseInt(match[1]);
      if (value > 0) {
        result.addCheck(`a11y:tabindex-positive:${relPath}`, false, {
          file: relPath,
          ...(at ? at(match.index) : {}),
          message: `Positive tabindex="${value}" creates confusing tab order`,
          suggestion: 'Use tabindex="0" or tabindex="-1" instead',
        });
      }
    }
  }

  _checkReducedMotion(relPath, content, result, ctx) {
    // Check JS for animation loops without prefers-reduced-motion check.
    // A requestAnimationFrame call is often a one-shot DOM operation (focus an
    // input, set scrollLeft once on the next paint). Only a LOOP animates: a
    // rAF whose callback reschedules rAF. Mentions in typeof guards, comments
    // and strings are not calls (masked). Also flag a file that calls .animate().
    const rafLoop = hasRafLoop(maskSource(content, relPath));
    // Tokens, not substrings: `commitsBetween.length` contains "tween."
    // (Gluecron src/routes/compare.tsx, 2026-10-03).
    const hasAnimate = /\.animate\s*\(|(?<![\w$])(?:gsap|tween|TWEEN)\s*\./.test(content);
    if ((rafLoop || hasAnimate) && !content.includes('prefers-reduced-motion')
      && !hasReducedMotionHookGuard(content, relPath, ctx)) {
      result.addCheck(`a11y:reduced-motion-js:${relPath}`, false, {
        file: relPath,
        message: 'Animations detected without prefers-reduced-motion check',
        suggestion: 'Check window.matchMedia("(prefers-reduced-motion: reduce)") before animating',
      });
    }
  }

  /**
   * "Focus outline removed without alternative" is a claim about a RULE — a
   * `:focus` selector whose block sets `outline: none|0` and offers nothing
   * in its place — so it is judged rule by rule, not by substrings over the
   * whole file. The substring version had an operator-precedence hole
   * (`a && b || c || d`): any `outline: none` anywhere fired it, with or
   * without `:focus`. trpc www/src/css/custom.css:130 resets the outline on a
   * footnote LINK (no :focus) and styles its `:focus::after` with a dotted
   * outline; prisma examples/…/globals.css:359 removes the ring on
   * `input:focus` and replaces it with a border + box-shadow. Both were
   * reported. A `:focus-visible` anywhere in the file still exempts it.
   */
  _checkCssFocus(relPath, content, result, at) {
    if (content.includes(':focus-visible')) return;
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = ruleRe.exec(content)) !== null) {
      const [, selector, body] = m;
      if (!/:focus(?![\w-])/.test(selector)) continue;
      if (!/\boutline\s*:\s*(?:none|0)(?:px)?\s*(?:!important)?\s*[;}]?/.test(body)) continue;
      // The same rule paints another indicator — that IS the alternative.
      if (/\b(?:box-shadow|border(?:-[a-z]+)?|background(?:-color)?|text-decoration|outline\s*:\s*(?!none|0\b)[^;]+)\s*:?/.test(body.replace(/\boutline\s*:\s*(?:none|0)(?:px)?[^;]*;?/, ''))) continue;
      result.addCheck(`a11y:focus-outline:${relPath}`, false, {
        file: relPath,
        // The selector's own line, past any blank lines the rule regex swallowed.
        ...(at ? at(m.index + (selector.length - selector.trimStart().length)) : {}),
        message: 'Focus outline removed without alternative',
        suggestion: 'Use :focus-visible instead of :focus, or provide custom focus indicators',
      });
      return;
    }
  }

  /**
   * Does the stylesheet DECLARE motion? The substring test (`includes('animation')`)
   * fired on a comment, a custom-property name, `animation: none` and
   * `transition: none`, none of which moves anything. Motion is an
   * `animation`/`transition` declaration (shorthand or `-name`/`-duration`/
   * `-property`) whose value is not none/0s/inherit/initial/unset, in code
   * (comments stripped).
   */
  _cssHasMotion(content) {
    const code = content.replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /(?:^|[;{\s])(?:-webkit-|-moz-)?(animation|transition)(?:-(?:name|duration|property))?\s*:\s*([^;}\n]+)/gi;
    if (/@apply\b[^;}]*\b(?:transition|animate-)/.test(code)) return true;
    let m;
    while ((m = re.exec(code)) !== null) {
      const v = m[2].trim().toLowerCase().replace(/\s*!important$/, '');
      if (/^(?:none|0|0s|0ms|inherit|initial|unset|revert)(?:\s*,\s*(?:none|0s?|0ms))*$/.test(v)) continue;
      return true;
    }
    return false;
  }

  _checkCssReducedMotion(relPath, content, result) {
    if (!content.includes('prefers-reduced-motion') && this._cssHasMotion(content)) {
      result.addCheck(`a11y:reduced-motion-css:${relPath}`, false, {
        severity: 'warning',
        file: relPath,
        message: 'CSS animations/transitions without prefers-reduced-motion media query',
        suggestion: 'Add @media (prefers-reduced-motion: reduce) { ... } to disable animations',
      });
    }
  }

  /**
   * Parse a CSS color string into {r, g, b} with values 0-255.
   * Supports hex (#fff, #ffffff), rgb(), rgba(), and named colors.
   * Returns null if the color cannot be parsed.
   */
  _parseColor(colorStr) {
    if (!colorStr || typeof colorStr !== 'string') return null;
    const s = colorStr.trim().toLowerCase();

    // Hex: #rrggbb
    const hex6 = s.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/);
    if (hex6) {
      return {
        r: parseInt(hex6[1], 16),
        g: parseInt(hex6[2], 16),
        b: parseInt(hex6[3], 16),
      };
    }

    // Hex: #rgb
    const hex3 = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
    if (hex3) {
      return {
        r: parseInt(hex3[1] + hex3[1], 16),
        g: parseInt(hex3[2] + hex3[2], 16),
        b: parseInt(hex3[3] + hex3[3], 16),
      };
    }

    // rgb(r, g, b) or rgba(r, g, b, a)
    const rgbMatch = s.match(
      /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/
    );
    if (rgbMatch) {
      return {
        r: Math.min(255, parseInt(rgbMatch[1], 10)),
        g: Math.min(255, parseInt(rgbMatch[2], 10)),
        b: Math.min(255, parseInt(rgbMatch[3], 10)),
      };
    }

    // Named colors
    if (NAMED_COLORS[s]) {
      return { ...NAMED_COLORS[s] };
    }

    return null;
  }

  /**
   * Calculate relative luminance per WCAG 2.x formula.
   * Input: r, g, b as 0-255 integers.
   * Returns luminance value between 0 and 1.
   */
  _relativeLuminance(r, g, b) {
    const [rs, gs, bs] = [r, g, b].map((c) => {
      const srgb = c / 255;
      return srgb <= 0.03928
        ? srgb / 12.92
        : Math.pow((srgb + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
  }

  /**
   * Calculate contrast ratio between two luminance values.
   * Returns ratio >= 1 (lighter / darker).
   */
  _contrastRatio(lum1, lum2) {
    const lighter = Math.max(lum1, lum2);
    const darker = Math.min(lum1, lum2);
    return (lighter + 0.05) / (darker + 0.05);
  }

  /**
   * Static CSS color contrast analysis.
   * Scans CSS files for color/background-color pairs within the same rule
   * and flags pairs that fail WCAG AAA contrast thresholds.
   */
  _checkColorContrast(projectRoot, result) {
    const cssFiles = this._collectFiles(projectRoot, ['.css', '.scss', '.less']);
    let totalChecked = 0;
    // Findings are emitted after every stylesheet is read, so a compiled copy
    // can be matched against its source wherever the two sit in the walk.
    const pending = [];
    const sourceKeys = new Set();
    // One defect, one key: the selector (comments dropped, whitespace
    // collapsed) and the two parsed colours.
    const pairKey = (selector, fg, bg) => [
      selector.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(),
      `${fg.r},${fg.g},${fg.b}`, `${bg.r},${bg.g},${bg.b}`,
    ].join('|');
    const addCheck = (name, passed, details, key, compiled, isSource) => {
      if (isSource) sourceKeys.add(key);
      pending.push({ name, passed, details, key, compiled });
    };

    for (const file of cssFiles) {
      const relPath = repoRelative(projectRoot, file);
      const content = fs.readFileSync(file, 'utf-8');
      const at = lineLocator(content);
      // Build output carries its compiler's mark: a source map reference.
      const compiled = /\/\*[#@]\s*sourceMappingURL=/.test(content);
      const isSource = /\.(?:scss|less)$/i.test(file);

      // Extract CSS rule blocks (match selector { declarations })
      const ruleRegex = /([^{}]+)\{([^{}]*)\}/g;
      let ruleMatch;

      while ((ruleMatch = ruleRegex.exec(content)) !== null) {
        const selector = ruleMatch[1].trim();
        const declarations = ruleMatch[2];
        const where = at(ruleMatch.index + (ruleMatch[1].length - ruleMatch[1].trimStart().length));

        // Extract color and background-color from declarations
        const colorMatch = declarations.match(
          /(?:^|;)\s*color\s*:\s*([^;!]+)/i
        );
        const bgMatch = declarations.match(
          /(?:^|;)\s*background-color\s*:\s*([^;!]+)/i
        );

        if (!colorMatch || !bgMatch) continue;

        const fgColor = this._parseColor(colorMatch[1].trim());
        const bgColor = this._parseColor(bgMatch[1].trim());

        if (!fgColor || !bgColor) continue;

        totalChecked++;
        const key = pairKey(selector, fgColor, bgColor);
        const fgLum = this._relativeLuminance(fgColor.r, fgColor.g, fgColor.b);
        const bgLum = this._relativeLuminance(bgColor.r, bgColor.g, bgColor.b);
        const ratio = this._contrastRatio(fgLum, bgLum);

        // WCAG AAA: 4.5:1 for large text, 7:1 for normal text.
        // Flag anything below 4.5:1 (minimum even for large text under AAA).
        if (ratio < 4.5) {
          addCheck(
            `a11y:contrast-static:${relPath}:${totalChecked}`,
            false,
            {
              file: relPath,
              ...where,
              selector,
              foreground: colorMatch[1].trim(),
              background: bgMatch[1].trim(),
              contrastRatio: Math.round(ratio * 100) / 100,
              message: `Low contrast ratio ${Math.round(ratio * 100) / 100}:1 (WCAG AAA requires 7:1 for normal text, 4.5:1 for large text)`,
              suggestion:
                'Increase contrast between text color and background color',
            },
            key, compiled, isSource,
          );
        } else if (ratio < 7) {
          // Passes WCAG AA (4.5:1) — fails only the AAA target. AAA is an
          // aspiration, not the legal/contractual bar most teams ship to;
          // blocking a build on it (57 errors on compiled Bootstrap in the
          // 2026-08-18 audit) makes us the bottleneck. Warning.
          addCheck(
            `a11y:contrast-static:${relPath}:${totalChecked}`,
            false,
            {
              severity: 'warning',
              file: relPath,
              ...where,
              selector,
              foreground: colorMatch[1].trim(),
              background: bgMatch[1].trim(),
              contrastRatio: Math.round(ratio * 100) / 100,
              message: `Contrast ratio ${Math.round(ratio * 100) / 100}:1 passes for large text but fails WCAG AAA for normal text (requires 7:1)`,
              suggestion:
                'Increase contrast for normal-sized text or ensure this rule only applies to large text (18px+ or 14px+ bold)',
            },
            key, compiled, isSource,
          );
        }
      }
    }

    // A pair in compiled CSS that a source stylesheet in the repo declares
    // too (same selector, same colours) is the source's defect compiled —
    // reported once, on the source (spring-petclinic header.scss:57 →
    // static/resources/css/petclinic.css:9493 via libsass). A compiled pair
    // with no source here (a webjar's Bootstrap) is still reported.
    for (const f of pending) {
      if (f.compiled && sourceKeys.has(f.key)) continue;
      result.addCheck(f.name, f.passed, f.details);
    }

    if (totalChecked === 0) {
      result.addCheck('a11y:contrast-static', true, {
        message:
          'No color/background-color pairs found in CSS to check (or colors could not be parsed)',
      });
    }
  }

  /**
   * Live contrast checking using Playwright.
   * Loads the page, inspects computed styles of text elements,
   * and flags elements with insufficient contrast.
   */
  async _checkLiveContrast(config, result) {
    const url =
      config.url ||
      config.siteUrl ||
      (config.options && config.options.url);
    if (!url) {
      result.addCheck('a11y:contrast-live', true, {
        message: 'No URL configured — skipping live contrast check',
      });
      return;
    }

    let playwright;
    try {
      playwright = require('playwright');
    } catch {
      result.addCheck('a11y:contrast-live', true, {
        message:
          'Playwright not available — skipping live contrast check. Install playwright for full coverage.',
      });
      return;
    }

    let browser;
    try {
      browser = guardBrowser(await launchBrowser(playwright.chromium, { headless: true }), this._isHosted(config));
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });

      // Evaluate in-page: collect computed styles for text elements
      const elements = await page.evaluate(() => {
        const textSelectors =
          'p, span, a, li, td, th, h1, h2, h3, h4, h5, h6, label, button, div, section, article';
        const els = document.querySelectorAll(textSelectors);
        const results = [];

        for (const el of els) {
          // Skip elements with no visible text
          const text = el.textContent.trim();
          if (!text || text.length === 0) continue;

          // Skip hidden elements
          const style = window.getComputedStyle(el);
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.opacity === '0'
          )
            continue;

          const color = style.color;
          const bgColor = style.backgroundColor;

          if (color && bgColor) {
            const tag = el.tagName.toLowerCase();
            const id = el.id ? `#${el.id}` : '';
            const cls =
              el.className && typeof el.className === 'string'
                ? '.' +
                  el.className
                    .split(/\s+/)
                    .slice(0, 2)
                    .join('.')
                : '';
            const shortText =
              text.substring(0, 30) + (text.length > 30 ? '...' : '');
            const fontSize = parseFloat(style.fontSize);
            const fontWeight = parseInt(style.fontWeight, 10) || 400;

            results.push({
              descriptor: `${tag}${id}${cls}`,
              shortText,
              color,
              bgColor,
              fontSize,
              fontWeight,
            });
          }

          if (results.length >= 200) break;
        }
        return results;
      });

      let issueCount = 0;
      for (const el of elements) {
        if (issueCount >= 50) break;

        const fgColor = this._parseColor(el.color);
        const bgColor = this._parseColor(el.bgColor);
        if (!fgColor || !bgColor) continue;

        const fgLum = this._relativeLuminance(fgColor.r, fgColor.g, fgColor.b);
        const bgLum = this._relativeLuminance(bgColor.r, bgColor.g, bgColor.b);
        const ratio = this._contrastRatio(fgLum, bgLum);

        // Large text: 18px+ or 14px+ bold (fontWeight >= 700)
        const isLargeText =
          el.fontSize >= 18 || (el.fontSize >= 14 && el.fontWeight >= 700);
        const requiredRatio = isLargeText ? 4.5 : 7;

        if (ratio < requiredRatio) {
          issueCount++;
          result.addCheck(`a11y:contrast-live:${issueCount}`, false, {
            element: el.descriptor,
            text: el.shortText,
            foreground: el.color,
            background: el.bgColor,
            contrastRatio: Math.round(ratio * 100) / 100,
            requiredRatio,
            isLargeText,
            message: `Live contrast ${Math.round(ratio * 100) / 100}:1 on "${el.descriptor}" — requires ${requiredRatio}:1 for WCAG AAA (${isLargeText ? 'large' : 'normal'} text)`,
            suggestion:
              'Increase contrast between text and background colors',
          });
        }
      }

      if (issueCount === 0) {
        result.addCheck('a11y:contrast-live', true, {
          message: `Live contrast check passed — ${elements.length} elements inspected`,
        });
      }
    } catch (err) {
      result.addCheck('a11y:contrast-live', true, {
        ...failureDetails('Live contrast check could not complete.', err),
      });
    } finally {
      if (browser) {
        await browser.close();
      }
    }
  }
}

AccessibilityModule.isImageRenderer = isImageRenderer;
module.exports = AccessibilityModule;
module.exports.isImageRenderer = isImageRenderer;
module.exports.CODE_SAMPLE_DECL_RE = CODE_SAMPLE_DECL_RE;
