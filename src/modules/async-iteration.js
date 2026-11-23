/**
 * Async-Iteration Module — async callbacks in the wrong iterator.
 *
 * JavaScript's array iterators were designed before async/await and
 * they interact with Promises in silently-broken ways. Every team has
 * these bugs. None of the mainstream linters catch the real ones.
 *
 * THE FOUR BUGS:
 *
 *   (1) `.reduce(async (acc, item) => { ... })` — "async reducer"
 *       The accumulator becomes a Promise chain. Every iteration the
 *       callback has to `await acc` to get the previous value. You've
 *       accidentally serialised what looked like a functional pipeline,
 *       and if you *don't* await `acc` your spreads/concats start
 *       returning `{ then: [Function] }` shaped garbage.
 *
 *   (2) `.filter(async x => ...)` — "async filter"
 *       The filter predicate now returns a Promise. Promises are
 *       truthy. Every single item passes the filter. Your 10,000-item
 *       list "works" on small test data because the elements happen to
 *       match anyway. It ships. Production fails silently in ways you
 *       can't trace.
 *
 *   (3) `.some(async x => ...)` / `.every(async x => ...)` — same
 *       shape as filter. `some` returns true on the first item; `every`
 *       returns true for all items. Short-circuit semantics don't
 *       survive contact with Promises.
 *
 *   (4) `.forEach(async x => { await ... })` — "async forEach"
 *       forEach ignores the return values. The developer wrote
 *       `await` inside expecting sequential execution; instead
 *       forEach fires every callback in parallel, doesn't await any
 *       of them, errors get swallowed and ordering is lost. The
 *       outer function returns *before* the inner awaits resolve.
 *
 *   (5) `.map(async x => ...)` without `Promise.all` — "unwrapped map"
 *       map returns an array of Promises. If the caller then does
 *       `for (const r of results) console.log(r)`, they're logging
 *       Promise objects, not values. Warning-level because the "fix"
 *       (wrap in `Promise.all`) is so common that most real map calls
 *       ARE wrapped and we only flag the unwrapped ones.
 *
 * False-positive avoidance:
 *   - `Promise.all(arr.map(async ...))` and `await Promise.all(...)`
 *     — fine, never flag
 *   - `.map(async ...)` whose result is immediately `await`ed as part
 *     of `Promise.all` — fine
 *   - Test/spec/fixture files — downgrade error → warning (real bugs,
 *     but tests intentionally use weird shapes)
 *   - Comments / strings — ignored
 *   - Explicit `// async-iteration-ok` marker on the same or
 *     preceding line — respected
 *
 * Competitors:
 *   - ESLint `no-async-promise-executor` — catches `new Promise(async ...)`
 *     only. Nothing for .reduce/.filter/.some/.every.
 *   - ESLint `no-array-callback-reference` — unrelated.
 *   - `eslint-plugin-unicorn/no-await-in-promise-methods` — narrow
 *     Promise.all/allSettled case only.
 *   - `@typescript-eslint/no-floating-promises` — catches some .forEach
 *     cases but only if strict TypeScript config is on AND result is
 *     not assigned.
 *   - `@typescript-eslint/no-misused-promises` — closest competitor,
 *     but opt-in, narrow, and misses `.reduce` entirely.
 *   - SonarQube — one rule for `forEach`, nothing else.
 *
 * Rules:
 *
 *   error:   `arr.reduce(async ...)` — silent serialisation + Promise
 *            accumulator anti-pattern.
 *            (rule: `async-iteration:async-reduce:<rel>:<line>`)
 *
 *   error:   `arr.filter(async ...)` / `.some(async ...)` /
 *            `.every(async ...)` — Promise is truthy, predicate is
 *            meaningless.
 *            (rule: `async-iteration:async-predicate:<rel>:<line>`)
 *
 *   warning: `arr.forEach(async ...)` — forEach ignores returned
 *            Promises, the enclosing function finishes before the
 *            awaits do.
 *            (rule: `async-iteration:async-foreach:<rel>:<line>`)
 *
 *   warning: `arr.map(async ...)` not wrapped in `Promise.all(...)` —
 *            resulting array is Promises, not values.
 *            (rule: `async-iteration:unwrapped-map:<rel>:<line>`)
 *
 *   warning: a whole child-process / HTTP stream read into memory, then
 *            split on newlines and walked in ONE synchronous step on a
 *            server path (a handler, or reachable from one through the import graph), with no byte cap of 1 MiB or less — a measured
 *            364 ms event-loop stall (Gluecron #7740). Decode per chunk with
 *            `new TextDecoder().decode(chunk, { stream: true })`, carry the
 *            partial line, and yield every ~15 ms, or cap the bytes. The
 *            analysis is `src/core/stream-decode-stall.js`; the producer,
 *            cap and split may sit one call apart (the import graph's
 *            resolution) and an unresolvable cap or callee reads "not checked".
 *            (rule: `async-iteration:stream-decode-stall:<rel>:<line>`)
 *
 * TODO(gluecron): host-neutral — pure JS/TS source scan.
 */

