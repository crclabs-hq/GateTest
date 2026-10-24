/**
 * Performance Module - Bundle size, Core Web Vitals, and resource optimization.
 * Enforces performance budgets defined in CLAUDE.md.
 */

const BaseModule = require('./base-module');
const { JS_SOURCE_EXTS } = require('../core/source-extensions');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { maskSource } = require('../core/source-strip');
const { createLifetimeOracle } = require('../core/listener-lifetime');
const { WALK_EXCLUDES, RUNTIME_OUTPUT_DIRS } = require('../core/walk-excludes');
const { matchForward, matchBackward, insideLoop } = require('../core/js-functions');
const zlib = require('zlib');

// A pre-paint guard is a few lines that set the theme / mode on <html>
// (django admin/js/theme.js is 1.7 KB); a script larger than this is doing
// other work while it blocks the parser.
const PRE_PAINT_GUARD_MAX_BYTES = 4096;
// The caller index reads every text file; one larger than this is not
// indexed, and its presence makes every export count as referenced.
const CALLER_INDEX_MAX_BYTES = 16 * 1024 * 1024;
// Directories the caller index does not read: WALK_EXCLUDES minus the ones
// whose code still runs (RUNTIME_OUTPUT_DIRS — vendored, built, generated,
// scratch). One definition: src/core/walk-excludes.js.
const CALLER_INDEX_SKIP_DIRS = new Set(WALK_EXCLUDES.filter((d) => !RUNTIME_OUTPUT_DIRS.includes(d)));

/**
 * A file's text, or null when it is binary. A UTF-8 BOM is dropped; a
 * UTF-16 or UTF-32 byte-order mark is decoded (a UTF-16 Razor layout is all
 * NUL bytes to a binary sniff). Without a BOM, a NUL in the first 8 KB means
 * binary.
 */
function decodeText(buf) {
  const b = buf;
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xfe && b[2] === 0 && b[3] === 0) return decodeUtf32(b.subarray(4), true);
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 0xfe && b[3] === 0xff) return decodeUtf32(b.subarray(4), false);
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le');
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, b.length - (b.length % 2))).swap16().toString('utf16le');
  if (b.subarray(0, 8192).includes(0)) return null;
  return (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? b.subarray(3) : b).toString('utf-8');
}

function decodeUtf32(b, littleEndian) {
  let out = '';
  for (let i = 0; i + 3 < b.length; i += 4) {
    const cp = littleEndian ? b.readUInt32LE(i) : b.readUInt32BE(i);
    out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd';
  }
  return out;
}

class PerformanceModule extends BaseModule {
  constructor() {
    super('performance', 'Performance & Web Vitals Analysis');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const thresholds = config.config.thresholds;
    const perfConfig = config.getModuleConfig('performance');

    // Bundle size analysis
    this._checkBundleSize(projectRoot, thresholds, perfConfig, result);

    // Check for render-blocking resources
    this._checkRenderBlocking(projectRoot, result);

    // Check image optimization
    this._checkImageOptimization(projectRoot, result);

    // Check for lazy loading
    this._checkLazyLoading(projectRoot, result);

    // Check for memory leak patterns
    this._checkMemoryLeakPatterns(projectRoot, result);

    // Run Lighthouse if available
    this._runLighthouse(projectRoot, thresholds, result);
  }

  _checkBundleSize(projectRoot, thresholds, perfConfig, result) {
    const distDirs = ['dist', 'build', 'out', '.next', 'public'];
    let distDir = null;

    for (const dir of distDirs) {
      const fullPath = path.join(projectRoot, dir);
      if (fs.existsSync(fullPath)) {
        distDir = fullPath;
        break;
      }
    }

    if (!distDir) {
      result.addCheck('perf:bundle-size', true, { message: 'No build output directory found — skipping bundle check' });
      return;
    }

    const jsFiles = this._collectFiles(distDir, ['.js']);
    const cssFiles = this._collectFiles(distDir, ['.css']);

    let totalJsSize = 0;
    let totalCssSize = 0;

    for (const file of jsFiles) {
      const content = fs.readFileSync(file);
      const gzipped = zlib.gzipSync(content);
      totalJsSize += gzipped.length;
    }

    for (const file of cssFiles) {
      const content = fs.readFileSync(file);
      const gzipped = zlib.gzipSync(content);
      totalCssSize += gzipped.length;
    }

    const budget = perfConfig.budget || {};
    const jsBudget = budget.js || thresholds.maxBundleSizeJs;
    const cssBudget = budget.css || thresholds.maxBundleSizeCss;

    if (totalJsSize > jsBudget) {
      result.addCheck('perf:bundle-js', false, {
        expected: `<= ${(jsBudget / 1024).toFixed(0)}KB gzipped`,
        actual: `${(totalJsSize / 1024).toFixed(1)}KB gzipped`,
        message: 'JavaScript bundle exceeds budget',
        suggestion: 'Analyze bundle with "npx webpack-bundle-analyzer" and remove unused code',
      });
    } else {
      result.addCheck('perf:bundle-js', true, {
        message: `JS bundle: ${(totalJsSize / 1024).toFixed(1)}KB / ${(jsBudget / 1024).toFixed(0)}KB gzipped`,
      });
    }

    if (totalCssSize > cssBudget) {
      result.addCheck('perf:bundle-css', false, {
        expected: `<= ${(cssBudget / 1024).toFixed(0)}KB gzipped`,
        actual: `${(totalCssSize / 1024).toFixed(1)}KB gzipped`,
        message: 'CSS bundle exceeds budget',
        suggestion: 'Remove unused CSS with PurgeCSS or tree-shaking',
      });
    } else {
      result.addCheck('perf:bundle-css', true, {
        message: `CSS bundle: ${(totalCssSize / 1024).toFixed(1)}KB / ${(cssBudget / 1024).toFixed(0)}KB gzipped`,
      });
    }
  }

