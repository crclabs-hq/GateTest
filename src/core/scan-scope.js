/**
 * Is a file part of the SHIPPED APPLICATION, or is it an illustration?
 *
 * Every module was answering this for itself, and mostly answering it about
 * GateTest's own repo. Measured 2026-09-01 on third-party code:
 *
 *   axios @81df7a5   — 54 blocking findings, 30 of them (56%) inside
 *                      `examples/` and `sandbox/`: a11y, visual and
 *                      hardcoded-url all reporting on demo HTML.
 *   express @023767f — all 12 authBypass findings inside `examples/`, i.e.
 *                      100% of that module's output on that repo.
 *
 * axios and chalk are among the most-depended-on packages in the ecosystem.
 * A gate that blocks them has not found 54 defects; it has found one, and
 * reported it 54 times. A developer evaluating us draws the obvious
 * conclusion and leaves.
 *
 * The lesson already existed in two places and had not been generalised:
 *   - src/modules/security.js excludes examples/samples/demos for its posture
 *     checks, and its comment names expressjs/express explicitly.
 *   - src/modules/accessibility.js has an exclusion list — but it is
 *     `website/app/admin/`, `website/app/dashboard/`, `website/public/`.
 *     Those are OUR paths. On a customer's repo it excludes nothing, which is
 *     how a rule can look well-behaved on the repo it was written in and be
 *     unusable everywhere else.
 *
 * WHAT THIS IS NOT FOR. This is a scope question, never a severity question.
 * Do not use it to quiet a rule that fires too often on real application
 * code — that is a precision bug in the rule, fixed with a control pair.
 * In particular, Craig ruled 2026-09-01 that accessibility findings BLOCK:
 * "keep the a11y blocking, thats quality." Nothing here changes that. An
 * `<img>` with no alt in a customer's app still fails the gate; the same tag
 * in a library's `examples/` folder is documentation.
 *
 * And it is deliberately NOT applied to secrets, dependency or dangerous-
 * pattern scanning. A credential committed under `examples/` is a real
 * credential, and an `eval()` in a demo still executes.
 */

// Segment-anchored, always. The loose `path.includes('test')` style checks
// elsewhere in this codebase also match `src/latest/`, and repeating that
// would silence real application code in `src/exampleService/`.
const ILLUSTRATION_DIR_RE =
  /(^|\/)(examples?|samples?|demos?|fixtures?|__fixtures__|__mocks__|sandbox|playground|scratch)\//i;

/**
 * True when `relPath` sits inside a directory whose contents illustrate the
 * software rather than constitute it.
 *
 * @param {string} relPath - path relative to the project root; either slash
 *                           style is accepted.
 */
function isIllustrationPath(relPath) {
  if (!relPath) return false;
  return ILLUSTRATION_DIR_RE.test(String(relPath).replace(/\\/g, '/'));
}

// Test and benchmark HARNESS directories. Separate from illustrations because
// the two answer different questions: an illustration is not the application,
// a harness is not a PAGE A USER VISITS. The presentation modules (a11y,
// visual, seo) care about the second distinction, and so does hardcoded-url:
// a `localhost` URL in a benchmark is the harness addressing the server it
// measures. authBypass handles test paths its own way, and secrets/security
// must keep scanning both — a credential in `benchmarks/` is still a
// credential.
// The compound names matter as much as the bare ones. honojs/hono keeps its
// harnesses in `runtime-tests/` and `perf-measures/`, neither of which is
// `tests/` or `perf/`, so both were audited as application code: 3 and 2
// blocking findings respectively, plus 12 more under `benchmarks/`. A
// segment that IS a harness word, ENDS in one (`runtime-tests`,
// `integration-tests`), or is a `perf-`/`bench-` compound (`perf-measures`,
// `bench-target`) is a harness.
const HARNESS_DIR_RE =
  // `testdata` (Go), `test-resources` / `test-fixtures` (Maven, Gradle):
  // ktor's `test-resources/testdir/test.html` was scored as a public page
  // and produced 14 of its 21 blocking findings (2026-09-05).
  /(^|\/)(?:tests?|spec|specs|__tests__|e2e|cypress|playwright|perf|bench|benchmarks?|testdata|test[-_]?resources|test[-_]?fixtures|[a-z0-9]+[-_](?:tests?|specs?|benchmarks?)|(?:perf|bench)[-_][a-z0-9_-]+)\//i;