const fs = require('fs');
const { failureDetails } = require('../core/diagnostic');
const { marker } = require('../core/inline-markers');
const { repoRelative } = require('../core/repo-path');
const { collectSourceFiles } = require('../core/import-graph');
const BaseModule = require('./base-module');
const { hasRouteHandler } = require('../core/route-grammar');
const { findStreamDecodeStalls: analyze, serverReachable } = require('../core/stream-decode-stall');
const { isIllustrationPath } = require('../core/scan-scope');

const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);


// `<receiver>.<method>(async <arrow-args> => ` and the `function` form.
// Captures method name so we can route per-rule.
// We match both arrow (`async (x) =>` / `async x =>`) and function
// (`async function`) callbacks.
const METHOD_CALL_RE = /\.\s*(reduce|reduceRight|filter|some|every|forEach|map|flatMap|find|findIndex|findLast|findLastIndex)\s*\(\s*async(?:\s*\(|\s+[A-Za-z_$]|\s+function\b)/g;

// Explicit opt-out marker.
const OK_MARKER_RE = marker('async-iteration-ok', /\basync-iteration-ok\b/);

/**
 * Walk backwards through `before` tracking paren depth. If we pop back
 * through an unclosed `(` whose text immediately prior matches
 * `Promise.(all|allSettled|any|race)`, the call site is inside a
 * Promise combinator and should not be flagged.
 */
function isInsidePromiseCombinator(before) {
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const ch = before[i];
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      if (depth === 0) {
        // Unclosed `(` — check what precedes it.
        const head = before.slice(0, i);
        if (/\bPromise\.(?:all|allSettled|any|race)\s*$/.test(head)) return true;
        return false;
      }
      depth -= 1;
    }
  }
  return false;
}

const REDUCER_LOOKAHEAD_LINES = 200;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Does the async reducer whose call opens at (line `at`, column `open`) await
 * its own accumulator — the first parameter — in its body? Read on the MASKED
 * lines, so `'await acc'` inside a string or a comment does not count.
 * Only a plain identifier first parameter is judged (`async ({ a }, x)` is
 * not), `await acc` / `(await acc)` count, `await check(acc)` does not (the
 * accumulator is handed on, not unwrapped), and a call that never closes is
 * "no": the finding stands.
 */
function awaitsAccumulator(masked, at, open) {
  const text = [masked[at].slice(open), ...masked.slice(at + 1, at + 1 + REDUCER_LOOKAHEAD_LINES)].join('\n');
  let depth = 0;
  let close = -1;
  for (let k = 0; k < text.length; k += 1) {
    if (text[k] === '(') depth += 1;
    else if (text[k] === ')' && --depth === 0) { close = k; break; }
  }
  if (close === -1) return false;
  const callback = text.slice(1, close);
  const head = /^\s*async\s*(?:function\s*[\w$]*\s*)?\(\s*([A-Za-z_$][\w$]*)\s*[,)]/.exec(callback)
    || /^\s*async\s+([A-Za-z_$][\w$]*)\s*=>/.exec(callback);
  if (!head) return false;
  const body = callback.slice(head[0].length);
  return new RegExp(`(?<![\\w$.])await\\s*\\(?\\s*${esc(head[1])}(?![\\w$])`).test(body);
}