  _checkRenderBlocking(projectRoot, result) {
    const htmlFiles = this._collectFiles(projectRoot, ['.html']);
    for (const file of htmlFiles) {
      const relPath = repoRelative(projectRoot, file);
      const content = fs.readFileSync(file, 'utf-8');

      // Check for render-blocking scripts in <head>. One that writes the
      // root element while it is evaluated is blocking on purpose — see
      // _isPrePaintRootWriter.
      const headMatch = content.match(/<head>([\s\S]*?)<\/head>/i);
      if (headMatch) {
        const head = headMatch[1];
        const blockingScripts = (head.match(/<script\b(?![^>]*(?:async|defer|type="module"))[^>]*src=[^>]*>/gi) || [])
          .filter((tag) => !this._isPrePaintRootWriter(projectRoot, tag));
        if (blockingScripts.length > 0) {
          result.addCheck(`perf:render-blocking:${relPath}`, false, {
            file: relPath,
            message: `${blockingScripts.length} render-blocking script(s) in <head>`,
            suggestion: 'Add async/defer attribute or move scripts to end of <body>',
          });
        }
      }
    }
  }

  /**
   * Is this `<script src>` a pre-paint root GUARD — a small script whose
   * top-level work is setting the root element's dataset / class /
   * attributes / style (`document.documentElement.dataset.theme = …`),
   * directly or through same-file functions it calls? That is the one job a
   * script must block the parser to do: run before first paint so the page
   * never renders in the wrong theme or mode (django admin/base.html:10 →
   * admin/js/theme.js, 1.7 KB, top-level `initTheme()` → `setTheme()`).
   * Deferring it would cause the flash it exists to prevent.
   *
   * The script is resolved by its `src` attribute — that value only — to its
   * file in the repo and READ; never judged by its name. Exempt only when
   * (review of #6978) it is at most 4 KB AND everything it does while it is
   * evaluated — at top level and, transitively, inside every same-file
   * function that runs — is the guard's work: root writes, calls into such
   * functions, listener registrations (their handlers run later), and the
   * platform's own lookups (`window.matchMedia` when the file defines no
   * `matchMedia`, `localStorage`/`sessionStorage` get/set/remove,
   * `console.*`, `JSON.parse/stringify`). No loop, no recursion, no call the
   * index cannot resolve (`(f)()`, `a[k]()`), no other call. An app bundle that also removes `no-js`, or a theme script that
   * then loads polyfills, blocks for its other work. Not found, ambiguous
   * with a non-guard, or a writer only from a handler → not exempt.
   */
  _isPrePaintRootWriter(projectRoot, tag) {
    // The src attribute's own value: quoted (template tags inside it are read
    // through: `src="{% static "admin/js/theme.js" %}"`) or bare. A path in
    // any other attribute (`data-fallback="js/theme.js"`) is not the script.
    const TPL = String.raw`\{%[^%]*(?:%(?!\})[^%]*)*%\}|\{\{[^}]*(?:\}(?!\})[^}]*)*\}\}`;
    const src = new RegExp(String.raw`(?<![\w-])src\s*=\s*(?:"((?:[^"{]|${TPL}|\{(?![%{]))*)"|'((?:[^'{]|${TPL}|\{(?![%{]))*)'|([^\s"'>]+))`, 'i').exec(tag);
    const value = src ? (src[1] ?? src[2] ?? src[3] ?? '') : '';
    const paths = [...value.matchAll(/([\w@.~-]+(?:\/[\w@.~-]+)*\.m?js)(?![\w.])/g)].map((m) => m[1]);
    const wanted = paths.length ? paths[paths.length - 1].replace(/^(?:\.\/|\/)+/, '') : null;
    if (!wanted) return false;
    if (!this._scriptFiles || this._scriptFilesRoot !== projectRoot) {
      this._scriptFilesRoot = projectRoot;
      this._scriptFiles = this._collectFiles(projectRoot, ['.js', '.mjs']).map((file) => ({ file, rel: repoRelative(projectRoot, file).replace(/\\/g, '/') }));
      this._rootWriterCache = new Map();
    }
    const candidates = this._scriptFiles.filter(({ rel }) => rel === wanted || rel.endsWith(`/${wanted}`));
    if (candidates.length === 0) return false;
    return candidates.every(({ file, rel }) => {
      if (!this._rootWriterCache.has(file)) {
        let verdict = false;
        try {
          const raw = fs.readFileSync(file, 'utf-8');
          verdict = Buffer.byteLength(raw) <= PRE_PAINT_GUARD_MAX_BYTES && this._writesRootAtEvaluation(raw, rel, { guardOnly: true });
        } catch { verdict = false; }
        this._rootWriterCache.set(file, verdict);
      }
      return this._rootWriterCache.get(file);
    });
  }

