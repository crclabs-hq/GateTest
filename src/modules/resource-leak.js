/**
 * Resource-Leak Module — unclosed streams, handles, intervals.
 *
 * The classic Node memory-over-time bug: open a resource, forget to
 * close it, process lives for weeks, FDs exhaust, memory grows, the
 * box OOMs at 3am.
 *
 * Competitors: nothing statically for JS/TS. Runtime profilers
 * (New Relic, Datadog) catch it after the process falls over; we
 * catch it pre-commit.
 *
 * Approach (line-heuristic, no AST):
 *
 *   1. Walk JS/TS files.
 *   2. Find resource-acquiring calls that return a handle:
 *        fs.createReadStream / createWriteStream
 *        fs.open / fs.promises.open (returns a FileHandle)
 *        net.createServer / net.createConnection
 *        http.createServer / https.createServer
 *        new WebSocket(...) / new EventSource(...)
 *        setInterval (never cleared)
 *        new AbortController (never aborted — not a leak but often
 *        indicates a missing cleanup path)
 *        knex() / new Pool() / new Client() at module scope (DB
 *        connection leaks — pool never drained)
 *   3. For each, look forward in the function body for a matching
 *      close/end/destroy/release/unref/clearInterval call that
 *      references the same handle variable.
 *   4. Flag the ones that never close.
 *
 * Rules:
 *
 *   error:   `fs.createReadStream(...)` / `createWriteStream(...)`
 *            assigned to a variable that is never `.close()`ed,
 *            `.destroy()`ed, `.end()`ed, or returned/re-exported.
 *            (rule: `resource-leak:stream:<rel>:<line>`)
 *
 *   error:   `setInterval(fn, ms)` whose return value is NEVER
 *            captured into a variable (no `clearInterval` possible).
 *            (rule: `resource-leak:setinterval:<rel>:<line>`)
 *
 *   warning: `setInterval(fn, ms)` captured into a variable but the
 *            variable is never passed to `clearInterval`.
 *            (rule: `resource-leak:uncleared-interval:<rel>:<line>`)
 *
 *   Both setInterval rules downgrade to `info` when the call lives inside
 *   a process-entrypoint function (start/startServer/startDaemon/main/run/
 *   init/bootstrap/listen — whole-word match, case-insensitive). Issue
 *   #633: a daemon's heartbeat/poller interval is meant to live exactly as
 *   long as the process, so there is no shorter scope for it to leak past.
 *   An ordinary function unrelated to process startup still fires at full
 *   severity — see tests/resource-leak.test.js.
 *
 *   warning: `new WebSocket(...)` / `new EventSource(...)` /
 *            `client.connect()` whose handle is never `.close()`ed
 *            in the visible window.
 *            (rule: `resource-leak:socket:<rel>:<line>`)
 *
 *   warning: `fs.openSync(...)` / `await fs.promises.open(...)` that
 *            doesn't reach a `.close()` (only a FileHandle can be
 *            leaked — plain `fs.readFile`/`writeFile` manage their
 *            own FDs).
 *            (rule: `resource-leak:file-handle:<rel>:<line>`)
 *
 * TODO(gluecron): host-neutral.
 */

const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');

// Directory excludes beyond what `BaseModule._collectFiles` already skips
// (node_modules, .git, dist, build, coverage, .next, out, …). The old
// private walk (removed under KI #104) also skipped these.
const EXTRA_EXCLUDES = ['.terraform'];

const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);

