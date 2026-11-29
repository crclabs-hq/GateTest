/**
 * Performance Module - Bundle size, Core Web Vitals, and resource optimization.
 * Enforces performance budgets defined in CLAUDE.md.
 */

const BaseModule = require('./base-module');
const { JS_SOURCE_EXTS } = require('../core/source-extensions');
const { hostedNotCheckedReason } = require('../core/hosted-mode');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { maskSource } = require('../core/source-strip');
const { createLifetimeOracle, createReceiverResolver, kindOfExpr: kindOfExprPublic } = require('../core/listener-lifetime');
const { createLeakEvidence } = require('../core/listener-leak-evidence');
const { matchForward, matchBackward, insideLoop, rawArg } = require('../core/js-functions');
const { writesRootAtEvaluation } = require('../core/pre-paint-guard');
const { createCallerIndex, readProjectTexts } = require('../core/caller-index');
const { isPartialTree } = require('../core/tree-coverage');
const zlib = require('zlib');
const { nextFirstLoad, notCheckedReason } = require('../core/next-build');

// Every `[receiver.]addEventListener(` in `text`: { index, 1: receiver or undefined, end } where `end` is just past the `(`. Anchored on the
// literal `addEventListener(` with the receiver chain read backwards: the optional-group regex it replaces
// (`(?:(ident(?:\.ident)*)\s*\.\s*)?addEventListener\s*\(`) restarted at every position of a long identifier (64 KB took 55 s).
// Same matches, same `index` (the receiver's first character, else the `addEventListener` itself).
const LISTENER_CALL_RE = /addEventListener\s*\(/g;
const IDENT_BODY_CH = /[\w$.]/;
// A worker script: its own global scope, not a page. Read from CODE (comments and strings blanked), plus the leading triple-slash directive.
const WORKER_SCOPE_RE = /(?:\b(?:self|globalThis)\s*\.\s*onconnect\s*=|^[ \t]*onconnect\s*=|\bimportScripts\s*\(|\bDedicatedWorkerGlobalScope\b|\bSharedWorkerGlobalScope\b)/m;
const WORKER_REFERENCE_RE = /^\s*\/\/\/\s*<reference\s+lib=["']webworker["']/m;
function isWorkerScript(masked, raw) { return WORKER_SCOPE_RE.test(masked) || WORKER_REFERENCE_RE.test(raw.slice(0, 1500)); }
function addEventListenerCalls(text) {
  const out = [];
  const re = new RegExp(LISTENER_CALL_RE.source, 'g');
  let floor = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const call = { index: m.index, 1: undefined, end: re.lastIndex };
    let d = m.index;
    while (d > floor && /\s/.test(text[d - 1])) d--;
    if (d > floor && text[d - 1] === '.') {
      let e = d - 1;
      while (e > floor && /\s/.test(text[e - 1])) e--;
      let s = e;
      while (s > floor && IDENT_BODY_CH.test(text[s - 1])) s--;
      const start = chainStart(text.slice(s, e));
      if (start >= 0) { call.index = s + start; call[1] = text.slice(s + start, e); }
    }
    out.push(call);
    floor = re.lastIndex;
  }
  return out;
}
// Offset in `span` (chars of [\w$.]) of the leftmost start of `ident(.ident)*` running to its end, or -1.
function chainStart(span) {
  const segs = span.split('.');
  const valid = (g) => /^[A-Za-z_$]/.test(g);
  let j = segs.length - 1;
  while (j >= 0 && valid(segs[j])) j--;
  let k = j + 1;
  let off = 0;
  if (j >= 0) {
    const partial = segs[j].search(/[A-Za-z_$]/);
    if (partial >= 0) { k = j; off = partial; }
  }
  if (k >= segs.length) return -1;
  let pos = 0;
  for (let i = 0; i < k; i++) pos += segs[i].length + 1;
  return pos + off;
}

// A pre-paint guard is a few lines that set the theme / mode on <html>
// (django admin/js/theme.js is 1.7 KB); a script larger than this is doing
// other work while it blocks the parser.
const PRE_PAINT_GUARD_MAX_BYTES = 4096;

// Share of the runner's per-module timeout (config._moduleTimeoutMs) this module
// may spend before it stops reading files and reports the rest as not checked
// (the pattern of src/modules/cross-file-taint.js). The scan is synchronous, so
// the runner's own timeout race cannot fire while it runs: only the module can
// stop itself. Without a budget (direct calls, tests) it runs unmetered.
const MODULE_BUDGET_SHARE = 0.75;
class PerformanceModule extends BaseModule {
  constructor() {
    super('performance', 'Performance & Web Vitals Analysis');
  }

  _overModuleBudget() {
    return this._budgetAt != null && Date.now() > this._budgetAt;
  }

  /** The files of one scan, in order, stopping at the module budget; the files
   *  it did not yield are counted in `_notAnalysed` for `performance:not-checked`. */
  *_within(files) {
    for (let i = 0; i < files.length; i++) {
      if (this._overModuleBudget()) {
        this._notAnalysed += files.length - i;
        return;
      }
      yield files[i];
    }
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    const budgetMs = config && config._moduleTimeoutMs;
    this._budgetAt = typeof budgetMs === 'number' && budgetMs > 0 ? Date.now() + budgetMs * MODULE_BUDGET_SHARE : null;
    this._notAnalysed = 0;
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

    // Run Lighthouse if available (a browser launch: not started past the budget)
    const lighthouseSkipped = this._overModuleBudget();
    if (!lighthouseSkipped) this._runLighthouse(projectRoot, thresholds, result);

    if (this._notAnalysed > 0 || lighthouseSkipped) {
      result.addCheck('performance:not-checked', true, {
        severity: 'info',
        notChecked: true,
        message: `Performance scan stopped at its time budget (${Math.round((budgetMs * MODULE_BUDGET_SHARE) / 1000)}s of the module's ${Math.round(budgetMs / 1000)}s): ` +
          `${this._notAnalysed} file(s) not analysed${lighthouseSkipped ? '; Lighthouse not run' : ''}. Findings cover only the rest.`,
        notAnalysed: this._notAnalysed,
        lighthouseSkipped,
      });
    }
  }

  // A Next.js app is judged per route from Next's own manifests (src/core/next-build.js), never as one summed bundle;
  // a .next without BUILD_ID is a dev build and gets no size verdict. Returns true when it answered.
  _checkNextBundle(projectRoot, thresholds, perfConfig, result) {
    const next = nextFirstLoad(projectRoot);
    if (next.state === 'none') return false;
    const why = notCheckedReason(next);
    if (next.state === 'dev' || next.routes.length === 0) {
      for (const name of ['perf:bundle-js', 'perf:bundle-css']) {
        result.addCheck(name, true, { severity: 'info', notChecked: true, message: `NOT CHECKED: ${why}` });
      }
      return true;
    }
    if (why) result.addCheck('perf:bundle-partial', true, { severity: 'info', notChecked: true, message: `NOT CHECKED: part of the build: ${why}` });
    const budget = perfConfig.budget || {};
    const judge = (kind, key, limit, label) => {
      const top = next[key];
      const unit = 'gzip';
      const actual = `${(top[kind] / 1024).toFixed(1)}KB ${unit}`;
      const name = `perf:bundle-${kind}`;
      if (top[kind] > limit) {
        result.addCheck(name, false, {
          expected: `<= ${(limit / 1024).toFixed(0)}KB ${unit} first load on the heaviest route`,
          actual,
          message: `${label} first load of the heaviest route (\`${top.route}\`, ${top.router} router) exceeds budget`,
          suggestion: 'Analyze bundle with "npx @next/bundle-analyzer" and split the route with dynamic import()',
        });
      } else {
        result.addCheck(name, true, {
          message: `${label} first load, heaviest route \`${top.route}\`: ${actual} / ${(limit / 1024).toFixed(0)}KB ${unit} (per route, ${next.routes.length} route(s))`,
        });
      }
    };
    judge('js', 'heaviestJs', budget.js || thresholds.maxBundleSizeJs, 'JS');
    judge('css', 'heaviestCss', budget.css || thresholds.maxBundleSizeCss, 'CSS');
    return true;
  }

  _checkBundleSize(projectRoot, thresholds, perfConfig, result) {
    if (this._checkNextBundle(projectRoot, thresholds, perfConfig, result)) return;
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
    for (const file of this._within(htmlFiles)) {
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

  /** See src/core/pre-paint-guard.js. */
  _writesRootAtEvaluation(raw, rel, opts) {
    return writesRootAtEvaluation(raw, rel, opts);
  }

  _checkImageOptimization(projectRoot, result) {
    const imageFiles = this._collectFiles(projectRoot, ['.png', '.jpg', '.jpeg', '.gif', '.bmp']);
    const largeImages = [];

    for (const file of this._within(imageFiles)) {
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
      this._absence(result, this._cfg, 'perf:modern-images', {
        severity: 'warning',
        message: 'No WebP/AVIF images found — using only legacy formats',
        suggestion: 'Convert images to WebP/AVIF with fallbacks for better performance',
      }, 'modern-images');
    }
  }

  _checkLazyLoading(projectRoot, result) {
    const htmlFiles = this._collectFiles(projectRoot, ['.html', '.jsx', '.tsx']);
    for (const file of this._within(htmlFiles)) {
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
    const callerPassesGlobal = this._callerArgIndex(projectRoot);
    const callerRepeats = this._callerRepeatIndex(projectRoot);
    for (const file of this._within(jsFiles)) {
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
      const addCount = (this._isServiceWorker(content) || isWorkerScript(content, raw)) ? 0 : this._leakyListenerCount(content, {
        raw,
        isExternallyReferenced: (name) => isExternallyReferenced(name, file),
        callerPassesGlobal: (fn, n) => callerPassesGlobal(fn, n, file),
        callerRepeats: (fn) => callerRepeats(fn, file),
      });
      const removeCount = (content.match(/removeEventListener\s*\(/g) || []).length;

      if (addCount > 0 && removeCount === 0 && addCount > 2) {
        result.addCheck(`perf:event-cleanup:${relPath}`, false, {
          file: relPath,
          message: `${addCount} addEventListener calls but no removeEventListener — potential memory leak`,
          suggestion: 'Clean up event listeners in cleanup/destroy/unmount handlers',
        });
      }

      // setInterval without clearInterval. ONE rule owns a timer site: the
      // resource-leak module judges every Node-side timer (unref, daemon entry
      // point, request handler) with one definition of "lives for the
      // process". This rule keeps only the browser lifecycle: a timer in code
      // that touches the DOM or React, which must be cleared on unmount.
      const setCount = this._isBrowserCode(content, raw, relPath) ? this._leakyIntervalCount(content) : 0;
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
  // `content` is masked (strings blank), so imports and directives are read
  // from `raw`; DOM globals are read from the masked code.
  _isBrowserCode(content, raw, relPath) {
    return /\b(?:window|document|navigator)\s*\./.test(content)
      || /^\s*(?:import\b[^;\n]*\bfrom\s+|(?:const|let|var)\b[^;\n]*=\s*require\(\s*)['"](?:react|preact|vue|solid-js|svelte)(?:\/[^'"]*)?['"]/m.test(raw)
      || /^\s*['"]use client['"]/m.test(raw)
      || /\.(?:jsx|vue|svelte)$/.test(relPath);
  }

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

    const leak = createLeakEvidence(content, raw, lifetime, ctx.callerRepeats);
    const receivers = createReceiverResolver(content, raw, lifetime, { callerPassesGlobal: ctx.callerPassesGlobal });
    // A Worker built at module level exists once for the page; one built inside
    // a function that can re-run is a new worker (and new listeners) per call.
    const isModuleWorker = (receiver) => {
      const root = String(receiver || '').split('.')[0].replace(/[$]/g, '\\$&');
      const d = root && new RegExp(`(?<![\\w$.])${root}\\s*(?::[^=;]+)?=\\s*(?:await\\s+)?new\\s+(?:Shared)?Worker\\b`).exec(content);
      return Boolean(d) && !lifetime.enclosingFunction(d.index);
    };
    let count = 0;
    let elementCount = 0;
    for (const m of addEventListenerCalls(content)) {
      // `{ signal }` / `{ signal: c.signal }` in THIS call's argument list —
      // scanned to the matching `)` so a `signal` belonging to some later call
      // cannot exempt this one.
      if (/\bsignal\b/.test(this._callArgs(content, m.end - 1))) continue;
      if (isDisposable(m[1])) continue;
      if (isModuleWorker(m[1])) continue;
      // A listener piles up only on a target that OUTLIVES the registering
      // code. A receiver proven to be an element this run was handed or looked
      // up goes with that element; it still adds to the tally of a file that
      // also leaks on a page-lifetime target. An unresolvable receiver counts.
      const expr = receivers.exprBefore(content.indexOf('addEventListener', m.index));
      const onElement = expr !== null && receivers.resolve(expr, m.index) === 'element' && !isUndisposedResource(m[1]);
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
      // The default above is "may run again"; a rule that blocks needs the file to SHOW it (lifecycle or
      // effect callback, repeating-event handler, a function called repeatedly). Page-init is not a leak.
      if (!isUndisposedResource(m[1]) && !leak.hasEvidence(m.index, m[1])) continue;
      // A TypeScript method signature (`addEventListener(type: "open",
      // listener: () => void): void;` in an interface) declares, not calls.
      if (!m[1] && /^\s*$/.test(head)) {
        const args = this._callArgs(content, m.end - 1);
        const after = content.slice(m.end + args.length + 1, m.end + args.length + 5);
        if (/^\s*:/.test(after)) continue;
      }
      if (onElement) elementCount++; else count++;
    }
    return count > 0 ? count + elementCount : 0;
  }

  /**
   * Does any non-test file call this function with a page-lifetime target
   * (`init(document.body)`, `init(window)`) as the argument that becomes its
   * parameter? Then a listener on that parameter is a listener on the page.
   * Reads the same project texts as the caller index; blind or unreadable
   * means it cannot be ruled out, so the answer is yes.
   */
  _callerArgIndex(projectRoot) {
    let texts = null;
    const answers = new Map();
    return (fn, argIndex, fromFile) => {
      const names = [fn.name, fn.declName, fn.methodName].filter(Boolean);
      if (!names.length) return false;
      const key = `${names[0]}\0${argIndex}\0${fromFile}`;
      if (answers.has(key)) return answers.get(key);
      if (!texts) texts = readProjectTexts(projectRoot, (rel) => this._isTestPath(rel), { incomplete: isPartialTree(this._cfg) });
      let hit = texts.blind;
      for (const src of texts.sources) {
        if (hit) break;
        const text = JS_SOURCE_EXTS.includes(path.extname(src.file)) ? maskSource(src.text, src.rel) : src.text;
        for (const name of names) {
          const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
          for (let m = re.exec(text); m && !hit; m = re.exec(text)) {
            const arg = rawArg(text, src.text.length === text.length ? src.text : text, m.index + m[0].length - 1, argIndex);
            if (arg && kindOfExprPublic(arg) === 'global') hit = true;
          }
        }
      }
      answers.set(key, hit);
      return hit;
    };
  }

  /**
   * Does any non-test file call this function from code that itself shows
   * repeating (a turbo:load handler, a Vue `mounted`, a click handler)? Then an
   * exported setup function re-runs and its listeners pile up (django
   * inlines.js, rails ERB layouts). A caller we cannot read is NOT evidence:
   * the oracle default is "may run again", this index only answers "shown to".
   */
  _callerRepeatIndex(projectRoot) {
    let texts = null;
    const answers = new Map();
    return (fn, fromFile) => {
      const names = [fn.name, fn.exportName, fn.declName, fn.methodName].filter(Boolean);
      if (!names.length) return false;
      const key = `${names.join('|')}\0${fromFile}`;
      if (answers.has(key)) return answers.get(key);
      if (!texts) texts = readProjectTexts(projectRoot, (rel) => this._isTestPath(rel), { incomplete: isPartialTree(this._cfg) });
      let hit = false;
      for (const src of texts.sources) {
        if (hit) break;
        if (src.file === fromFile) continue;
        const text = JS_SOURCE_EXTS.includes(path.extname(src.file)) ? maskSource(src.text, src.rel) : src.text;
        const raw = src.text.length === text.length ? src.text : text;
        let evidence = null;
        for (const name of names) {
          const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])(\\s*\\()?`, 'g');
          for (let m = re.exec(text); m && !hit; m = re.exec(text)) {
            evidence = evidence || createLeakEvidence(text, raw, createLifetimeOracle(text, raw, { isExternallyReferenced: () => false }));
            hit = m[1] ? evidence.hasEvidence(m.index) : evidence.referenceRepeats(m.index);
          }
        }
      }
      answers.set(key, hit);
      return hit;
    };
  }

  /** See src/core/caller-index.js. */
  _externalReferenceIndex(projectRoot) {
    return createCallerIndex({ projectRoot, isTestPath: (rel) => this._isTestPath(rel), incomplete: isPartialTree(this._cfg) });
  }

  _runLighthouse(projectRoot, thresholds, result) {
    // Hosted (GT-3.7): `npx lighthouse` resolves inside the PROJECT's node_modules
    // and, failing that, downloads from the registry the project's .npmrc names.
    if (this._isHosted()) {
      result.addCheck('perf:lighthouse:not-checked', false, {
        severity: 'info',
        notChecked: true,
        message: hostedNotCheckedReason('Lighthouse audit', 'npx would resolve it from your repository'),
      });
      return;
    }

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