  /**
   * Does evaluating this script write the root element (directly or via a
   * same-file function it calls)? With `guardOnly`, also: is that ALL its
   * top-level work (see _isPrePaintRootWriter)?
   *
   * Every call site is indexed once; the writers are closed over their
   * same-file callers by a worklist — each call site is visited once per
   * writer it names, so a long same-file call chain is linear, not one
   * promotion per pass (review of #6978: 74 s for a 400-function chain).
   */
  _writesRootAtEvaluation(raw, rel, { guardOnly = false } = {}) {
    const masked = maskSource(raw, rel);
    const oracle = createLifetimeOracle(masked, raw);
    const ROOT_WRITE = /\bdocument\s*\.\s*documentElement\s*\.\s*(?:(?:dataset|style)\s*(?:\.\s*[\w$]+|\[[^\]]*\])\s*=(?!=)|className\s*=(?!=)|classList\s*\.\s*(?:add|remove|toggle|replace)\s*\(|setAttribute\s*\(|style\s*\.\s*setProperty\s*\()/g;
    const rootWrites = [];
    let m;
    while ((m = ROOT_WRITE.exec(masked)) !== null) rootWrites.push({ start: m.index, end: m.index + m[0].length });
    if (rootWrites.length === 0) return false;

    // One pass over the file: every `name(` with its qualifier.
    const definitions = new Set(oracle.functions().map((fn) => fn.nameAt).filter((n) => n != null));
    const calls = [];
    const byName = new Map();
    const CALL = /([A-Za-z_$][\w$]*)\s*\(/g;
    while ((m = CALL.exec(masked)) !== null) {
      const at = m.index;
      const before = masked.slice(Math.max(0, at - 60), at);
      if (definitions.has(at) || /\bfunction\s*\*?\s*$/.test(before)) continue;
      const qual = /([A-Za-z_$][\w$]*|[)\]])\s*\.\s*$/.exec(before);
      const call = { at, name: m[1], qualifier: qual ? qual[1] : null };
      calls.push(call);
      if (!byName.has(call.name)) byName.set(call.name, []);
      byName.get(call.name).push(call);
    }
    // Calls of a writer: by its bare name, or qualified by the object that
    // owns it (`theme.apply(…)`) — never by any `.apply(`.
    const callsOf = (fn) => (byName.get(fn.name) || [])
      .filter((c) => c.qualifier == null || (fn.owner && c.qualifier === fn.owner.name));

    const writers = new Set();
    const queue = [];
    const promote = (fn) => { if (fn && fn.name && !writers.has(fn)) { writers.add(fn); queue.push(fn); } };
    let writesAtEvaluation = false;
    for (const w of rootWrites) {
      if (oracle.runsAtEvaluation(w.start)) writesAtEvaluation = true;
      else promote(oracle.enclosingFunction(w.start));
    }
    const writerCalls = new Set();
    while (queue.length) {
      const fn = queue.shift();
      for (const c of callsOf(fn)) {
        writerCalls.add(c);
        if (oracle.runsAtEvaluation(c.at)) writesAtEvaluation = true;
        else promote(oracle.enclosingFunction(c.at));
      }
    }
    if (!writesAtEvaluation) return false;
    if (!guardOnly) return true;

    // A guard does nothing but the guard — at top level AND in every
    // function that top level runs, transitively (review of #6978, round 2:
    // a loop or a loader inside a function the guard calls slipped). Fail
    // closed: anything not shown to be guard work disqualifies the script.
    const fns = oracle.functions();
    const fnsByName = new Map();
    for (const fn of fns) {
      if (!fn.name) continue;
      if (!fnsByName.has(fn.name)) fnsByName.set(fn.name, []);
      fnsByName.get(fn.name).push(fn);
    }
    const inRootWrite = (at) => rootWrites.some((w) => at >= w.start && at < w.end);
    const CONTROL = new Set(['if', 'switch', 'catch', 'return', 'typeof', 'function']);
    // Platform lookups a guard may make — the real globals only, never a
    // same-file function or an arbitrary object with a method of that name.
    const isPlatformCall = (c) => {
      if (c.name === 'addEventListener') return true;
      if (c.name === 'matchMedia') return !fnsByName.has('matchMedia') && (c.qualifier == null || /^(?:window|globalThis|self)$/.test(c.qualifier));
      if (/^(?:getItem|setItem|removeItem)$/.test(c.name)) return c.qualifier === 'localStorage' || c.qualifier === 'sessionStorage';
      if (c.qualifier === 'console') return /^(?:log|info|warn|error|debug)$/.test(c.name);
      if (c.qualifier === 'JSON') return c.name === 'parse' || c.name === 'stringify';
      return false;
    };
    const targetsOf = (c) => (fnsByName.get(c.name) || [])
      .filter((fn) => c.qualifier == null || (fn.owner && c.qualifier === fn.owner.name));
    const reached = new Set();
    const queue2 = [];
    const edges = new Map(); // reached function → same-file functions it calls
    const allowed = (c, from) => {
      if (c.name === 'for' || c.name === 'while') return false;
      if (CONTROL.has(c.name) || inRootWrite(c.at) || isPlatformCall(c)) return true;
      if ((c.name === 'call' || c.name === 'apply') && c.qualifier === ')') return true;
      const targets = targetsOf(c);
      if (targets.length === 0) return false;
      if (from) {
        if (!edges.has(from)) edges.set(from, new Set());
        for (const t of targets) edges.get(from).add(t);
      }
      for (const t of targets) if (!reached.has(t)) { reached.add(t); queue2.push(t); }
      return true;
    };
    // A call whose callee is not a name — `(heavy)()`, `[heavy][0]()`,
    // `tasks[k]()`, `make()()` — cannot be resolved by the index, so it is
    // not shown to be guard work (review of #6978, round 3). An IIFE's own
    // `(function(){…})()` is the one `)(` that is: the parenthesis closes a
    // function expression. `if (x) (y)` is a statement, not a call.
    const indirect = [];
    const INDIRECT = /[)\]]\s*\(/g;
    while ((m = INDIRECT.exec(masked)) !== null) {
      if (masked[m.index] === ')') {
        const open = matchBackward(masked, m.index);
        if (open >= 0 && /\b(?:if|while|for|switch|catch|with)\s*$/.test(masked.slice(Math.max(0, open - 10), open))) continue;
        if (open >= 0 && fns.some((fn) => fn.head > open && fn.head <= open + 20 && fn.bodyEnd < m.index)) continue;
      }
      indirect.push(m.index);
    }
    // A function handed to addEventListener runs later, not while the
    // script is evaluated (theme.js's load handler wiring the toggle).
    const isHandler = (fn) => /addEventListener\s*\(\s*[^,()]*,\s*(?:async\s*)?$/.test(masked.slice(Math.max(0, fn.head - 120), fn.head));
    const deferredWithin = (at, owner) => {
      for (let fn = oracle.enclosingFunction(at); fn && fn !== owner; fn = oracle.enclosingFunction(fn.head)) {
        if (isHandler(fn)) return true;
      }
      return false;
    };
    const DO = /\bdo\s*\{/g;
    for (const c of calls) {
      if (oracle.runsAtEvaluation(c.at) && !allowed(c, null)) return false;
    }
    if (indirect.some((at) => oracle.runsAtEvaluation(at))) return false;
    while ((m = DO.exec(masked)) !== null) if (oracle.runsAtEvaluation(m.index)) return false;
    while (queue2.length) {
      const fn = queue2.shift();
      for (const c of calls) {
        if (c.at <= fn.bodyStart || c.at > fn.bodyEnd || deferredWithin(c.at, fn)) continue;
        if (!allowed(c, fn)) return false;
      }
      if (indirect.some((at) => at > fn.bodyStart && at <= fn.bodyEnd && !deferredWithin(at, fn))) return false;
      DO.lastIndex = fn.bodyStart;
      while ((m = DO.exec(masked)) !== null && m.index <= fn.bodyEnd) {
        if (!deferredWithin(m.index, fn)) return false;
      }
    }
    // Recursion — a function that reaches itself, directly or through
    // others — runs an unbounded number of times: not guard work.
    const state = new Map(); // 1 = on the current path, 2 = done
    const cyclic = (fn) => {
      state.set(fn, 1);
      for (const t of edges.get(fn) || []) {
        if (state.get(t) === 1) return true;
        if (!state.has(t) && cyclic(t)) return true;
      }
      state.set(fn, 2);
      return false;
    };
    for (const fn of reached) if (!state.has(fn) && cyclic(fn)) return false;
    return true;
  }

  _checkImageOptimization(projectRoot, result) {
    const imageFiles = this._collectFiles(projectRoot, ['.png', '.jpg', '.jpeg', '.gif', '.bmp']);
    const largeImages = [];

    for (const file of imageFiles) {
      // Only images that could be SERVED to a user matter for web
      // performance. Docs screenshots, README art, test fixtures and design
      // sources are not on the request path (flask/fastapi docs images were
      // blocking errors in the 2026-08-18 audit).
      const rel = repoRelative(projectRoot, file).toLowerCase();
      if (/(^|\/)(docs?|documentation|screenshots?|assets\/readme|\.github|tests?|__tests__|spec|fixtures?|examples?|design|figma|art|marketing|blog|content)\//.test(rel)) continue;
      const stats = fs.statSync(file);
      if (stats.size > 200 * 1024) { // 200KB
        largeImages.push({
          file: repoRelative(projectRoot, file),
          size: `${(stats.size / 1024).toFixed(0)}KB`,
        });
      }
    }

    if (largeImages.length > 0) {
      result.addCheck('perf:large-images', false, {
        severity: 'warning',
        message: `${largeImages.length} image(s) over 200KB`,
        details: largeImages.slice(0, 10),
        suggestion: 'Convert to WebP/AVIF format and compress images',
      });
    }

    // Check for WebP/AVIF usage — informational only. Many projects ship
    // SVG / optimised PNG and don't need WebP, and Next.js' Image component
    // does on-demand format conversion at request time. Surface this as a
    // warning rather than a blocking error.
    const webpFiles = this._collectFiles(projectRoot, ['.webp', '.avif']);
    if (imageFiles.length > 0 && webpFiles.length === 0) {
      result.addCheck('perf:modern-images', false, {
        severity: 'warning',
        message: 'No WebP/AVIF images found — using only legacy formats',
        suggestion: 'Convert images to WebP/AVIF with fallbacks for better performance',
      });
    }
  }

  _checkLazyLoading(projectRoot, result) {
    const htmlFiles = this._collectFiles(projectRoot, ['.html', '.jsx', '.tsx']);
    for (const file of htmlFiles) {
      const relPath = repoRelative(projectRoot, file);
      const content = fs.readFileSync(file, 'utf-8');

      // Count images without loading="lazy". An icon — declared width AND
      // height both ≤ 48px — is not a candidate: lazy loading saves bytes on
      // offscreen media, and an inline icon sits beside the control it labels
      // (django admin widgets/related_widget_wrapper.html: four 24x24 action
      // icons next to a form field).
      const tags = content.match(/<img\b[^>]*>/gi) || [];
      const contentImgs = tags.filter((tag) => !this._isIconImage(tag)).length;
      const lazyImgs = (content.match(/loading\s*=\s*["']lazy["']/gi) || []).length;

      if (contentImgs > 3 && lazyImgs === 0) {
        result.addCheck(`perf:lazy-loading:${relPath}`, false, {
          file: relPath,
          message: `${contentImgs} images without lazy loading`,
          suggestion: 'Add loading="lazy" to below-the-fold images',
        });
      }
    }
  }

  /**
   * `<img … width="24" height="24">` / `width={16} height={16}`: both size
   * ATTRIBUTES declared (not `data-width`, which is a lazy-load library's
   * aspect-ratio data), both ≤ 48px, and no inline style that renders it at
   * another size (`style="width:100%"` makes a 48px-attributed image a hero;
   * `max-width` only shrinks it).
   */
  _isIconImage(tag) {
    const dim = (name) => {
      const m = new RegExp(`(?<![\\w-])${name}\\s*=\\s*(?:["']\\s*|\\{\\s*)?(\\d+(?:\\.\\d+)?)(?:px)?\\s*["'}]?(?=[\\s/>]|$)`, 'i').exec(tag);
      return m ? Number(m[1]) : null;
    };
    const w = dim('width');
    const h = dim('height');
    if (w == null || h == null || w > 48 || h > 48) return false;
    const style = /(?<![\w-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (style) {
      for (const d of (style[1] ?? style[2]).matchAll(/(?:^|;)\s*(?:min-)?(width|height)\s*:\s*([^;]+)/gi)) {
        const px = /^\s*(\d+(?:\.\d+)?)px\s*(?:!important\s*)?$/i.exec(d[2]);
        if (!px || Number(px[1]) > 48) return false;
      }
    }
    return true;
  }

  _checkMemoryLeakPatterns(projectRoot, result) {
    const jsFiles = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    // Scanner modules / orchestrator libs / marketing-doc pages legitimately
    // contain literal "setInterval(" / "addEventListener(" pattern strings as
    // detection patterns or doc copy — they shouldn't trigger their own check.
    // End with (?:\/|$) so it matches both directories (/src/modules/foo.js)
    // and top-level files (/website/app/lib/multi-file-refactor.js).
    const SCANNER_PATH_RE = /(?:^|\/)(?:src\/modules|src\/core|website\/app\/lib\/scan-modules|website\/app\/lib\/multi-file-refactor(?:\.[a-z]+)?|website\/app\/for|tests|integrations\/infra)(?:\/|$)/;
    const isExternallyReferenced = this._externalReferenceIndex(projectRoot);
    for (const file of jsFiles) {
      const relPath = repoRelative(projectRoot, file);
      const normalised = relPath.replace(/\\/g, '/');
      if (SCANNER_PATH_RE.test('/' + normalised)) continue;
      if (this._isTestPath(normalised)) continue;
      // Judged on code only: a listener or timer inside a string is an inline
      // `<script>` a server-rendered page ships, which lives exactly as long
      // as the document it is in, and one inside a comment is prose
      // (Gluecron 2026-10-03: 33 of 35 blocking findings were one or the
      // other, plus two files under src/__tests__/).
      const raw = fs.readFileSync(file, 'utf-8');
      const content = maskSource(raw, relPath);

      // Check for addEventListener without removeEventListener.
      // Only listeners that can ACTUALLY outlive their scope are counted — see
      // _leakyListenerCount. A service worker is exempt outright: its
      // install / activate / fetch / push / message listeners on `self` ARE
      // the worker and live exactly as long as it does — there is no
      // unmount to remove them in (DavenRoe frontend/public/sw.js, #842 DR-5).
      const addCount = this._isServiceWorker(content) ? 0 : this._leakyListenerCount(content, {
        raw,
        isExternallyReferenced: (name) => isExternallyReferenced(name, file),
      });
      const removeCount = (content.match(/removeEventListener\s*\(/g) || []).length;

      if (addCount > 0 && removeCount === 0 && addCount > 2) {
        result.addCheck(`perf:event-cleanup:${relPath}`, false, {
          file: relPath,
          message: `${addCount} addEventListener calls but no removeEventListener — potential memory leak`,
          suggestion: 'Clean up event listeners in cleanup/destroy/unmount handlers',
        });
      }

      // Check for setInterval without clearInterval
      const setCount = this._leakyIntervalCount(content);
      const clearCount = (content.match(/clearInterval\s*\(/g) || []).length;

      if (setCount > 0 && clearCount === 0) {
        result.addCheck(`perf:interval-cleanup:${relPath}`, false, {
          file: relPath,
          message: `setInterval without clearInterval — potential memory leak`,
          suggestion: 'Store interval ID and call clearInterval in cleanup',
        });
      }
    }
  }

  /**
   * How many addEventListener calls in this file could actually leak?
   *
   * `removeEventListener` is not the only correct cleanup, and counting raw
   * addEventListener occurrences reported a leak that does not exist in
   * website/app/admin/pipeline-trace/LiveScanFeed.tsx: three listeners on a
   * `const es = new EventSource(...)` created inside the effect and `es.close()`d
   * in the effect's return. Once the source is closed and the local binding goes
   * out of scope the whole object — listeners included — is garbage. There is
   * nothing left to remove listeners FROM.
   *
   * A listener leaks when its TARGET outlives the code that registered it. So
   * two registrations are exempt:
   *
   *   1. `{ signal }` — the AbortController pattern, which is the modern
   *      recommended teardown and removes listeners wholesale on abort.
   *   2. a receiver this file both constructs (`new EventSource/WebSocket/…`)
   *      and disposes (`.close()`/`.terminate()`/`.abort()`/`.disconnect()`).
   *      BOTH halves are required — a source that is opened and never closed is
   *      a genuine leak and still counts.
   *
   * And two more, because a listener only piles up when the code that adds it
   * can run AGAIN while its target is alive (2026-10-21 corpus: django admin
   * actions.js, nav_sidebar.js, OLMapWidget.js, rails activestorage ujs.js):
   *
   *   3. a registration that runs a bounded number of times per page load —
   *      top level, an IIFE, a DOMContentLoaded/load or `{ once: true }`
   *      handler, a once-guarded `start()`, a function whose every caller is
   *      one of those (src/core/listener-lifetime.js). Not for a resource the
   *      file constructs and never disposes: there the listeners are the
   *      symptom of the unclosed socket, wherever they are added.
   *   4. a node the registering function itself just created
   *      (`const el = document.createElement(…)`): no earlier run can have
   *      listened on it, and its listeners go when it goes.
   *
   * And a per-operation receiver is discarded with its listeners (rails
   * activestorage direct_upload_controller.js:65-97, hono
   * cloudflare-workers/websocket.ts:16-43):
   *
   *   5. a single-use object the REGISTERING FUNCTION constructs —
   *      `new XMLHttpRequest`, `new FileReader()`, `new Image()`, bound to a
   *      local or `this.x` in that same function — fires for one operation and
   *      is garbage after it; there is nothing to close. One built anywhere
   *      else (a module-level singleton, a constructor's `this.xhr` listened
   *      on from a method) is re-used, and its listeners pile up (review of
   *      #6978).
   *   6. the XMLHttpRequest a caller hands over: a PARAMETER of the
   *      registering function whose own name says it is one (`xhr`,
   *      `uploadXhr`), or its `.upload`.
   *   7. an end of a `new WebSocketPair()` (indexed or destructured) — a socket
   *      like any other, so it is exempt only when the file closes it.
   *
   * Everything else — `window`, `document`, a ref'd node, an unknown receiver,
   * any code a repeating event or another file can re-run — is still counted,
   * so the rule keeps its teeth on the case it was written for.
   */
  /** Text between `(` at `openIdx` and its matching `)` (capped, so a stray
   *  unbalanced paren in a template literal cannot walk the whole file). */
  _callArgs(content, openIdx, cap = 600) {
    let depth = 0;
    const end = Math.min(content.length, openIdx + cap);
    for (let i = openIdx; i < end; i++) {
      const ch = content[i];
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0) return content.slice(openIdx + 1, i); }
    }
    return content.slice(openIdx + 1, end);
  }

  /**
   * A service-worker script: a lifecycle listener registered on `self`
   * (`self.addEventListener('install' | 'activate' | 'fetch' | 'push' |
   * 'message' | 'sync' | 'notificationclick' …)`) or a worker-only call
   * (`self.skipWaiting()`, `self.clients.claim()`). A page or component
   * registering on `window` / `document` never has either.
   */
  _isServiceWorker(content) {
    return /\bself\s*\.\s*addEventListener\s*\(\s*['"](?:install|activate|fetch|push|message|sync|periodicsync|notificationclick|notificationclose|pushsubscriptionchange)['"]/.test(content)
      || /\bself\s*\.\s*(?:skipWaiting\s*\(|clients\s*\.\s*claim\s*\()/.test(content);
  }

  /**
   * setInterval calls that can pile up. Two shapes are a single timer for the
   * life of the process, not a leak: a call at module top level (column 0,
   * bare or bound — `const sweep = setInterval(…)`), and one whose handle is
   * stored in a module-level `let`/`var` (the start-once idiom,
   * `snapshotTimer = setInterval(…)` behind `if (started) return`).
   */
  _leakyIntervalCount(content) {
    let count = 0;
    const re = /setInterval\s*\(/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      const lineStart = content.lastIndexOf('\n', m.index) + 1;
      const head = content.slice(lineStart, m.index);
      if (/^(?:export\s+)?(?:(?:const|let|var)\s+[\w$]+(?:\s*:[^=]+)?\s*=\s*)?$/.test(head)) continue;
      const bound = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=\s*$/.exec(head);
      if (bound) {
        const n = bound[1].replace(/\$/g, '\\$');
        if (new RegExp(`^(?:export\\s+)?(?:let|var)\\s+${n}\\b`, 'm').test(content)) continue;
      }
      count++;
    }
    return count;
  }

  _leakyListenerCount(content, ctx = {}) {
    const CTORS = 'EventSource|WebSocket|WebSocketPair|Worker|SharedWorker|BroadcastChannel|MessageChannel|RTCPeerConnection|AbortController|EventTarget|Audio';
    const SINGLE_USE = 'XMLHttpRequest|FileReader|Image';
    const DISPOSERS = 'close|terminate|abort|disconnect|destroy|unsubscribe';
    const raw = typeof ctx.raw === 'string' && ctx.raw.length === content.length ? ctx.raw : content;
    const lifetime = createLifetimeOracle(content, raw, { isExternallyReferenced: ctx.isExternallyReferenced });
    const disposableCache = new Map();
    const resourceCache = new Map();
    const isDisposable = (fullName) => {
      if (!fullName) return false;
      if (disposableCache.has(fullName)) return disposableCache.get(fullName);
      const name = fullName;
      const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // The constructor may be QUALIFIED — an injected implementation
      // (`new opts.EventSource(url)`, `new globalThis.WebSocket(url)`,
      // `new ws.WebSocket(url)`) — and the binding may sit behind an
      // assignment chain: `const eventSource = (_es = new opts.EventSource(…))`
      // (trpc packages/server/src/unstable-core-do-not-import/stream/sse.ts:294).
      // Six listeners on a source that is `.close()`d on RETURN, on abort and
      // in `cancel()` were reported as a leak because `new opts.EventSource`
      // did not read as `new EventSource`.
      const NEW_CTOR = `(?:await\\s+)?new\\s+(?:[A-Za-z_$][\\w$]*\\s*\\.\\s*)*(?:${CTORS})\\b`;
      const CHAIN = `\\(?\\s*(?:[A-Za-z_$][\\w$]*\\s*=\\s*)*`;
      const TYPE = '(?:\\s*:[^=;]+)?';
      // One end of a constructed pair: `const server = pair[1]` where
      // `const pair = new WebSocketPair()`, or `const [client, server] = …`.
      const pairEnd = () => {
        const idx = new RegExp(`\\b(?:const|let|var)\\s+${n}${TYPE}\\s*=\\s*([A-Za-z_$][\\w$]*)\\s*\\[\\s*\\d\\s*\\]`).exec(content);
        if (idx && new RegExp(`\\b(?:const|let|var)\\s+${idx[1]}${TYPE}\\s*=\\s*${NEW_CTOR}`).test(content)) return true;
        return new RegExp(`\\b(?:const|let|var)\\s+\\[[^\\]]*(?<![\\w$])${n}(?![\\w$])[^\\]]*\\]\\s*=\\s*(?:Object\\.values\\s*\\(\\s*)?${NEW_CTOR}`).test(content);
      };
      const constructed = new RegExp(`\\b(?:const|let|var)\\s+${n}${TYPE}\\s*=\\s*${CHAIN}${NEW_CTOR}`).test(content)
        || new RegExp(`\\b${n}\\s*=\\s*${CHAIN}${NEW_CTOR}`).test(content)
        || pairEnd();
      const disposed = new RegExp(`\\b${n}\\s*\\.\\s*(?:${DISPOSERS})\\s*\\(`).test(content);
      const verdict = constructed && disposed;
      disposableCache.set(fullName, verdict);
      resourceCache.set(fullName, constructed && !disposed);
      return verdict;
    };
    // Constructed here and never disposed: the open resource is the leak.
    const isUndisposedResource = (name) => {
      if (!name) return false;
      isDisposable(name);
      return resourceCache.get(name) === true;
    };
    // A per-operation receiver of THIS registration (5, 6 above): an `xhr`
    // handed to the registering function as a parameter, or an object built
    // with `new XMLHttpRequest/FileReader/Image` by a statement that runs
    // every time the listener's statement runs — a `const/let/var` in a block
    // enclosing the listener, or an assignment at statement level of the
    // listener's own block. A lazy `if (!xhr) xhr = new …`, `xhr = xhr ||
    // new …` or a construction in another block may re-use an older object
    // (review of #6978, round 2), so it is not proven per operation.
    // `xhr.upload` is judged as `xhr`.
    const blockOf = (idx, floor) => {
      let depth = 0;
      for (let i = idx - 1; i > floor; i--) {
        const ch = content[i];
        if (ch === '}') depth++;
        else if (ch === '{') { if (depth === 0) return i; depth--; }
      }
      return floor;
    };
    const startsStatement = (at, blockOpen) => {
      let i = at - 1;
      while (i > blockOpen && /\s/.test(content[i])) i--;
      if (i <= blockOpen) return true;
      const ch = content[i];
      if (ch === ';' || ch === '{' || ch === '}') return true;
      if (!content.slice(i + 1, at).includes('\n')) return false;
      if (/[=&|?:,(+\-*/<>!%^~[.]/.test(ch)) return false;
      if (/\belse$/.test(content.slice(Math.max(0, i - 4), i + 1))) return false;
      if (ch === ')') {
        const open = matchBackward(content, i);
        if (open < 0 || /\b(?:if|while|for|with)\s*$/.test(content.slice(Math.max(0, open - 8), open))) return false;
      }
      return true;
    };
    const isPerOperation = (fullName, idx) => {
      if (!fullName) return false;
      const name = fullName.replace(/\.upload$/, '');
      const fn = lifetime.enclosingFunction(idx);
      if (fn && !name.includes('.') && /^(?:xhr|[\w$]*(?:Xhr|XHR))$/.test(name) && fn.params.includes(name)) return true;
      const floor = fn ? fn.bodyStart : -1;
      const listenerBlock = blockOf(idx, floor);
      const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(\\b(?:const|let|var)\\s+)?(?<![\\w$.])${n}(?:\\s*:[^=;]+)?\\s*=\\s*new\\s+(?:${SINGLE_USE})\\b`, 'g');
      re.lastIndex = Math.max(0, floor);
      let m;
      while ((m = re.exec(content)) !== null && m.index < idx) {
        const at = m.index + (m[1] ? m[1].length : 0);
        const block = blockOf(at, floor);
        // No loop may start between the construction and the listener and
        // enclose the listener: the object would be built once and listened
        // on per iteration (review of #6978, round 3).
        if (insideLoop(content, m.index, idx, idx)) continue;
        if (m[1]) {
          // A declaration: its block must enclose the listener.
          const close = block > floor ? matchForward(content, block) : content.length;
          if (block <= listenerBlock && close >= idx && startsStatement(m.index, block)) return true;
        } else if (block === listenerBlock && startsStatement(at, block)) return true;
      }
      return false;
    };
    // `const el = document.createElement(…)` in the function that listens on
    // `el` (or at top level, when the listener is): a node this run created.
    const isFreshNode = (name, idx) => {
      if (!name) return false;
      const fn = lifetime.enclosingFunction(idx);
      const scope = content.slice(fn ? fn.bodyStart : 0, idx);
      const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:\\b(?:const|let|var)\\s+|(?<![\\w$.]))${n}\\s*(?::[^=;]+)?=\\s*document\\s*\\.\\s*createElement(?:NS)?\\s*\\(`).test(scope);
    };

    let count = 0;
    const re = /(?:([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\.\s*)?addEventListener\s*\(/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      // `{ signal }` / `{ signal: c.signal }` in THIS call's argument list —
      // scanned to the matching `)` so a `signal` belonging to some later call
      // cannot exempt this one.
      if (/\bsignal\b/.test(this._callArgs(content, re.lastIndex - 1))) continue;
      if (isDisposable(m[1])) continue;
      const lineStart = content.lastIndexOf('\n', m.index) + 1;
      const head = content.slice(lineStart, m.index);
      // Registered a bounded number of times per page load — module top
      // level (a RUM beacon's `window.addEventListener`), a DOMContentLoaded
      // callback, a once-guarded start() — for the life of the page or
      // process. A socket the file opens and never closes still counts
      // wherever it is listened on: its listeners are the symptom of the
      // unclosed resource.
      if (!isUndisposedResource(m[1]) && lifetime.runsBoundedly(m.index)) continue;
      if (isFreshNode(m[1], m.index)) continue;
      if (isPerOperation(m[1], m.index)) continue;
      // A TypeScript method signature (`addEventListener(type: "open",
      // listener: () => void): void;` in an interface) declares, not calls.
      if (!m[1] && /^\s*$/.test(head)) {
        const args = this._callArgs(content, re.lastIndex - 1);
        const after = content.slice(re.lastIndex + args.length + 1, re.lastIndex + args.length + 5);
        if (/^\s*:/.test(after)) continue;
      }
      count++;
    }
    return count;
  }

  /**
   * `(name, fromFile) => boolean`: does any non-test text file other than
   * `fromFile` — a script, a component, a template in any language — name
   * `name`? An export another file calls can run again
   * whenever that file wants (django inlines.js re-runs
   * `DateTimeShortcuts.init()` per added row); one only its own file and the
   * test suite name runs when its own file runs it. Files are read lazily,
   * only for names a listener's lifetime actually depends on.
   */
  _externalReferenceIndex(projectRoot) {
    let sources = null;
    let blind = false;
    const answers = new Map();
    const load = () => {
      sources = [];
      // Fail closed (review of #6978, rounds 2–3): no list of extensions —
      // every template language calls functions too. Every non-test TEXT
      // file is read; a file is binary when its first 8 KB hold a NUL byte,
      // unless it opens with a UTF-16/UTF-32 byte-order mark, which is
      // decoded. The index walks the repo itself rather than the scan's
      // file list: a caller outside this scan's diff or configured paths, in
      // vendor/ or built output, or in a gitignored generated page still
      // runs. Only version-control metadata, installed dependency trees and
      // tool caches are skipped (CALLER_INDEX_SKIP_DIRS). A text file that
      // cannot be read, or one too large to index, means a caller could be
      // hiding — then every export counts as referenced.
      const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { blind = true; return; }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!CALLER_INDEX_SKIP_DIRS.has(entry.name)) walk(full);
            continue;
          }
          if (!entry.isFile()) continue;
          const rel = repoRelative(projectRoot, full).replace(/\\/g, '/');
          if (this._isTestPath(rel)) continue;
          let buf;
          try { buf = fs.readFileSync(full); } catch { blind = true; continue; }
          if (buf.length > CALLER_INDEX_MAX_BYTES) { blind = true; continue; }
          const text = decodeText(buf);
          if (text == null) continue;
          sources.push({ file: full, text: JS_SOURCE_EXTS.includes(path.extname(full)) ? maskSource(text, rel) : text });
        }
      };
      walk(projectRoot);
    };
    return (name, fromFile) => {
      const key = `${name}\0${fromFile}`;
      if (answers.has(key)) return answers.get(key);
      if (!sources) load();
      const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
      const hit = blind || sources.some((s) => s.file !== fromFile && re.test(s.text));
      answers.set(key, hit);
      return hit;
    };
  }


  _runLighthouse(projectRoot, thresholds, result) {
    // Lighthouse requires a running server — check if lighthouse CLI is available
    const { exitCode } = this._exec('npx lighthouse --version 2>/dev/null', { cwd: projectRoot });

    if (exitCode !== 0) {
      result.addCheck('perf:lighthouse', true, {
        message: 'Lighthouse not available — install with "npm i -D lighthouse" for full perf audit',
      });
      return;
    }

    result.addCheck('perf:lighthouse-available', true, {
      message: 'Lighthouse available — run against live URL for full audit',
    });
  }
}

module.exports = PerformanceModule;
