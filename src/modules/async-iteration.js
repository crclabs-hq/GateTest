/**
 * Async-Iteration Module — async callbacks in the wrong iterator.
 *
 * Rules:
 *   error:   `async-iteration:async-reduce:<rel>:<line>` — `.reduce(async ...)`
 *            without awaiting the accumulator turns it into a Promise chain.
 *   error:   `async-iteration:async-predicate:<rel>:<line>` — `.filter`/`.some`/
 *            `.every`/`.find*` with an async callback (Promise is always truthy).
 *   warning: `async-iteration:async-foreach:<rel>:<line>` — `.forEach(async ...)`
 *            ignores returned Promises (exempts known async cursors/streams/iterables).
 *   warning: `async-iteration:unwrapped-map:<rel>:<line>` — `.map`/`.flatMap(async ...)`
 *            not wrapped in `Promise.all(...)` / `.then(...)`.
 *   warning: `async-iteration:stream-decode-stall:<rel>:<line>` — whole stream
 *            buffered and newline-split in one synchronous step on a server path
 *            without a <= 1 MiB byte cap (`src/core/stream-decode-stall.js`).
 *
 * False-positive avoidance:
 *   - `Promise.all(arr.map(async ...))`, awaited streams/cursors/AsyncIterables,
 *     comments/strings (masked), test-path severity downgrade, and `// async-iteration-ok`.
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

const ASYNC_ITERABLE_RE = /\b(?:Bluebird|AveAzul|scramjet|AsyncArray|AsyncIterable|FSAsyncIterable|swear)\b|(?<![.\w$])\$\$\s*\(|\belement\s*\.\s*all\s*\(|\.(?:where|chatType)\s*\(/;
const NON_ARRAY_RECEIVER_RE = /['"`]\s*$/;
const ASYNC_CHAIN_METHODS = new Set(['toArray', 'mapSeries', 'tap', 'first', 'get', 'use', 'command', 'read']);
const SYNC_ARRAY_METHODS = new Set(['split', 'map', 'filter', 'slice', 'concat', 'flat', 'flatMap', 'reverse', 'toArray', 'readdir', 'readFile', 'readdirSync']);
const MONGO_CURSOR_MODS = new Set(['sort', 'limit', 'skip', 'project', 'batchSize', 'hint', 'maxTimeMS', 'collation', 'readPref']);
const ASYNC_FACTORY_CALLS = new Set(['createReadStream', 'opendir', 'createInterface', 'aggregate', 'cursor', 'watch', 'listCollections', 'listDatabases', 'listIndexes', 'pipe']);
const STREAM_FROM_ROOTS = new Set(['Readable', 'Transform', 'PassThrough']);
const MONGO_ROOT_RE = /^(?:db|coll?(?:ection)?|mongo\w*|bucket)$/i;
const ASYNC_RECEIVER_SUFFIX_RE = /(?:cursor|stream|readable|observable|asyncIterable|asyncIterator|asyncGenerator)$/i;
const CONTINUATION_END_RE = /(?:(?<!\+)\+|(?<!-)-|[.,(:?[=*/%&|^!~<>]|=>|\b(?:await|new|else|do|try|case|in|of))$/;
const CONTINUATION_START_RE = /^(?:\?\.|[.)\]}])/;

function findCloseParen(text, start) {
  for (let k = start, d = 0; k < text.length; k += 1) {
    if (text[k] === '(') d += 1;
    else if (text[k] === ')' && --d === 0) return k;
  }
  return -1;
}

function extractStatementHead(masked, lineIdx, matchIdx) {
  const raw = [...masked.slice(Math.max(0, lineIdx - 10), lineIdx), masked[lineIdx].slice(0, matchIdx)];
  let depth = 0;
  const scan = (s) => {
    for (let k = s.length - 1; k >= 0; k -= 1) {
      if (s[k] === ')' || s[k] === ']' || s[k] === '}') depth += 1;
      else if (s[k] === '(' || s[k] === '[' || s[k] === '{') depth -= 1;
    }
  };
  let first = raw.length - 1;
  let firstTrim = raw[first].trim();
  scan(raw[first]);
  for (let i = raw.length - 2; i >= 0 && depth >= 0; i -= 1) {
    const tr = raw[i].trim();
    if (!tr) continue;
    if (tr.endsWith(';') && depth === 0) break;
    if (!(depth > 0 || !firstTrim || CONTINUATION_START_RE.test(firstTrim) || CONTINUATION_END_RE.test(tr))) break;
    first = i;
    firstTrim = tr;
    scan(raw[i]);
  }
  const joined = raw.slice(first).join('\n');
  for (let k = joined.length - 1, d = 0; k >= 0; k -= 1) {
    const ch = joined[k];
    if (ch === ')' || ch === ']' || ch === '}') {
      if (ch === '}' && d === 0 && joined.slice(k + 1).trim() && !/^(?:\?\.|\.)/.test(joined.slice(k + 1).trim())) return joined.slice(k + 1);
      d += 1;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      if (d === 0) return joined.slice(k + 1);
      d -= 1;
    } else if (ch === ';' && d === 0) return joined.slice(k + 1);
  }
  return joined;
}