/**
 * True when `relPath` is a document nobody navigates to as a user: a demo, a
 * fixture, or a test/benchmark harness page.
 *
 * Measured 2026-09-01 on lodash @a666ba5 — 33 of its 47 blocking findings
 * (70%) were in `test/` and `perf/`. The offenders were `test/index.html`
 * (titled "lodash Test Suite", loading qunit.css) and `perf/index.html`
 * ("lodash Performance Suite") being audited for landmark regions, viewport
 * tags and meta descriptions. A QUnit runner having no `<main>` landmark is
 * not an accessibility defect; it is not a page.
 *
 * Again: SCOPE, NOT SEVERITY. Craig ruled 2026-09-01 that a11y findings
 * block — "keep the a11y blocking, thats quality" — and they still do, on
 * every page a user can actually reach.
 */
function isNonUserFacingPage(relPath) {
  if (!relPath) return false;
  const norm = String(relPath).replace(/\\/g, '/');
  return isIllustrationPath(norm) || HARNESS_DIR_RE.test(norm);
}

// E-mail templates. A message is rendered into the recipient's mail client,
// which owns the language of what it shows: there is no browser and no screen
// reader reading `<html lang>` off it. A directory NAME is not evidence (a real
// page lives at `app/(marketing)/email/page.tsx`, `site/email/index.html`,
// `mailer/index.html`), so a file is an e-mail only when it sits under an
// e-mail-style directory AND its own content says so (Doctrine 5: segments).
const EMAIL_TEMPLATE_DIR_RE = /(^|\/)(?:e-?mails?|mails?|mailers?|(?:e-?)?mail[-_]?templates?)\//i;
// Imports are read by a linear scan, never `[^}]*` over the file: an
// unterminated `import {` repeated 100k times restarted a scan to end of file
// at each one (78.8 s on 980 KB, measured). Bounds: at most IMPORT_CAP
// `import` words examined (a template's imports sit at the top), a specifier
// list of at most IMPORT_SPEC_CAP characters that must close with `}` and be
// followed by `from` and a quoted package of at most 200 characters.
const IMPORT_CAP = 200;
const IMPORT_SPEC_CAP = 2048;

/**
 * `import [Default,] { specifiers } from 'pkg'` statements in `text`, as
 * `{ spec, from }`. `import type {…}`, `import * as`, `require` and anything
 * unterminated within the caps are not imports here.
 *
 * @param {string} text
 * @returns {{spec: string, from: string}[]}
 */