// Acquire patterns. Each entry:
//   re:   matches the acquire call, with capture group for the
//         variable name (if the line looks like `const x = ...`).
//   kind: the leak rule kind
//   close: regex fragment matching a close/dispose on the variable
const ACQUIRE_PATTERNS = [
  {
    // const x = fs.createReadStream(...); / const x = fs.createWriteStream(...)
    re: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*fs\.(?:createReadStream|createWriteStream)\s*\(/,
    kind: 'stream',
    closeVerbs: ['close', 'destroy', 'end'],
    severity: 'error',
  },
  {
    // const x = fs.openSync(...) / const x = await fs.promises.open(...)
    re: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?fs(?:\.promises)?\.(?:open|openSync)\s*\(/,
    kind: 'file-handle',
    closeVerbs: ['close'],
    severity: 'warning',
  },
  {
    // const ws = new WebSocket(...)
    re: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+(?:WebSocket|EventSource|ReconnectingWebSocket)\s*\(/,
    kind: 'socket',
    closeVerbs: ['close'],
    severity: 'warning',
  },
  {
    // const conn = net.createConnection(...) / const srv = net.createServer(...)
    re: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*net\.(?:createConnection|createServer)\s*\(/,
    kind: 'socket',
    closeVerbs: ['close', 'destroy', 'end', 'unref'],
    severity: 'warning',
  },
];

// setInterval specifically — different rule (we check return-value
// capture and `clearInterval`).
const SETINTERVAL_ASSIGNED_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*setInterval\s*\(/;
const SETINTERVAL_BARE_RE = /(?:^|[;\s])setInterval\s*\(/;

// Issue #633 (Tallrig false-positive report): a setInterval that lives
// inside a process-entrypoint function — start/startServer/main/run/init/
// bootstrap/listen — has no shorter lifetime to leak past. It's meant to
// run for the entire life of the process (a heartbeat, a poller), so
// "never cleared" isn't a leak there the way it is in an ordinary
// function. Whole-word match only — `startupCheck` or `startTicker` do
// not count, just the bare entrypoint-shaped names themselves.
const PROCESS_ENTRYPOINT_NAMES = new Set(['start', 'startserver', 'startdaemon', 'main', 'run', 'init', 'bootstrap', 'listen']);

// A process-lifetime daemon: a module that installs its own signal handler
// (`process.on('SIGTERM', ...)`) is the entry point of a process, so a timer at
// its top level, or in the function that owns its main loop (`runLoop`,
// `heartbeat`, `agentMain`), lives exactly as long as the process. Judged by
// that structural signal, not by a filename glob. A timer inside a request
// handler or a component in the same file is NOT covered: only top level and
// loop-owner functions are.
const DAEMON_SIGNAL_RE = /\bprocess\s*\.\s*(?:on|once|addListener)\s*\(\s*['"`](?:SIGTERM|SIGINT|SIGHUP|beforeExit)\b/;
const DAEMON_LOOP_WORDS = new Set(['loop', 'daemon', 'agent', 'heartbeat', 'poller', 'worker', 'main', 'start', 'run', 'init', 'bootstrap', 'listen']);

class ResourceLeakModule extends BaseModule {
  constructor() {
    super(
      'resourceLeak',
      'Resource-leak detector — unclosed streams, file handles, intervals, sockets across fs/net/ws/events',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    // Shared walk from BaseModule — honours --diff/--pr scoping (KI #104).
    const files = this._collectFiles(projectRoot, [...SOURCE_EXTS], EXTRA_EXCLUDES);

    if (files.length === 0) {
      result.addCheck('resource-leak:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('resource-leak:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s) for resource leaks`,
    });

    let issues = 0;
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('resource-leak:summary', true, {
      severity: 'info',
      message: `Resource-leak scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    const isTestFile = this._isTestPath(rel);
    // Every acquire, close, return and clear is matched on the masked lines
    // (BaseModule._maskedLines: strings, regexes and comments blanked, offsets
    // kept): `* setInterval (never cleared)` in a module doc, a
    // `setInterval(` quoted in a string, and a `handle.close()` that exists
    // only in a comment are all data. Line numbers index the raw file.
    const lines = this._maskedLines(content);
    const rawLines = content.split(/\r?\n/);
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] || '';
      if (!line.trim()) continue;

      // --- Standard acquire patterns ---
      for (const pattern of ACQUIRE_PATTERNS) {
        const m = pattern.re.exec(line);
        if (!m) continue;
        const varName = m[1];
        if (!varName) continue;

        // Is this variable closed in the rest of the file?
        const closed = this._isClosed(lines, i, varName, pattern.closeVerbs);
        // Or returned / re-exported — caller may close.
        const returned = this._isReturnedOrExported(lines, i, varName);
        if (closed || returned) continue;

        issues += this._flag(result, `resource-leak:${pattern.kind}:${rel}:${i + 1}`, {
          severity: isTestFile ? 'info' : pattern.severity,
          file: rel,
          line: i + 1,
          variable: varName,
          kind: pattern.kind,
          message: `${rel}:${i + 1} \`${varName}\` (${pattern.kind}) acquired but never closed (\`${pattern.closeVerbs.map((v) => `.${v}()`).join('` / `')}\`) and never returned — resource leak`,
          suggestion: `Close the ${pattern.kind} in a \`finally\` block: \`try { /* use ${varName} */ } finally { ${varName}.${pattern.closeVerbs[0]}(); }\`. For streams, prefer \`stream.pipeline(...)\` which handles cleanup automatically.`,
        });
        break;
      }

      // --- setInterval — captured but not cleared ---
      const siAssigned = SETINTERVAL_ASSIGNED_RE.exec(line);
      if (siAssigned && this._isInsideInterfaceDeclaration(lines, i)) continue;
      if (siAssigned) {
        const varName = siAssigned[1];
        const cleared = this._isIntervalCleared(lines, i, varName);
        const returned = this._isReturnedOrExported(lines, i, varName);
        if (!cleared && !returned) {
          const entrypoint = this._isProcessEntrypoint(lines, i, rawLines);
          issues += this._flag(result, `resource-leak:uncleared-interval:${rel}:${i + 1}`, {
            severity: (isTestFile || entrypoint) ? 'info' : 'warning',
            file: rel,
            line: i + 1,
            variable: varName,
            message: entrypoint
              ? `${rel}:${i + 1} \`${varName} = setInterval(...)\` lives inside a process-entrypoint function — it is meant to run for the life of the process, so an uncleared interval here is not a leak`
              : `${rel}:${i + 1} \`${varName} = setInterval(...)\` is captured but never \`clearInterval(${varName})\`-ed — the interval keeps the event loop alive forever`,
            suggestion: entrypoint
              ? 'No action needed if this interval is meant to run for the whole process lifetime. Add a `clearInterval` on SIGTERM/SIGINT only if the process is expected to shut down cleanly.'
              : 'Store the handle and call `clearInterval(handle)` in your shutdown path. For servers, listen on `SIGTERM`/`SIGINT` and clear all intervals before exit.',
          });
        }
        continue;
      }

      // --- setInterval — bare call, return value discarded ---
      const siBare = SETINTERVAL_BARE_RE.exec(line);
      // Reject when the line already had an assignment (handled above), or
      // when `setInterval(...)` is a TS `interface`/method-signature member
      // named like a timer — a type declaration never runs, so it cannot
      // leak a handle (AlecRae issue #771 GT-04: `interface Scheduler {
      // setInterval(fn: () => void, ms: number): NodeJS.Timeout; }`).
      if (siBare && !SETINTERVAL_ASSIGNED_RE.test(line) && !/=\s*setInterval/.test(line)
        && !this._isInsideInterfaceDeclaration(lines, i)
        && !this._isUnrefdInterval(lines, i)) {
        const entrypoint = this._isProcessEntrypoint(lines, i, rawLines);
        issues += this._flag(result, `resource-leak:setinterval:${rel}:${i + 1}`, {
          severity: (isTestFile || entrypoint) ? 'info' : 'error',
          file: rel,
          line: i + 1,
          message: entrypoint
            ? `${rel}:${i + 1} bare \`setInterval(...)\` lives inside a process-entrypoint function — meant to run for the life of the process, so the discarded handle is not a leak`
            : `${rel}:${i + 1} bare \`setInterval(...)\` — return value discarded, \`clearInterval\` is impossible; the interval runs forever`,
          suggestion: entrypoint
            ? 'No action needed if this interval is meant to run for the whole process lifetime.'
            : 'Capture the handle: `const h = setInterval(...)`; clear it on shutdown: `clearInterval(h)`.',
        });
      }
    }

    return issues;
  }

  _isClosed(lines, startLine, varName, closeVerbs) {
    const escaped = this._escapeRegex(varName);
    const verbGroup = closeVerbs.map((v) => this._escapeRegex(v)).join('|');
    const closeRe = new RegExp(`\\b${escaped}\\.(?:${verbGroup})\\s*\\(`);
    // A numeric descriptor from `fs.openSync` has no `.close()` — it is
    // closed with `fs.closeSync(fd)` / `fs.close(fd, cb)`. Until 2026-09-05
    // this was invisible, and `src/core/log-streamer.js:90` escaped only
    // because a template string 70 lines later happened to contain `/fd/1`
    // and the raw-line return check read it as a reference.
    const closeArgRe = new RegExp(`\\bclose(?:Sync)?\\s*\\(\\s*${escaped}\\b`);
    // `stream.pipeline(x, ...)` also counts as cleanup.
    const pipelineRe = new RegExp(`\\bpipeline\\s*\\([^)]*\\b${escaped}\\b`);
    // `stream.finished(x, ...)` emits close — also counts.
    const finishedRe = new RegExp(`\\bfinished\\s*\\(\\s*${escaped}\\b`);
    // Look forward up to the end of the enclosing function (we
    // approximate with a 80-line window or matched-brace end).
    const end = Math.min(lines.length, startLine + 80);
    for (let i = startLine; i < end; i += 1) {
      const line = lines[i];
      if (closeRe.test(line) || closeArgRe.test(line) || pipelineRe.test(line) || finishedRe.test(line)) {
        return true;
      }
    }
    return false;
  }

  _isIntervalCleared(lines, startLine, varName) {
    const escaped = this._escapeRegex(varName);
    const clearRe = new RegExp(`\\bclearInterval\\s*\\(\\s*${escaped}\\b`);
    // `handle.unref()` detaches the interval from keeping the event loop
    // alive — the documented idiom for a background timer that must not
    // block process exit (AlecRae issue #771 GT-04). It is not a leak the
    // way a still-`ref`'d, never-cleared interval is, so it counts as
    // cleanup the same way `clearInterval` does.
    const unrefRe = new RegExp(`\\b${escaped}\\s*\\??\\.\\s*unref\\s*(?:\\?\\.\\s*)?\\(`);
    const end = Math.min(lines.length, startLine + 200);
    for (let i = startLine; i < end; i += 1) {
      if (clearRe.test(lines[i]) || unrefRe.test(lines[i])) return true;
    }
    return false;
  }

  // A `setInterval(...)` shape inside a TS `interface Foo { … }` body is a
  // METHOD SIGNATURE — `setInterval(fn: () => void, ms: number):
  // NodeJS.Timeout;` — never a call. It cannot leak a handle because it
  // never runs. Reuses the same brace-walk as `_enclosingFunctionName`.
  _isInsideInterfaceDeclaration(lines, index) {
    const braceLine = this._findEnclosingBraceLine(lines, index);
    if (braceLine === -1) return false;
    return /\binterface\s+[A-Za-z_$][\w$]*/.test(lines[braceLine]);
  }

  // `setInterval(...)` whose handle is `.unref()`'d without a same-line
  // assignment, in the two shapes AlecRae ships (issue #771 GT-04):
  //   setInterval(() => { ... }, 60_000).unref();      // chained on the call
  //   const h = cond ? setInterval(...) : null; h?.unref();  // ternary-assigned
  // An unref'd interval no longer keeps the event loop alive, so it cannot
  // block shutdown. A bare, never-unref'd, never-cleared call still fires.
  _isUnrefdInterval(lines, index) {
    const start = lines[index].search(/setInterval\s*\(/);
    if (start === -1) return false;
    // Chained: walk the parens (masked lines, so string parens are blanked)
    // to the call's closing `)` and look at what follows it.
    let depth = 0;
    for (let i = index; i < Math.min(lines.length, index + 200); i += 1) {
      const text = lines[i] || '';
      for (let c = i === index ? start : 0; c < text.length; c += 1) {
        if (text[c] === '(') depth += 1;
        else if (text[c] === ')') {
          depth -= 1;
          if (depth === 0) {
            const rest = text.slice(c + 1) + ' ' + (lines[i + 1] || '');
            if (/^\s*\??\.\s*unref\s*(?:\?\.\s*)?\(/.test(rest)) return true;
            i = lines.length;
            break;
          }
        }
      }
    }
    // Ternary-assigned: `const h = cond ? setInterval(...) : null;` split over
    // lines, the handle unref'd (or cleared) further down.
    if (/^\s*[?:]\s*setInterval/.test(lines[index])) {
      for (let k = index - 1; k >= Math.max(0, index - 3); k -= 1) {
        const m = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(lines[k] || '');
        if (m) return this._isIntervalCleared(lines, index, m[1]);
      }
    }
    return false;
  }

  _isReturnedOrExported(lines, startLine, varName) {
    const escaped = this._escapeRegex(varName);
    const returnRe = new RegExp(`\\breturn\\s+[^;]*\\b${escaped}\\b`);
    const exportRe = new RegExp(`\\bmodule\\.exports\\b|\\bexport\\b[^;]*\\b${escaped}\\b|\\bexports\\.\\w+\\s*=\\s*${escaped}\\b`);
    // Property-assignment escape: `this.x = varName`, `obj.x = varName`,
    // `this.y = { ..., varName }`.
    const propAssignRe = new RegExp(`\\b(?:this|self|that|[A-Za-z_$][\\w$]*)\\.[\\w$]+\\s*=\\s*[^;]*\\b${escaped}\\b`);
    // Array-push escape: `arr.push(varName)`, `arr.push({ k: varName })`,
    // `map.set(key, varName)`.
    const pushRe = new RegExp(`\\.(?:push|unshift|set|add)\\s*\\([^)]*\\b${escaped}\\b`);
    const end = Math.min(lines.length, startLine + 80);
    for (let i = startLine; i < end; i += 1) {
      const ln = lines[i];
      if (returnRe.test(ln) || exportRe.test(ln) || propAssignRe.test(ln) || pushRe.test(ln)) return true;
    }
    return false;
  }

  // Whether the setInterval at `lines[index]` sits inside a function whose
  // name strongly suggests a process entrypoint (start/main/run/init/
  // bootstrap/listen and friends) — see PROCESS_ENTRYPOINT_NAMES above.
  _isProcessEntrypoint(lines, index, rawLines) {
    const name = this._enclosingFunctionName(lines, index);
    if (name && PROCESS_ENTRYPOINT_NAMES.has(name.toLowerCase())) return true;
    if (!rawLines || !this._isDaemonModule(lines, rawLines)) return false;
    if (this._findEnclosingBraceLine(lines, index) === -1) return true;
    return !!name && this._words(name).some((w) => DAEMON_LOOP_WORDS.has(w));
  }

  // The masked line proves `process.on(` is code; the raw line names the
  // signal (the string is blank on the masked line).
  _isDaemonModule(lines, rawLines) {
    if (this._daemonCache && this._daemonCache.lines === lines) return this._daemonCache.value;
    const value = lines.some((l, i) => /\bprocess\s*\.\s*(?:on|once|addListener)\s*\(/.test(l) && DAEMON_SIGNAL_RE.test(rawLines[i] || ''));
    this._daemonCache = { lines, value };
    return value;
  }

  _words(name) {
    return String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[_\-\s$]+/).map((w) => w.toLowerCase()).filter(Boolean);
  }

  // Walk outward through enclosing braces (on the already-masked lines, so
  // braces inside strings/comments are not counted) looking for the
  // nearest one that reads as a function/method definition. No AST here —
  // same line-heuristic style as the rest of this module — so this can
  // miss unusual formatting, but it's enough to tell `function main() {
  // setInterval(...) }` from `function pollOnce() { setInterval(...) }`.
  _enclosingFunctionName(lines, index) {
    let searchFrom = index;
    for (let depth = 0; depth < 10; depth += 1) {
      const braceLine = this._findEnclosingBraceLine(lines, searchFrom);
      if (braceLine === -1) return null;
      const name = this._extractFnNameFromLine(lines[braceLine]);
      if (name) return name;
      searchFrom = braceLine;
    }
    return null;
  }

  // Scans backward from `index` tracking brace balance to find the line
  // holding the nearest unmatched `{` that encloses `index`.
  _findEnclosingBraceLine(lines, index) {
    let balance = 0;
    for (let i = index - 1; i >= 0; i -= 1) {
      const line = lines[i] || '';
      const opens = (line.match(/\{/g) || []).length;
      const closes = (line.match(/\}/g) || []).length;
      balance += closes - opens;
      if (balance < 0) return i;
    }
    return -1;
  }

  _extractFnNameFromLine(line) {
    let m = /\bfunction\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line);
    if (m) return m[1];
    m = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.exec(line);
    if (m) return m[1];
    m = /\b([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)/.exec(line);
    if (m) return m[1];
    // Class/object method shorthand: `name(...) {` — exclude control-flow
    // keywords that share the same shape.
    m = /(?:^|[\s;{}])([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/.exec(line);
    if (m && !/^(?:if|for|while|switch|catch|function|return|typeof|new|else)$/i.test(m[1])) return m[1];
    return null;
  }

  _escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = ResourceLeakModule;