function parseReceiverChain(head) {
  let top = '';
  for (let i = 0, d = 0; i < head.length; i += 1) {
    const ch = head[i];
    if (ch === '(' || ch === '[') { if (d === 0) top += ch; d += 1; }
    else if (ch === ')' || ch === ']') { if (d === 1) top += ch; d = Math.max(0, d - 1); }
    else if (d === 0) top += ch;
  }
  top = top.trim();
  const segments = [];
  let i = top.length - 1;
  while (i >= 0) {
    while (i >= 0 && /\s/.test(top[i])) i -= 1;
    const called = i >= 1 && top[i] === ')' && top[i - 1] === '(';
    if (called) { i -= 2; while (i >= 0 && /\s/.test(top[i])) i -= 1; }
    const end = i + 1;
    while (i >= 0 && /[\w$]/.test(top[i])) i -= 1;
    const name = top.slice(i + 1, end);
    if (!name || !/^[A-Za-z_$]/.test(name)) return null;
    segments.push({ name, called });
    while (i >= 0 && /\s/.test(top[i])) i -= 1;
    if (i >= 0 && top[i] === '.') { i -= top[i - 1] === '?' ? 2 : 1; continue; }
    break;
  }
  if (!segments.length) return null;
  segments.reverse();
  let pre = top.slice(0, i + 1).trimEnd();
  if (pre.endsWith('new') && (pre.length === 3 || !/[\w$.]/.test(pre[pre.length - 4]))) pre = pre.slice(0, -3).trimEnd();
  const awaited = pre.endsWith('await') && (pre.length === 5 || !/[\w$.]/.test(pre[pre.length - 6]));
  return { segments, awaited };
}

function isAsyncForeachChain(head) {
  const parsed = parseReceiverChain(head);
  if (!parsed) return false;
  const { segments, awaited } = parsed;
  const last = segments[segments.length - 1];
  if (last.called && SYNC_ARRAY_METHODS.has(last.name)) return false;
  let idx = segments.length - 1;
  while (idx >= 0 && segments[idx].called && MONGO_CURSOR_MODS.has(segments[idx].name)) idx -= 1;
  if (idx >= 0 && segments[idx].called && (segments[idx].name === 'cursor' || segments[idx].name === 'aggregate') && (idx >= 1 || awaited)) return true;
  if (!awaited) return false;
  if (ASYNC_RECEIVER_SUFFIX_RE.test(last.name) || (last.called && ASYNC_FACTORY_CALLS.has(last.name))) return true;
  if (segments.length >= 2 && last.called && last.name === 'from' && STREAM_FROM_ROOTS.has(segments[segments.length - 2].name)) return true;
  if (segments.some((s, k) => s.name === 'fsPromises' || (s.name === 'fs' && segments[k + 1] && segments[k + 1].name === 'promises'))) return true;
  return idx >= 1 && segments[idx].called && segments[idx].name === 'find' && segments.slice(0, idx).some((s) => MONGO_ROOT_RE.test(s.name));
}

function hasAsyncChainedTail(masked, lineIdx, openCol) {
  if (openCol === -1) return false;
  const text = [masked[lineIdx].slice(openCol), ...masked.slice(lineIdx + 1, lineIdx + REDUCER_LOOKAHEAD_LINES)].join('\n');
  let pos = findCloseParen(text, 0);
  if (pos === -1) return false;
  pos += 1;
  while (pos < text.length) {
    const m = /^\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(text.slice(pos));
    if (!m) return false;
    if (ASYNC_CHAIN_METHODS.has(m[1])) return true;
    const close = findCloseParen(text, pos + m[0].length - 1);
    if (close === -1) return false;
    pos = close + 1;
  }
  return false;
}

function isAsyncCapableIterator(masked, lineIdx, matchIdx, method, fileHasAsyncIterable) {
  if (NON_ARRAY_RECEIVER_RE.test(masked[lineIdx].slice(0, matchIdx))) return true;
  const head = extractStatementHead(masked, lineIdx, matchIdx);
  if (ASYNC_ITERABLE_RE.test(head)) return true;
  if (method === 'forEach' && isAsyncForeachChain(head)) return true;
  if (fileHasAsyncIterable && /\.(?:dirents|subdirs|files)\s*\(/.test(head)) return true;
  return hasAsyncChainedTail(masked, lineIdx, masked[lineIdx].indexOf('(', matchIdx));
}

function awaitsAccumulator(masked, at, open) {
  const text = [masked[at].slice(open), ...masked.slice(at + 1, at + 1 + REDUCER_LOOKAHEAD_LINES)].join('\n');
  const close = findCloseParen(text, 0);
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
    const fileHasAsyncIterable = /\b(?:FS)?AsyncIterable\b|\bAsyncArray\b/.test(content);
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
          if (isAsyncCapableIterator(masked, i, m.index, method, fileHasAsyncIterable)) continue;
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
          if (isAsyncCapableIterator(masked, i, m.index, method, fileHasAsyncIterable)) continue;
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