class AsyncIterationModule extends BaseModule {
  constructor() {
    super(
      'asyncIteration',
      'Async-iteration detector — async callbacks handed to .reduce/.filter/.some/.every/.forEach/.map where Promise semantics silently break the iterator',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    this._root = projectRoot;
    this._reach = null;
    this._fileSet = null;
    const files = this._findFiles(projectRoot);

    if (files.length === 0) {
      result.addCheck('async-iteration:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('async-iteration:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s) for async-iterator misuse`,
    });

    let issues = 0;
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('async-iteration:summary', true, {
      severity: 'info',
      message: `Async-iteration scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  // KI #104: the shared walk replaces a private readdir copy so `--diff` /
  // `--pr` scans only touch changed files. `.terraform` is the one exclude
  // not in the shared defaults.
  _findFiles(projectRoot) {
    return this._collectFiles(projectRoot, [...SOURCE_EXTS], ['.terraform']);
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    const isTestFile = this._isTestPath(rel);
    const lines = content.split(/\r?\n/);
    // Every pattern is matched on the masked line (BaseModule._maskedLines:
    // strings, regexes and comments blanked, offsets kept) — a
    // `.forEach(async` inside a doc string, a template a generator writes to
    // disk, or a block comment that opened lines earlier is data, not a call.
    const masked = this._maskedLines(content);
    let issues = this._scanStreamStalls(file, rel, content, masked, result);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];      // raw: the opt-out marker lives in a comment
      const code = masked[i] || '';
      if (!code.trim()) continue;

      // Per-file and per-line opt-out.
      if (OK_MARKER_RE.test(line)) continue;
      const prev = i > 0 ? lines[i - 1] : '';
      if (OK_MARKER_RE.test(prev)) continue;

      METHOD_CALL_RE.lastIndex = 0;
      let m;
      while ((m = METHOD_CALL_RE.exec(code)) !== null) {
        const method = m[1];

        // For `.map` / `.flatMap`, only flag when NOT inside Promise.all(...)
        // on the same line or the immediately preceding line.
        if (method === 'map' || method === 'flatMap') {
          const before = code.slice(0, m.index);

          // Accept `Promise.all(...)` / `Promise.allSettled(...)` / etc.
          // wrapping the .map call. Walk back through paren depth to
          // find an unclosed `(` preceded by Promise.<combinator>.
          if (isInsidePromiseCombinator(before)) continue;
          // Also check multi-line: preceding line may end with
          // `await Promise.all(` and the .map is on a fresh line.
          const prevLine = i > 0 ? masked[i - 1] : '';
          if (/\bPromise\.(?:all|allSettled|any|race)\s*\(\s*$/.test(prevLine.trim() ? prevLine : '')) {
            if (/^\s*(?:[a-zA-Z_$][\w$]*)?\s*$/.test(before)) continue;
          }

          // Accept immediate `await` context on map returning a short
          // chain `.map(...).then(...)` or `.map(...).catch(...)` —
          // those are explicit promise consumers.
          const after = code.slice(m.index);
          // Look ahead to end of call: if the matching close-paren is
          // followed by `.then(` or `.catch(` or `.finally(`, treat
          // as explicit async consumer.
          if (/\)\s*\.(?:then|catch|finally)\s*\(/.test(after)) continue;

          issues += this._flag(result, `async-iteration:unwrapped-map:${rel}:${i + 1}`, {
            severity: isTestFile ? 'info' : 'warning',
            file: rel,
            line: i + 1,
            method,
            message: `${rel}:${i + 1} \`.${method}(async ...)\` not wrapped in \`Promise.all(...)\` — the resulting array is an array of Promises, not values`,
            suggestion: 'Wrap in `await Promise.all(arr.map(async x => ...))` to collect the resolved values, or use a plain `for...of` if you need sequential execution with awaits.',
          });
          continue;
        }

        if (method === 'reduce' || method === 'reduceRight') {
          // A reducer that awaits its accumulator on every step is the
          // sequential idiom, not the defect this rule names (nest
          // integration/microservices: `.reduce(async (a, b) => (await a) && b)`).
          if (awaitsAccumulator(masked, i, m.index + m[0].indexOf('('))) continue;
          issues += this._flag(result, `async-iteration:async-reduce:${rel}:${i + 1}`, {
            severity: isTestFile ? 'warning' : 'error',
            file: rel,
            line: i + 1,
            method,
            message: `${rel}:${i + 1} \`.${method}(async ...)\` — the accumulator becomes a Promise chain; iterations silently serialise and \`await acc\` is required every step`,
            suggestion: 'Replace with a `for...of` loop collecting into a local variable, or precompute an array of resolved values with `await Promise.all(arr.map(...))` and then `.reduce(...)` synchronously.',
          });
          continue;
        }

        if (method === 'filter' || method === 'some' || method === 'every' || method === 'find' || method === 'findIndex' || method === 'findLast' || method === 'findLastIndex') {
          issues += this._flag(result, `async-iteration:async-predicate:${rel}:${i + 1}`, {
            severity: isTestFile ? 'warning' : 'error',
            file: rel,
            line: i + 1,
            method,
            message: `${rel}:${i + 1} \`.${method}(async ...)\` — Promise is always truthy, so \`${method}\` returns a meaningless result (every item passes / first item matches)`,
            suggestion: 'Resolve the predicate first with `Promise.all`, then filter/test synchronously: `const results = await Promise.all(arr.map(async x => check(x))); arr.filter((_, i) => results[i]);`',
          });
          continue;
        }

        if (method === 'forEach') {
          issues += this._flag(result, `async-iteration:async-foreach:${rel}:${i + 1}`, {
            severity: isTestFile ? 'info' : 'warning',
            file: rel,
            line: i + 1,
            method,
            message: `${rel}:${i + 1} \`.forEach(async ...)\` — forEach doesn't await returned Promises; the enclosing function returns before the inner awaits resolve and errors are swallowed`,
            suggestion: 'For sequential execution use `for (const x of arr) { await ... }`. For parallel use `await Promise.all(arr.map(async x => ...))`.',
          });
        }
      }
    }

    return issues;
  }

  // A server request path: not a test, illustration, script or CLI, and a
  // handler file or reachable from one through the shared import graph
  // (route grammar: src/core/route-grammar.js, test path: test-paths.js,
  // graph: import-graph.js). Throws when reachability cannot be computed.
  _isServerPath(rel, file, content) {
    if (this._isTestPath(rel) || isIllustrationPath(rel)) return false;
    if (/(?:^|\/)(?:bin|scripts?|cli|tools?|tasks|migrations?|seeds?|e2e|benchmarks?)\//.test(rel)) return false;
    if (/^#!|\bprocess\.argv\b|require\.main\s*===\s*module|import\.meta\.main/m.test(content)) return false;
    if (hasRouteHandler(content)) return true;
    if (!this._reach) this._reach = serverReachable(this._fileSet, this._root);
    if (this._reach.seen.has(file)) return true;
    return this._reach.unknownLoads ? 'unknown' : false;
  }

  // One file's analysis, fenced: a throw here must never close the customer's
  // gate, so the file reads "not checked" and the scan carries on.
  _scanStreamStalls(file, rel, content, masked, result) {
    if (!/Buffer\s*\.\s*concat|\.text\s*\(|\bmaxBuffer\b|\+=\s*[\w$.]+\.(?:decode|toString)\s*\(/.test(content)) return 0;
    try {
      return this._analyzeStreamStalls(file, rel, content, masked, result);
    } catch (err) {
      result.addCheck(`async-iteration:stream-decode-stall-not-checked:${rel}`, true, {
        severity: 'info', file: rel,
        ...failureDetails(`${rel} stream-decode-stall analysis could not run — not checked.`, err),
      });
      return 0;
    }
  }

  _analyzeStreamStalls(file, rel, content, masked, result) {
    if (!this._fileSet) this._fileSet = new Set(collectSourceFiles(this._root));
    const fileSet = this._fileSet;
    const serverPath = this._isServerPath(rel, file, content);
    if (!serverPath) return 0;
    const m = masked.join('\n');
    const reads = new Map();
    const read = (f) => {
      if (!reads.has(f)) { try { reads.set(f, fs.readFileSync(f, 'utf-8')); } catch { reads.set(f, null); } }
      return reads.get(f);
    };
    const { hits, notChecked } = (this._analyzer || analyze)({
      m, raw: content, file, fileSet, read,
      mask: (raw, f) => this._maskedLines(raw, repoRelative(this._root, f)).join('\n'),
      lineOf: (idx) => m.slice(0, idx).split(/\r?\n/).length,
    });
    for (const line of notChecked) {
      result.addCheck(`async-iteration:stream-decode-stall-not-checked:${rel}:${line}`, true, {
        severity: 'info', file: rel, line: Number(line),
        message: `${rel}:${line} a whole stream is read and split, but the byte cap or the callee could not be resolved — not checked`,
      });
    }
    let n = 0;
    if (serverPath === 'unknown') {
      // Not reachable by any edge the graph can name, but a reached file loads
      // something by a computed specifier: this file might be on a request path.
      for (const h of hits) {
        result.addCheck(`async-iteration:stream-decode-stall-not-checked:${rel}:${h.line}`, true, {
          severity: 'info', file: rel, line: h.line,
          message: `${rel}:${h.line} a whole stream is read and split, but whether this file serves a request could not be decided (a handler loads modules by a computed specifier) — not checked`,
        });
      }
      return 0;
    }
    for (const h of hits) {
      n += this._flag(result, `async-iteration:stream-decode-stall:${rel}:${h.line}`, {
        severity: 'warning', file: rel, line: h.line,
        message: `${rel}:${h.line} \`${h.source}\` (line ${h.sourceLine}) is split on newlines${h.via ? ` inside \`${h.via}\`` : ''} and walked in one synchronous step with no byte cap of 1 MiB or less — on a server path tens of MiB stall every request`,
        suggestion: 'Decode per chunk with `new TextDecoder().decode(chunk, { stream: true })`, carry the partial line, and yield (`await new Promise((r) => setTimeout(r, 0))`) every ~15 ms; or cap the bytes read.',
      });
    }
    return n;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = AsyncIterationModule;