function readImports(text) {
  const out = [];
  let at = 0;
  for (let n = 0; n < IMPORT_CAP; n++) {
    at = text.indexOf('import', at);
    if (at === -1) break;
    let j = at + 6;
    at = j;
    if (/[\w$.]/.test(text[at - 7] || '')) continue;
    const head = text.slice(j, j + 300);
    const m = /^\s*(?:[\w$]{1,100}\s{0,20},\s{0,20})?\{/.exec(head);
    if (!m) continue;
    j += m[0].length;
    const close = text.slice(j, j + IMPORT_SPEC_CAP + 1).indexOf('}');
    if (close === -1 || close > IMPORT_SPEC_CAP) continue;
    const tail = /^\s{0,20}from\s{0,20}(['"])([^'"\n]{1,200})\1/.exec(text.slice(j + close + 1, j + close + 260));
    if (tail) out.push({ spec: text.slice(j, j + close), from: tail[2] });
  }
  return out;
}

/** Local name `Html` is imported under from `pkgTest`-matching packages, or ''. */
function importedHtmlName(text, pkgTest) {
  for (const imp of readImports(text)) {
    if (!pkgTest(imp.from)) continue;
    const spec = /(?:^|,)\s{0,20}Html(?:\s{1,20}as\s{1,20}([\w$]{1,100}))?\s{0,20}(?=,|$)/.exec(imp.spec);
    if (spec) return spec[1] || 'Html';
  }
  return '';
}

const MAIL_LIBRARY_RE = /^(?:@react-email\/(?:components|html)|react-email|jsx-email|@jsx-email\/all)$/;
function rendersMailHtml(text) {
  const name = importedHtmlName(text, (pkg) => MAIL_LIBRARY_RE.test(pkg));
  return !!name && new RegExp(`<${name.replace(/\$/g, '\\$')}(?=[\\s>/])`).test(text);
}
// Outlook conditional comments, `mso-*` CSS and the VML namespace appear only
// in HTML written for mail clients.
const EMAIL_CLIENT_RE = /<!--\[if[^\]]{0,200}\bmso\b|\bmso-table-[lr]space\b|xmlns:v\s*=\s*["']urn:schemas-microsoft-com:vml/i;

/**
 * True when `relPath` is an e-mail template: under an e-mail-style directory
 * and carrying one signal of its own (a mail library's Html component rendered as the root, mail-
 * client markup, or a table layout with no script and no stylesheet link).
 *
 * @param {string} relPath
 * @param {string} content - the file's text
 */
function isEmailTemplate(relPath, content) {
  if (!relPath || !EMAIL_TEMPLATE_DIR_RE.test(String(relPath).replace(/\\/g, '/'))) return false;
  const text = String(content || '');
  if (rendersMailHtml(text) || EMAIL_CLIENT_RE.test(text)) return true;
  const tables = (text.match(/<table[^>]{0,500}\b(?:cellpadding|cellspacing|role\s*=\s*["']presentation)/gi) || []).length;
  return tables >= 2 && !/<script[\s>]/i.test(text) && !/<link[^>]{1,500}rel\s{0,10}=\s{0,10}["']?stylesheet/i.test(text);
}

// ---------------------------------------------------------------------------
// Linear markup scanners. `<!--[\s\S]*?-->`, `<[^>]+>` and
// `<(script|...)\b[\s\S]*?<\/\1>` restart a scan to END OF INPUT at every
// opener that has no closer: `<!--[if ` repeated 100k times inside one document
// took 73-88 s, `<table` x40k 5-6 s (measured, 1 MiB files). Each scanner below
// finds an opener, then its closer with one indexOf / one sticky regex, and a
// kind with no closer left is finished for good (no later opener can have a
// closer either), so the whole input is read a constant number of times.
//
// UNTERMINATED input: a comment / tag / element with no closer is NOT a match
// and stays in the text, exactly as the regexes it replaces left it. Terminated
// input yields the identical result (tests/html-scan-linear.test.js).
// ---------------------------------------------------------------------------

/** A `open` ... `close` span (both literal, no nesting): `<!-- -->`, `{% %}`. */
function delimitedKind(open, close) {
  return (text, pos) => {
    const start = text.indexOf(open, pos);
    if (start === -1) return null;
    const end = text.indexOf(close, start + open.length);
    return end === -1 ? null : { start, end: end + close.length };
  };
}

/** `<tag ...>`: `<` then one or more non-`>` characters then `>` (`<[^>]+>`). */
function tagKind(text, pos) {
  let start = pos;
  for (;;) {
    start = text.indexOf('<', start);
    if (start === -1) return null;
    const end = text.indexOf('>', start + 1);
    if (end === -1) return null;
    if (end > start + 1) return { start, end: end + 1 };
    start += 1; // `<>` is not a tag; the next `<` may be
  }
}

/** A JSX comment: `{`, optional whitespace, a slash-star comment, optional whitespace, `}`. */
function jsxCommentKind(text, pos) {
  let from = pos;
  let closeAt = -2;
  let afterClose = -1; // end of the whitespace run after closeAt: read once, not per opener
  for (;;) {
    const start = text.indexOf('{', from);
    if (start === -1) return null;
    from = start + 1;
    let j = from;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] !== '/' || text[j + 1] !== '*') continue;
    if (closeAt < j + 2) {
      closeAt = text.indexOf('*/', j + 2);
      if (closeAt === -1) return null;
    }
    if (afterClose === -1 || afterClose < closeAt + 2) {
      afterClose = closeAt + 2;
      while (afterClose < text.length && /\s/.test(text[afterClose])) afterClose++;
    }
    if (text[afterClose] === '}') return { start, end: afterClose + 1 };
  }
}

/** `<name ...> ... </name>` for any of `names` (case-insensitive), lazily to the first closer. */
function elementKind(names, boundary = true, exactCloser = false) {
  const openRe = new RegExp(`<(${names.join('|')})${boundary ? '\\b' : ''}`, 'gi');
  const closeRes = {};
  const cached = {};
  const dead = {};
  for (const n of names) closeRes[n] = new RegExp(exactCloser ? `<\\/${n}>` : `<\\/${n}\\s*>`, 'gi');
  return (text, pos) => {
    openRe.lastIndex = pos;
    for (let m = openRe.exec(text); m; m = openRe.exec(text)) {
      const name = m[1].toLowerCase();
      if (dead[name]) continue;
      const from = m.index + m[0].length;
      let c = cached[name];
      if (!c || c.index < from) {
        closeRes[name].lastIndex = from;
        const cm = closeRes[name].exec(text);
        if (!cm) { dead[name] = true; continue; }
        c = cached[name] = { index: cm.index, end: cm.index + cm[0].length };
      }
      return { start: m.index, end: c.end };
    }
    return null;
  };
}

/**
 * Replace every leftmost match among `kinds` (finders returning `{start, end}`
 * or null) with `fn(matchedText)`, in one forward pass: the same result as one
 * global alternation regex of the same spans, without its restart-per-opener
 * cost. `fn` defaults to deleting the match.
 */
function replaceSpans(text, kinds, fn) {
  const s = String(text == null ? '' : text);
  const found = kinds.map(() => undefined);
  let pos = 0;
  let copied = 0;
  let out = '';
  for (;;) {
    let best = null;
    for (let k = 0; k < kinds.length; k++) {
      if (found[k] === null) continue;
      if (found[k] === undefined || found[k].start < pos) found[k] = kinds[k](s, pos);
      if (found[k] && (!best || found[k].start < best.start)) best = found[k];
    }
    if (!best) break;
    out += s.slice(copied, best.start) + (fn ? fn(s.slice(best.start, best.end)) : '');
    copied = pos = best.end;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

const COMMENT_KIND = delimitedKind('<!--', '-->');

/** Terminated `<!-- ... -->` comments, each replaced by `fill(comment)` (default: removed). */
function stripHtmlComments(text, fill) {
  return replaceSpans(text, [COMMENT_KIND], fill);
}

/** `<...>` tags, each replaced by `fill(tag)` (default: removed). */
function stripTags(text, fill) {
  return replaceSpans(text, [tagKind], fill);
}

/**
 * Terminated `<name>...</name>` elements for the given lower-case tag names.
 * `boundary` (default true) requires a word boundary after the name; `exactCloser`
 * (default false) accepts only `</name>`, never `</name >` (whitespace before `>`).
 */
function stripElements(text, names, fill, boundary, exactCloser) {
  return replaceSpans(text, [elementKind(names, boundary !== false, exactCloser === true)], fill);
}

/** HTML comments and JSX comments, leftmost first. */
function replaceMarkupComments(text, fill) {
  return replaceSpans(text, [COMMENT_KIND, jsxCommentKind], fill);
}

/** Template tags `{% %}`, `{# #}`, `<% %>`. */
function stripTemplateTags(text) {
  return replaceSpans(text, [delimitedKind('{%', '%}'), delimitedKind('{#', '#}'), delimitedKind('<%', '%>')]);
}

/** Inner text of the first `<body ...>...</body>`, or null (never a regex restart per `<body`). */
function bodyInner(html) {
  const s = String(html || '');
  const open = /<body/i.exec(s);
  if (!open) return null;
  const gt = s.indexOf('>', open.index + 5);
  if (gt === -1) return null;
  const close = /<\/body>/gi;
  close.lastIndex = gt + 1;
  const cm = close.exec(s);
  return cm ? s.slice(gt + 1, cm.index) : null;
}

/**
 * A single-page-app SHELL: a full HTML document whose body is only the mount
 * point the framework renders into (`<app-root>`, `<div id="root">`,
 * `<div id="app">`). Angular's and React's `index.html` are this shape.
 * It has no title copy, no h1, no meta description and no landmarks because
 * the application supplies those at runtime — scoring it as a public page
 * produced 26 of CleanArchitecture's 39 blocking findings (2026-09-05).
 * @param {string} content
 */
function isSpaShell(content) {
  const html = String(content || '');
  const inner = bodyInner(html);
  if (inner === null) return false;
  const body = stripHtmlComments(stripElements(stripElements(inner, ['script'], undefined, false, true), ['noscript'], undefined, false, true));
  const hasMount = /<app-root\b|<router-view\b|<(?:div|main)[^>]*\bid=["'](?:root|app|__next|__nuxt|svelte|q-app)["']|%sveltekit\.body%/i.test(body);
  const text = stripTags(body).replace(/\s+/g, '');
  return hasMount && text.length < 40;
}

/**
 * A full document whose <body> holds no STATIC content: once scripts,
 * noscript, <template>, <style> and comments are removed, no element and no
 * text is left. django admin/templates/admin/popup_response.html is this
 * shape — a <script> that hands its data to the opener and closes the window.
 * Whatever such a page shows (if anything) is rendered at runtime, so its
 * body structure cannot be audited from the file — the reason isSpaShell's
 * bodies are skipped, with the live probe covering the rendered page.
 *
 * Body-structure checks only (landmark-main). Its <head> is still the file's
 * own: lang, title — and viewport, because a script-only body may be an app
 * that renders its whole UI at runtime and still needs one.
 *
 * Template placeholders ARE content: `{{ … }}` prints text, and a
 * `{% block %}` / `{% include %}` / `{% extends %}` (or embed/macro/call)
 * or an EJS / ERB output tag (`<%= … %>`, unescaped `<%- … %>`) brings
 * markup in from another template — a layout whose body is only
 * blocks is the page everything renders through. Only control tags
 * (`{% if %}`, `{% csp_nonce_attr %}`, `{# … #}`, ERB `<% … %>`) are removed.
 * @param {string} content
 */
function isScriptCarrier(content) {
  const html = String(content || '');
  if (!/<html[\s>]/i.test(html) || !/<head[\s>]/i.test(html)) return false;
  const inner = bodyInner(html);
  if (inner === null) return false;
  const body = stripHtmlComments(stripElements(inner, ['script', 'noscript', 'template', 'style']));
  if (/\{\{|\{%-?\s*(?:block|include|extends|embed|macro|call)\b|<%[-=]/.test(body)) return false;
  const rest = stripTemplateTags(body);
  return !/<[a-zA-Z]/.test(rest) && rest.trim() === '';
}

/**
 * JSX that is RASTERISED, not served: `new ImageResponse(<div>…</div>)` from
 * `@vercel/og` / `next/og`, or a satori / workers-og render. The markup
 * becomes a PNG — no screen reader, no keyboard, no DOM, no links. An
 * `<img>` without alt or an `href="#"` inside it is a paint instruction
 * (trpc www/og-image/pages/api/_ref/vercel.tsx, 2026-09-05). Identified by
 * the call or the import, never by path: the playground page beside it
 * (www/og-image/pages/index.tsx) IS a page.
 * @param {string} content
 */
const IMAGE_RENDERER_RE = /\bnew\s+ImageResponse\s*\(|\bsatori\s*\(|from\s+['"](?:satori|workers-og|@cf-wasm\/og|@vercel\/og|next\/og)['"]/;
function isImageRenderer(content) {
  return IMAGE_RENDERER_RE.test(String(content || ''));
}

/**
 * Does the project contain ANY source file for the gate to check?
 *
 * Reproduced 2026-09-14: a directory holding only a package.json printed
 * `GATE: PASSED … ✓ You're good` — 42 modules, each walked the tree, each
 * found nothing to look at, each passed. A gate that passes an empty room
 * is indistinguishable from one that checked it, and the summary said
 * nothing about the difference.
 *
 * "Source" is code, markup or styles — the things the modules exist to
 * read. Manifests, lockfiles, licences and docs alone are not a codebase:
 * a repo of only README.md gets the warning, because none of the code
 * rules ran on anything. Walks the same excludes every module walks
 * (WALK_EXCLUDES) and stops at the first hit, so on a real repository this
 * costs one readdir.
 *
 * @param {string} projectRoot
 * @returns {boolean}
 */
const SOURCE_FILE_EXT_RE = /\.(?:[cm]?jsx?|tsx?|mts|cts|vue|svelte|astro|py|pyi|rb|go|rs|java|kt|kts|scala|cs|fs|php|swift|m|mm|c|cc|cpp|cxx|h|hh|hpp|dart|ex|exs|erl|hs|lua|pl|pm|r|sh|bash|zsh|ps1|sql|html?|css|scss|sass|less)$/i;

function hasSourceFiles(projectRoot) {
  const fs = require('fs');
  const path = require('path');
  const { WALK_EXCLUDE_SET } = require('./walk-excludes');
  const walk = (dir, depth) => {
    if (depth > 12) return false;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false; // unreadable: nothing here can be checked
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (WALK_EXCLUDE_SET.has(entry.name)) continue;
        if (walk(path.join(dir, entry.name), depth + 1)) return true;
      } else if (entry.isFile() && SOURCE_FILE_EXT_RE.test(entry.name)) {
        return true;
      }
    }
    return false;
  };
  return walk(projectRoot, 0);
}

/**
 * How big is the tree a scan is about to walk — before running a single
 * module. Issue #630: a customer on a 76-package monorepo saw no file
 * count and no ETA before the CLI went quiet, so they could not tell a
 * large-but-healthy scan from a hang. Counted with the SAME exclude set
 * every module's walk honours (`WALK_EXCLUDE_SET`, `hasSourceFiles` above)
 * — never a second, hand-typed estimate — plus the workspace-member count
 * from the one definition of "what packages make up this repo"
 * (`workspaces.js`). A tree with no declared/conventional workspace
 * members is one package (the project itself), never zero.
 *
 * This is a real second file-system walk (readdirSync per directory, no
 * file reads) run once, up front — cheap next to the module runs that
 * follow, and the only way to report a real number instead of a guess.
 *
 * `pathFilter` (move 4, the time-to-verdict contract) is the SAME
 * `.gatetest.json` `paths` filter every module's file set is scoped to
 * (`scan-paths.js` — one definition of "in scope for this gate"). Passing
 * it counts `inScopeCount` in the same walk rather than a second pass, so
 * the ETA line can say "N files (M in scope)" without lying about which M
 * it means.
 *
 * @param {string} projectRoot
 * @param {{include:RegExp[], exclude:RegExp[]}|null} [pathFilter]
 * @returns {{ fileCount: number, packageCount: number, inScopeCount: number }}
 */
function scanInventory(projectRoot, pathFilter = null) {
  const fs = require('fs');
  const path = require('path');
  const { WALK_EXCLUDE_SET } = require('./walk-excludes');
  const { pathInScope } = pathFilter ? require('./scan-paths') : { pathInScope: null };

  let fileCount = 0;
  let inScopeCount = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable: nothing here to count
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (WALK_EXCLUDE_SET.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        fileCount += 1;
        if (!pathFilter) {
          inScopeCount += 1;
        } else {
          const rel = path.relative(projectRoot, path.join(dir, entry.name)).split(path.sep).join('/');
          if (pathInScope(pathFilter, rel)) inScopeCount += 1;
        }
      }
    }
  };
  walk(projectRoot);

  let packageCount = 1;
  try {
    // Lazy require: workspaces.js imports walk-excludes.js too, and a
    // top-level require here would be a load-order cycle with no runtime
    // benefit — this file never needs it outside this function.
    const { listWorkspacePackages } = require('./workspaces');
    const members = listWorkspacePackages(projectRoot);
    if (members.length > 0) packageCount = members.length;
  } catch { /* error-ok — no workspace config: the whole tree is one package */ }

  return { fileCount, packageCount, inScopeCount };
}

module.exports = {
  isIllustrationPath,
  isNonUserFacingPage,
  isEmailTemplate,
  importedHtmlName,
  EMAIL_TEMPLATE_DIR_RE,
  isSpaShell,
  stripHtmlComments,
  stripTags,
  stripElements,
  replaceMarkupComments,
  stripTemplateTags,
  bodyInner,
  isScriptCarrier,
  isImageRenderer,
  hasSourceFiles,
  scanInventory,
  ILLUSTRATION_DIR_RE,
  HARNESS_DIR_RE,
  SOURCE_FILE_EXT_RE,
};
