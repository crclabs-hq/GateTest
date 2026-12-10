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
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { scanProxyStream } = require('./resource-leak-proxy-stream');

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

// setInterval — capture, return, method-decl, and `clearInterval` checks.
const SI = '(?:(?:global|globalThis|window|self)\\s*\\.\\s*)?setInterval\\s*\\(';
const COND_PREFIX = '(?:[^;={}]*[?:&|]\\s*)?';
const SETINTERVAL_ASSIGNED_RE = new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=\\s*${COND_PREFIX}${SI}`);
const SETINTERVAL_PROP_RE = new RegExp(`(?<![\\w$.])((?:this|[A-Za-z_$][\\w$]*)(?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)+)\\s*(?:[?&|]{2}|(?<![=!<>]))=(?![=>])\\s*${COND_PREFIX}${SI}`);
const SETINTERVAL_REASSIGN_RE = new RegExp(`(?<![\\w$.])([A-Za-z_$][\\w$]*)\\s*(?:[?&|]{2}|(?<![=!<>]))=(?![=>])\\s*${COND_PREFIX}${SI}`);
const SETINTERVAL_COLLECT_RE = new RegExp(`\\.\\s*(?:push|unshift|add|set)\\s*\\([^()]*?${SI}`);
const SETINTERVAL_BARE_RE = new RegExp(`(?:^|[;\\s])${SI}`);
const SETINTERVAL_ANY_ASSIGN_RE = new RegExp(`(?<![=!<>])=(?![=>])\\s*${COND_PREFIX}${SI}`);
const SETINTERVAL_RETURN_OR_DECL_RE = new RegExp(`(?:\\breturn\\s+|=>\\s*|\\bfunction\\s+|\\b(?:public|private|protected|static|async|declare|abstract)\\s+)${SI}|\\bsetInterval\\s*\\([^()]*\\)\\s*(?::\\s*[^={;]+)?\\{`);
const SETINTERVAL_KEEPALIVE_RE = new RegExp(`${SI}\\s*(?:\\(\\s*\\)\\s*=>\\s*\\{\\s*\\}|function\\s*\\(\\s*\\)\\s*\\{\\s*\\})\\s*,\\s*(?:0x7f{6,7}|2147483647|1\\s*<<\\s*30)\\s*\\)`, 'i');
const SETINTERVAL_TERNARY_LINE_RE = new RegExp(`^\\s*[?:]\\s*${SI}`);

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
// A scope is a request / route / connection / event HANDLER when it is passed
// to a registering call (`app.get('/x', (req, res) => {`, `ws.on('message', ...)`)
// or takes request-shaped parameters. A timer in a handler runs once per
// request or connection, so a signal handler elsewhere in the module does not
// make it process-lifetime.
const HANDLER_REGISTER_RE = /\.\s*(?:get|post|put|patch|delete|head|options|all|use|route|on|once|addListener|handle|ws|addEventListener|subscribe|listen|setRequestHandler|createServer)\s*\(/;
const HANDLER_PARAM_RE = /^(?:req|res|request|response|ctx|context|reply|socket|ws|conn|connection|client|c|next|event|evt|stream|channel)$/;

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
    this._proxyNotChecked = [];
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }
    if (this._proxyNotChecked.length) {
      result.addCheck('resource-leak:proxy-stream-not-checked', true, {
        severity: 'info',
        message: `Proxy-stream rules not checked in ${this._proxyNotChecked.length} file(s) (braces did not balance, functions nested too deep, a response name over 4096 characters, or the file needed more work than the budget): ${this._proxyNotChecked.slice(0, 5).join(', ')}`,
      });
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
    this._entryFile = this._isEntryFile(file, projectRoot, lines, rawLines);
    let issues = 0;
    if (!isTestFile) issues += this._proxyStream(content, rel, result);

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
      const siAssigned = SETINTERVAL_ASSIGNED_RE.exec(line) || this._propOrReassign(lines, line);
      if (siAssigned && this._isInsideInterfaceDeclaration(lines, i)) continue;
      if (siAssigned) {
        const varName = siAssigned[1].replace(/\s+/g, '');
        const cleared = this._isIntervalCleared(lines, i, varName);
        const returned = this._isReturnedOrExported(lines, i, varName, siAssigned.index + siAssigned[0].length);
        if (!cleared && !returned) {
          const entrypoint = this._isProcessEntrypoint(lines, i, rawLines, siAssigned.index + siAssigned[0].length - 1);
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
      const collected = SETINTERVAL_COLLECT_RE.exec(line);
      if (collected && !this._isInsideInterfaceDeclaration(lines, i) && !lines.some((l) => /\bclearInterval\b/.test(l))) {
        issues += this._flag(result, `resource-leak:uncleared-interval:${rel}:${i + 1}`, {
          severity: isTestFile ? 'info' : 'warning',
          file: rel,
          line: i + 1,
          message: `${rel}:${i + 1} \`setInterval(...)\` handle is stored in a collection and nothing in this file ever calls \`clearInterval\` — the interval keeps the event loop alive forever`,
          suggestion: 'Clear every stored handle on shutdown: `for (const t of timers) clearInterval(t)`.',
        });
        continue;
      }
      if (siBare && !collected && !SETINTERVAL_ANY_ASSIGN_RE.test(line)
        && !SETINTERVAL_RETURN_OR_DECL_RE.test(line)
        && !this._isInsideInterfaceDeclaration(lines, i)
        && !this._isUnrefdInterval(lines, i)) {
        const entrypoint = SETINTERVAL_KEEPALIVE_RE.test(line) || this._isProcessEntrypoint(lines, i, rawLines, siBare.index + siBare[0].length - 1);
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
    if (SETINTERVAL_TERNARY_LINE_RE.test(lines[index])) {
      for (let k = index - 1; k >= Math.max(0, index - 3); k -= 1) {
        const m = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(lines[k] || '');
        if (m) return this._isIntervalCleared(lines, index, m[1]);
      }
    }
    return false;
  }

  _isReturnedOrExported(lines, startLine, varName, startCol = 0) {
    const escaped = this._escapeRegex(varName);
    const returnRe = new RegExp(`\\breturn\\s+[^;]*\\b${escaped}\\b`);
    const exportRe = new RegExp(`\\bmodule\\.exports\\b|\\bexport\\b[^;]*\\b${escaped}\\b|\\bexports\\.\\w+\\s*=\\s*${escaped}\\b`);
    // Property-assignment escape: `this.x = varName`, `obj.x = varName`,
    // `this.y = { ..., varName }`.
    const propAssignRe = new RegExp(`(?<![\\w$])(?:this|self|that|[A-Za-z_$][\\w$]*)\\.[\\w$]+\\s*=\\s*[^;]*\\b${escaped}\\b`);
    // Array-push escape: `arr.push(varName)`, `arr.push({ k: varName })`,
    // `map.set(key, varName)`.
    const pushRe = new RegExp(`\\.(?:push|unshift|set|add)\\s*\\([^)]*\\b${escaped}\\b`);
    const end = Math.min(lines.length, startLine + 80);
    for (let i = startLine; i < end; i += 1) {
      // On the declaring line only the text AFTER the acquisition counts: the
      // statement's own `this.t = ` / `exports.handler = ` is not an escape.
      const ln = i === startLine ? lines[i].slice(startCol) : lines[i];
      if (returnRe.test(ln) || exportRe.test(ln) || propAssignRe.test(ln) || pushRe.test(ln)) return true;
    }
    return false;
  }

  // `x.y = setInterval(` / `x = setInterval(` as a regex match shaped like the
  // declaration match (index, [0], [1]). A bare `x = ` on a name declared at
  // module level (`let timer;` at column 0) is the start-once idiom.
  _propOrReassign(lines, line) {
    const prop = SETINTERVAL_PROP_RE.exec(line);
    if (prop) return prop;
    const re = SETINTERVAL_REASSIGN_RE.exec(line);
    if (!re) return null;
    const n = this._escapeRegex(re[1]);
    if (lines.some((l) => new RegExp(`^(?:export\\s+)?(?:let|var)\\s+${n}\\b`).test(l))) return null;
    return re;
  }

  // Is the setInterval at `lines[index]` (offset `col`) a timer that lives for
  // the whole process? Two ways to be one:
  //  1. a legacy entrypoint-named plain function (start/main/run/init/...), and
  //  2. in a module that installs its own signal handler (a daemon): a timer at
  //     module top level, or inside a function the module CALLS at top level
  //     (`main()`).
  // Either way, NOTHING enclosing it may be a request / route / connection /
  // event handler (see HANDLER_REGISTER_RE), and a function name alone never
  // proves anything: `startUpload(req, res)` is a handler whatever its name.
  _isProcessEntrypoint(lines, index, rawLines, col) {
    const scopes = this._scopesAt(lines, index, col);
    if (scopes.some((sc) => sc.handler)) return false;
    const fns = scopes.filter((sc) => sc.isFn);
    const outer = fns[fns.length - 1];
    const legacy = fns.length > 0 && fns.some((sc) => sc.name && !sc.method && PROCESS_ENTRYPOINT_NAMES.has(sc.name.toLowerCase()));
    if (legacy) return true;
    if (!rawLines || !this._isDaemonModule(lines, rawLines)) return false;
    if (!outer) return true;
    return !!outer.name && !outer.method && this._calledAtTop(lines, outer.name, outer.line);
  }

  // Every enclosing `{` of (index, col), innermost first. Scanned character by
  // character so a handler whose braces open AND close on the timer's own line
  // (`app.get('/x', (req, res) => { setInterval(...); })`) is seen.
  _scopesAt(lines, index, col) {
    const scopes = [];
    let balance = 0;
    for (let i = index; i >= 0; i -= 1) {
      const text = lines[i] || '';
      const from = i === index && col != null ? Math.min(col, text.length) : text.length;
      for (let c = from - 1; c >= 0; c -= 1) {
        if (text[c] === '}') balance += 1;
        else if (text[c] === '{') {
          if (balance > 0) { balance -= 1; continue; }
          scopes.push(this._describeScope(lines, i, c));
        }
      }
    }
    return scopes;
  }

  // What opens at `lines[line][col]`: the statement text before the brace
  // (back to the previous `;`, `{` or `}`), up to two lines of it.
  _describeScope(lines, line, col) {
    let head = (lines[line] || '').slice(0, col);
    for (let k = line - 1; k >= Math.max(0, line - 2) && !/[;{}]/.test(head); k -= 1) head = (lines[k] || '') + '\n' + head;
    head = head.slice(Math.max(head.lastIndexOf(';'), head.lastIndexOf('{'), head.lastIndexOf('}')) + 1);
    const control = /^\s*(?:\}\s*)?(?:if|for|while|switch|try|catch|else|do|finally|with)\b/.test(head) || /^\s*$/.test(head) || /^\s*(?:\)\s*)?$/.test(head);
    const method = /^\s*(?:(?:static|async|get|set|public|private|protected)\s+)*\*?\s*[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::\s*[^={]+)?\s*$/.test(head) && !control;
    const isFn = !control && (/\bfunction\b|=>/.test(head) || method);
    const handler = isFn && (HANDLER_REGISTER_RE.test(head) || this._hasRequestParams(head));
    const name = isFn ? this._extractFnNameFromLine(lines[line]) : null;
    return { line, isFn, handler, method, name };
  }

  _hasRequestParams(head) {
    const m = /\(([^()]*)\)\s*(?::\s*[^={]+)?\s*(?:=>)?\s*$/.exec(head) || /([A-Za-z_$][\w$]*)\s*=>\s*$/.exec(head);
    if (!m) return false;
    return m[1].split(',').some((p) => HANDLER_PARAM_RE.test(p.trim().replace(/^\.\.\./, '').split(/[:=?\s]/)[0]));
  }

  // Is `name(` called at module top level (outside every function), beyond its
  // own declaration at `declLine`? `if (require.main === module) main();` and
  // `main().catch(...)` count; `x.main(` and a call inside another function
  // do not.
  _calledAtTop(lines, name, declLine) {
    const re = new RegExp(`(?<![\\w$.])${this._escapeRegex(name)}\\s*\\(`);
    for (let i = 0; i < lines.length; i += 1) {
      if (i === declLine) continue;
      const m = re.exec(lines[i] || '');
      if (!m || /\bfunction\s*\*?\s*$/.test((lines[i] || '').slice(0, m.index))) continue;
      if (this._scopesAt(lines, i, m.index).every((sc) => !sc.isFn && !sc.handler)) return true;
    }
    return false;
  }

  // The masked line proves `process.on(` is code; the raw line names the
  // signal (the string is blank on the masked line).
  _isDaemonModule(lines, rawLines) {
    if (this._daemonCache && this._daemonCache.lines === lines) return this._daemonCache.value;
    const value = this._entryFile || lines.some((l, i) => /\bprocess\s*\.\s*(?:on|once|addListener)\s*\(/.test(l) && DAEMON_SIGNAL_RE.test(rawLines[i] || ''));
    this._daemonCache = { lines, value };
    return value;
  }

  // Is this file a program entry point, by evidence IN the file or the package
  // that names it: a shebang, `require.main === module`, `import.meta.main`
  // (all read on masked lines, so a string or comment naming them is data), or
  // a `package.json` `bin` / `scripts` value that points at this file.
  // A timer at the top level of an entry file, or in the function its main
  // block calls, is the program's purpose. A path or directory name proves
  // nothing and is never consulted.
  _isEntryFile(file, projectRoot, lines, rawLines) {
    if (/^#!/.test(rawLines[0] || '')) return true;
    if (lines.some((l) => /\brequire\s*\.\s*main\s*===?\s*module\b|\bimport\s*\.\s*meta\s*\.\s*main\b/.test(l))) return true;
    return this._packageTargets(path.dirname(file), projectRoot).has(path.resolve(file));
  }

  // Package.json bin/script targets from `dir` up to `projectRoot`.
  _packageTargets(dir, projectRoot) {
    const root = path.resolve(projectRoot);
    const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    const cache = (this._pkgCache ||= new Map());
    const out = new Set();
    for (let d = path.resolve(dir); d === root || d.startsWith(rootPrefix); d = path.dirname(d)) {
      if (!cache.has(d)) cache.set(d, this._readPackageTargets(d));
      for (const t of cache.get(d)) out.add(t);
      if (d === root || path.dirname(d) === d) break;
    }
    return out;
  }

  _readPackageTargets(dir) {
    const targets = [];
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8')); } catch { return targets; }
    if (!pkg || typeof pkg !== 'object') return targets;
    const add = (v) => { if (typeof v === 'string' && v) targets.push(path.resolve(dir, v)); };
    // `main` is deliberately NOT read: it is a library's import entry, where a
    // module-scope timer is the import-time leak this rule exists to catch.
    // Accepted trade-off: a file with an `if (require.main === module)`
    // self-test block or a shebang that a server also imports reports info.
    if (typeof pkg.bin === 'string') add(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === 'object') Object.values(pkg.bin).forEach(add);
    if (pkg.scripts && typeof pkg.scripts === 'object') {
      for (const cmd of Object.values(pkg.scripts)) {
        if (typeof cmd !== 'string') continue;
        for (const tok of cmd.split(/\s+/)) if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(tok)) add(tok);
      }
    }
    return targets;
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
    m = /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*:\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)/.exec(line);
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

  _proxyStream(content, rel, result) {
    const { findings, notChecked } = scanProxyStream(content, rel);
    if (notChecked) (this._proxyNotChecked ||= []).push(rel);
    for (const f of findings) {
      this._flag(result, `resource-leak:${f.rule}:${rel}:${f.line}`, { severity: 'warning', file: rel, line: f.line, message: f.message });
    }
    return findings.length;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = ResourceLeakModule;
