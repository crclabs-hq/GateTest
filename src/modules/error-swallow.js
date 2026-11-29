/**
 * Error Swallow Module — silent catches, floating promises, unchecked
 * async errors.
 *
 * The single most common production bug we see across every
 * codebase is error swallowing. `try { ... } catch {}` in a webhook
 * handler. `.catch(() => {})` after a Stripe call. A missing `await`
 * on `db.commit()`. An `if (err) return;` in a Node callback that
 * drops the error on the floor. Each one looks harmless in code
 * review — each one deletes an alert that would have caught a bug
 * before it hit the customer.
 *
 * ESLint's `no-empty` catches a fraction of this (only literal empty
 * `catch` blocks). It misses:
 *   - catch blocks that only log and return
 *   - `.catch(() => {})` / `.catch(() => null)` on promise chains
 *   - missing `await` on a function call whose return type is a
 *     Promise (fire-and-forget)
 *   - Node-callback `(err, data) => { ... data }` that never
 *     branches on `err`
 *   - `process.on('uncaughtException', () => {})` / `unhandledRejection`
 *     handlers that swallow
 *
 * We cover all six families.
 *
 * Discovery: `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`,
 * `.cts`. HARNESS code — tests (`*.test.*`, `*.spec.*`, `tests/`,
 * `__tests__/`, `spec/`) and benchmarks (`bench/`, `benchmarks/`,
 * `perf/`, and the compounds `HARNESS_DIR_RE` in
 * `src/core/scan-scope.js` recognises) — is scanned at reduced
 * severity. A silent catch in a test or a benchmark is usually the
 * point of the measurement, not a defect: zod's
 * `packages/zod/src/v3/benchmarks/` times the throw path 22 times and
 * used to be told 22 times that it had erased an error. This is the
 * module's own long-standing test-path calibration, applied to the
 * other kind of harness; it is SCOPE, and the finding still reports.
 *
 * Rules:
 *
 *   error:   truly bare empty `catch (err) { }` block — no code, no
 *            comment                                          (prod)
 *            warning in a test/benchmark harness, and warning when the
 *            failure is GUARDED: the try block exits on success and
 *            code follows the catch, or the try only assigns a target
 *            the following code then tests. In a parsing library
 *            `try { ... } catch {}` is usually "that shape did not
 *            parse, fall through" — see `src/core/guarded-catch.js`
 *            for the discriminator and its control pairs. Since
 *            2026-09-14 also warning when the attempt is DOCUMENTED
 *            (a comment above the try, on its first line, or after
 *            the catch), OPT-IN (under `if (opts.ignoreErrors)`),
 *            NESTED (inside a try whose own catch is empty — that
 *            outer catch is the finding), an OBSERVER (the whole body
 *            of an anonymous async function that only awaits), or a
 *            RESULT-RETURN (the try returns on success, a `return`
 *            follows the catch). Measured on sindresorhus/got: six
 *            deliberate `catch {}` in `source/core/` were blocking.
 *            (rule: `error-swallow:empty-catch:<rel>:<line>`)
 *   warning: catch block that contains ONLY comments — a comment
 *            documents intent, it doesn't handle the error. Still a
 *            surfaced finding, not a blocking one: this codebase's own
 *            documented idiom is a commented catch explaining WHY it's
 *            safe, and the module's own fix advice blesses that pattern.
 *            (rule: `error-swallow:empty-catch:<rel>:<line>`)
 *   warning: catch block (or `.catch()` handler) that calls a logger —
 *            `console.*`, `log.*` or `logger.*`, any method — and does
 *            not re-throw: visible in logs but invisible to callers.
 *            Not blocking (issue #633, 2026-09-22): Tallrig's sample of
 *            134 findings on their monorepo showed 12/20 were the fail-
 *            soft-and-log idiom used ON PURPOSE (bootstrap-admin.ts:100
 *            warns then continues by design) at BLOCKING severity — a
 *            logged swallow is a real code smell but a materially
 *            different risk than one with NO trace at all, which is
 *            `error-swallow:empty-catch` / `catch-noop` and still blocks.
 *            (rule: `error-swallow:log-and-eat:<rel>:<line>`)
 *   error:   `.catch(() => {})` / `.catch(() => null)` /
 *            `.catch(() => undefined)` / `.catch(() => false)` on a Promise
 *            chain — swallows the reason. `.catch(noop)` where
 *            `noop = () => {}` is also caught. Warning when the rejection
 *            is GUARDED — see `_catchNoopGuard`: the promise is held in a
 *            reference the file awaits / returns elsewhere (the noop only
 *            marks it handled), the next statement is a `throw` (the
 *            function is already failing with the primary cause), or the
 *            call is teardown (`close()` / `end()` / `destroy()`, or any
 *            call inside a `finally` or a teardown function). Since
 *            2026-09-26 also warning when the RETURNED SENTINEL is read by
 *            the caller — see `_consumedSentinelGuard`: `?? DEFAULT` / `||
 *            fallback` in the same statement, a direct `if (`/`return`
 *            operand, or an assigned target checked in a condition, nullish
 *            chain, `return`, or call argument within the next few lines
 *            (issue #769 — `const u = await load().catch(() => null); if
 *            (!u) return 404;` is the checked-return idiom, not a swallow).
 *            Downgrade, never suppress: such a catch is QUIET only when the
 *            binding's first reference, in the same function scope, is `if
 *            (!x)` / `if (x == null)` and that branch visibly handles the
 *            failure (throws, returns an error response, calls a logger or
 *            reporter, or returns from a function that is not a request
 *            handler). An empty branch, a handler's bare `return;`, `?.`,
 *            `||`, `&&`, `??`, a ternary, `typeof`, a closure's test or a
 *            shadowed name stay this warning.
 *            (rule: `error-swallow:catch-noop:<rel>:<line>`)
 *   warning: `process.on('uncaughtException', ...)` /
 *            `'unhandledRejection'` handler that doesn't re-throw or
 *            call `process.exit`
 *            (rule: `error-swallow:global-silent-handler:<rel>:<line>`)
 *   warning: Node-callback `(err, ...) => {` that references `err`
 *            neither in a conditional nor a throw — error never
 *            surfaces
 *            (rule: `error-swallow:callback-err-ignored:<rel>:<line>`)
 *   warning: statement-level call to a function whose name strongly
 *            suggests a Promise (`.save()`, `.commit()`, `.then()`,
 *            `.fetch()`, `.send()`, `await*`) with NO `await` and NO
 *            `.then(` / `.catch(` — fire-and-forget
 *            (rule: `error-swallow:floating-promise:<rel>:<line>`)
 *   warning: compensation scope (#17804, src/core/compensation-scope.js): a
 *            create whose undo (a catch / finally / `.catch` below it) can be
 *            skipped. `compensation-between`: an `await` sits between the
 *            create and the try that undoes it; `compensation-after`: a create
 *            after the compensating try is covered by nothing;
 *            `compensation-swallowed`: the undo's own failure is swallowed.
 *            The idiom `const r = await create(); try { use(r) } catch {
 *            undo(r) }` with nothing between stays quiet. Not reported in
 *            test/benchmark code.
 *            (rules: `error-swallow:compensation-<kind>:<rel>:<line>`)
 *
 * TODO(gluecron): Once Gluecron runs first-party CI and ships its own
 * SDK, extend floating-promise detection to the Gluecron API client
 * (every `gluecron.call.*` returns a Promise).
 */

const fs = require('fs');
const { failureDetails } = require('../core/diagnostic');
const { marker } = require('../core/inline-markers');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { HARNESS_DIR_RE } = require('../core/scan-scope');
const { vendoredBundle, asVendoredFinding } = require('../core/vendored');
const { classifyEmptyCatch, enclosingContext, enclosingBlocks, isTeardownName, nameWords, tryBlockBefore } = require('../core/guarded-catch');
const { createNeverRejects } = require('../core/never-rejects');
const { compensationScopeFindings, SCOPE_BUDGET_CODE } = require('../core/compensation-scope');

// Directory excludes beyond what `BaseModule._collectFiles` already skips
// (node_modules, .git, dist, build, coverage, .next, out, …). The old
// private walk (removed under KI #104) also skipped these.
const EXTRA_EXCLUDES = ['.terraform'];

const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);

// Function names whose invocation returns a Promise commonly enough
// that calling without await/then/catch is a smell. Deliberately
// narrow — we'd rather miss cases than shout false positives.
const PROMISE_METHOD_HINTS = [
  'save', 'commit', 'rollback', 'update', 'insert', 'delete',
  'query', 'exec', 'send', 'publish', 'fetch',
  'capture', 'confirm', 'charge', 'refund', 'cancel',
  'flush', 'sync', 'upload', 'download',
];
// NOTE: `.write()` is deliberately NOT a promise hint. Node's Writable.write()
// and http.ClientRequest.write() return a BOOLEAN (the backpressure signal),
// never an awaitable promise — on ANY receiver (out.write, req.write,
// sink.write, a bare stream variable). Including it flagged every stream write
// as an "unhandled promise", a false-positive flood on any repo that touches
// http/streams (42 FPs on our own codebase). The receiver allowlist below
// can't enumerate every stream variable name, so the fix is to not treat
// `.write()` as promise-returning at all. (Removed 2026-07-11.)

// Receivers whose `.send()` / `.delete()` / `.write()` / `.update()` etc.
// are SYNC by convention and would produce a flood of false positives if
// flagged. Express response object (`res.send()`), Express router
// (`app.delete('/foo', ...)`), Koa context (`ctx.body = ...`), Fastify
// reply (`reply.send()`), Hapi response toolkit (`h.response()`), Node
// stream (`stream.write()` returns boolean), Buffer/string builders.
//
// When the receiver chain matches one of these names (top-level), skip
// the floating-promise check entirely. Better to miss a genuine smell on
// `res.send()` than to produce a 200-finding noise wall on every
// Express app.
const SYNC_RECEIVER_NAMES = new Set([
  'res', 'response', 'reply', 'ctx', 'context', 'h',
  'app', 'router', 'route', 'server', 'next',
  'console', 'logger', 'log',
  'stream', 'socket', 'ws', 'process', 'stdout', 'stderr', 'stdin',
  'buffer', 'buf',
  'xhr', 'xmlhttprequest',
  // `this` / `self` are typically the route handler / response object in
  // Express-style code. Better to miss a real DB-call-on-this than flood
  // every middleware with FPs.
  'this', 'self',
]);

function receiverTopLevel(receiverExpr) {
  // For `a.b.c` return `a`. For `this.foo` return `this`.
  const dot = receiverExpr.indexOf('.');
  return dot === -1 ? receiverExpr : receiverExpr.slice(0, dot);
}

// Every deciding regex runs on the MASKED line (BaseModule._maskedLines:
// string, regex and comment content blanked, offsets preserved). The raw
// line is read only for the `// error-ok` marker, which IS a comment, and
// for the event name inside `process.on('…')`'s quotes.

// The `.catch(noop)` shapes are matched on the masked line — so a quoted or
// commented example cannot fire them — and then confirmed on the raw text at
// the same span. The confirmation keeps one thing deliberately as it was:
// `.catch(() => { /* best-effort */ })`, an arrow whose body is only a
// comment, reads as `{ }` once masked and has never been reported (the raw
// regex cannot see past the comment). Reporting it is a rule decision — four
// new blocking findings on this repo alone — not a stripper migration.
// The shape is matched on the masked line (a quoted example cannot fire);
// whether the arrow body is bare or comment-only is read from the raw span:
// `.catch(() => { /* best-effort */ })` masks to `{ }` and had never fired
// because the old raw-line regex could not see past the comment — the
// module's own doc claimed it did. It reports at warning, like a
// comment-only `catch {}`: a comment documents intent, it does not handle
// the error.
/**
 * An explicit author waiver of ESLint's own `no-empty` rule, which is the same
 * question this rule asks about a bare `catch {}`: the config comment
 * `/* eslint no-empty: 0 *\/` (file-wide in ESLint). Read on the RAW lines.
 * Only the config form: a `// eslint-disable-next-line no-empty` is a per-line
 * lint silencer that tests/error-swallow-got-shapes.test.js pins as NOT
 * documenting a swallowed commit.
 */
const ESLINT_CONFIG_NO_EMPTY_RE = /\/\*\s*eslint\s+(?:[^*]*?[,\s])?no-empty\s*:\s*(?:0\b|\[\s*(?:0\b|['"]off['"])|['"]?off\b)/;
function eslintWaivesNoEmpty(lines) {
  return lines.some((l) => ESLINT_CONFIG_NO_EMPTY_RE.test(l));
}

// An optional enrichment: the try only ASSIGNS (`x = await f()`, `h[k] ??= x[k]`),
// every call in it is a read-shaped name, and each variable it sets was declared
// as optional (`let x: T | undefined`, or `let x`) and is read after the catch
// only where undefined is tolerated (`...x`, `x?.`, `x ??`, `x ||`, `if (x)`).
const MUTATING_CALL_RE = /\b(?:create|update|upsert|delete|remove|destroy|save|write|post|put|patch|charge|pay\w*|refund|capture|transfer|login|logout|sign\w*|auth\w*|verify\w*|insert|commit|send|publish|grant|revoke|set(?:Password|Token|Session|Cookie)\w*)[A-Z_(\s]/;

// The author says, in a comment ON the call line or in the comment block directly above it,
// that the call is optional: "best-effort", "optional", "non-fatal", "ignore the failure".
// A comment is the author's own evidence for THIS statement, never a file-wide signal; a
// MUTATING call (MUTATING_CALL_RE) keeps blocking whatever the comment says.
const BEST_EFFORT_NOTE_RE = /\b(?:best[- ]effort|optional(?:ly)?|non-?fatal|not (?:critical|fatal|important)|fire[- ]and[- ]forget|ignore[sd]?\s+(?:the\s+)?(?:failure|errors?|rejection)|(?:failure|errors?)\s+(?:is|are)\s+(?:ok|fine|ignored|harmless|expected|tolerated)|safe to ignore|doesn'?t matter|don'?t care)\b/i;
/** The best-effort comment attached to line `i` of `rawLines` (same line, or the comment block right above), or null. */
function bestEffortNote(rawLines, i) {
  const own = /(?:\/\/|\/\*)(.*)$/.exec(rawLines[i] || '');
  if (own && BEST_EFFORT_NOTE_RE.test(own[1])) return own[1].trim();
  for (let k = i - 1; k >= Math.max(0, i - 3); k -= 1) {
    const t = rawLines[k] || '';
    if (!/^\s*(?:\/\/|\/?\*)/.test(t)) return null;
    if (BEST_EFFORT_NOTE_RE.test(t)) return t.replace(/^\s*(?:\/\/|\/?\*+)\s*/, '').trim();
  }
  return null;
}

function noopCatchAt(code, line, re) {
  const m = code.match(re);
  if (!m) return null;
  m.commentOnly = !re.test(line.slice(m.index, m.index + m[0].length));
  return m;
}
/** `.catch(() => false)` / `() => null` / `() => undefined` -- a predicate default. */
function returnsBooleanSentinel(handler) {
  return /=>\s*(?:null|undefined|false|void\s+0)\s*\)$/.test(handler);
}

// -- Teardown idioms that are not named like teardown ------------------------
// Measured on Gluecron 2026-10-03 (triage FP shape 1). The verb lives in an
// argv array (`["git", "worktree", "remove", ...]`, `["rebase", "--abort"]`)
// or the callee is a filesystem remove (`rm`, `unlink`), so `isTeardownName`
// (callee NAME only) cannot see it. Read on the RAW statement: the masked copy
// has blanked the argv strings.
const ARGV_CLEANUP_RES = [
  /\[[^\]]*["'`]--abort["'`]\s*[,\]]/,
  /["'`]worktree["'`]\s*,\s*["'`](?:remove|prune)["'`]/,
  /\[\s*["'`](?:rm|unlink|rmdir)["'`]\s*,/,
];
const FS_REMOVE_CALLEES = new Set(['rm', 'rmsync', 'rmdir', 'rmdirsync', 'unlink', 'unlinksync', 'rimraf']);
const MKDIR_CALLEES = new Set(['mkdir', 'mkdirsync']);
const WRITE_CALL_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|Bun\.write)\s*\(/;
const MKDIR_ARG_STOP = new Set(['join', 'resolve', 'dirname', 'path', 'recursive', 'true', 'false', 'await', 'fs', 'promises']);
// A try body that is ONE statement: a Playwright settle-wait (a timeout there
// is the tolerated outcome; the page's real state is judged elsewhere) or a
// filesystem remove (temp-dir teardown).
const SETTLE_WAIT_STMT_RE = /^(?:await\s+)?[\w$.]+\.(?:waitForLoadState|waitForTimeout)\s*\(/;
const FS_REMOVE_STMT_RE = /^(?:await\s+)?(?:[\w$]+\.)*(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/;
// A try body that is ONE `….stderr.write(…)` call: a best-effort notice on
// the diagnostic channel. prisma `reporting.ts:89` prints a first-run notice
// and moves on; if stderr itself is closed there is no other channel left to
// report on. STDOUT is deliberately not here — that is the program's output.
const STDERR_WRITE_HEAD_RE = /^(?:[\w$]+\??\.)*stderr\.write\s*\(/;

/** Is `body` exactly one call whose head matches `headRe` — its `(` closing at the very end? */
function isSingleCall(body, headRe) {
  const head = headRe.exec(body);
  if (!head) return false;
  let depth = 1;
  for (let k = head[0].length; k < body.length; k += 1) {
    if (body[k] === '(') depth += 1;
    else if (body[k] === ')') {
      depth -= 1;
      if (depth === 0) return body.slice(k + 1).trim() === '';
    }
  }
  return false;
}

// A stream reader being cancelled is teardown (fastify `reply.js:778,799`:
// `reader.cancel().catch(noop)` from the response's end-of-stream handler).
// The RECEIVER must name a stream by word — `reader`, `stream`, `readable` —
// so a business `order.cancel()` and `spreader.cancel()` keep blocking. `body`
// is a response/request body stream: `await res.body?.cancel().catch(() => undefined)`
// releases the socket after the answer was read (measured on Gluecron 2026-10-31).
const STREAM_RECEIVER_WORDS = new Set(['reader', 'stream', 'readable', 'body']);
// `const x = …`, `const x: T = …`, `x = …`, `x ??= …`, `a.b = …`, and the same
// after an `if (…)` / `else` on one line. Group 1 is the assigned target.
const SENTINEL_ASSIGN_RE = /^\s*(?:(?:if|while)\s*\(.*\)\s*|else\s+)?(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=;]+?)?|([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*))\s*(?:\?\?|\|\||&&)?=(?![=>])/;
/**
 * Is what follows a returned `.catch(...)` call only the end of the statement,
 * a `??`/`||` read, or a type-only tail (`!`, `as T`, `satisfies T`, `as const`,
 * `unknown as T` chains, a trailing `// comment`)? Linear: each step is one
 * unambiguous sticky match, no adjacent optional quantifiers. A runtime
 * operator after a cast (`as T, x`, `&&`, `||`, `??`, `?`, `+`) is not a type
 * and keeps the finding at error.
 */
const TYPE_TAIL_RE = /(?:as|satisfies)\s+[\w$.<>[\]|&\s]+/y;
function returnTailIsTypeOnly(rest) {
  const open = /^\)*\s*/.exec(rest)[0].length;
  let t = rest.slice(open).replace(/\/\/.*$/, '').trimEnd();
  if (t === '' || t[0] === ';' || t.startsWith('??') || t.startsWith('||')) return true;
  if (t.length > 1000) return false; // no real type tail is this long; keeps every step bounded
  // Generic arguments may hold commas (`Map<string, T>`); flatten them, a few levels only (bounded work).
  for (let pass = 0; pass < 6 && t.includes('<'); pass += 1) t = t.replace(/<[^<>]*>/g, '');
  let i = 0;
  if (t[0] === '!') i = 1;
  while (i < t.length && t[i] === ' ') i += 1;
  TYPE_TAIL_RE.lastIndex = i;
  const m = TYPE_TAIL_RE.exec(t);
  if (!m) return i > 0 && (t.slice(i) === '' || t.slice(i)[0] === ';');
  if (/\|\||&&/.test(m[0])) return false;
  t = t.slice(i + m[0].length).trimStart();
  if (t[0] === '!') t = t.slice(1).trimStart();
  return t === '' || t === ';';
}

const SENTINEL_READ_LINES = 41;
const SENTINEL_CHECK_LINES = 81;
// `reader.cancel()` and `reader.cancel(reason)`: the reason is why the stream
// is being torn down (the failure is reported by the next statement). Linear:
// no regex backtracks over the caller's whitespace or identifier run (a 100 KB
// line must not cost seconds), so the call is read with indexOf and trims.
function cancelReceiver(before, method = 'cancel') {
  const s = before.trimEnd();
  if (s[s.length - 1] !== ')') return null;
  const open = s.lastIndexOf('(');
  if (open < 0 || !/^[\w$.]*$/.test(s.slice(open + 1, -1).trim())) return null;
  let head = s.slice(0, open).trimEnd();
  if (!head.endsWith(`.${method}`)) return null;
  head = head.slice(0, -(method.length + 1));
  if (head.endsWith('?')) head = head.slice(0, -1);
  head = head.trimEnd();
  let start = head.length;
  while (start > 0 && head.length - start < 100 && /[\w$]/.test(head[start - 1])) start -= 1;
  const name = head.slice(start).replace(/^\d+/, '');
  return name || null;
}
// `iterator.return()` is how a generator or async iterator is closed early
// (axios `trackStream`: a progress callback failed while the source was
// suspended at a yield; the original error is rethrown on the next lines).
// Same standing as a stream cancel: the receiver must name an iterator by word,
// so a business `order.return()` keeps blocking.
const ITERATOR_RECEIVER_WORDS = new Set(['iterator', 'iter', 'iterable', 'generator', 'gen']);
function isIteratorClose(before) {
  const name = cancelReceiver(before, 'return');
  return name !== null && nameWords(name).some((w) => ITERATOR_RECEIVER_WORDS.has(w));
}
function isStreamCancel(before) {
  const name = cancelReceiver(before);
  return name !== null && nameWords(name).some((w) => STREAM_RECEIVER_WORDS.has(w));
}

// A body read whose result is discarded is a drain: `await res.arrayBuffer()
// .catch(noop)` lets the response finish (the CDN fill path needs it); the
// bytes were never wanted, so a failure to read them loses nothing. The call
// must be the whole statement: an assigned or returned read is not a drain.
const BODY_DRAIN_RE = /^\s*(?:await\s+)?[A-Za-z_$][\w$]*(?:\s*\??\.[A-Za-z_$][\w$]*)*\s*\??\.(?:arrayBuffer|text|json|blob)\s*\(\s*\)\s*$/;

// The one test that counts as handling an absent sentinel: `if (!x)` or
// `if (x == null)` / `=== null` / `=== undefined` / `== undefined`, with the
// branch visibly doing something about it. Everything else (`?.`, `||`, `&&`,
// `??`, a ternary, `typeof`, an empty branch, a bare argument) keeps the
// "checked-return idiom" warning: downgrade, never suppress, unless the test
// visibly handles the failure.
const NULL_WORD = '(?:null|undefined|void\\s+0)';
const ERROR_RESPONSE_RE = /\bstatus\s*\(\s*[45]\d\d\b|\bsendStatus\s*\(\s*[45]\d\d\b|\bstatus(?:Code)?\s*[:=]\s*[45]\d\d\b|\breturn\s+(?:await\s+)?\{[^}]*\berror\b/;
const REPORT_CALL_RE = /\bconsole\s*\.\s*(?:error|warn)\s*\(|\blogger\s*\.\s*\w+\s*\(|(?<![\w$.])(?:log|log[A-Z]\w*|report\w*|captureException|captureMessage)\s*\(|\.\s*(?:captureException|captureMessage|report\w*|error|warn)\s*\(/;
const HANDLER_HEAD_RE = /\b(?:req|res|request|response|reply|ctx|context)\b|\(\s*c\s*[,):]|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/;
const CONTROL_HEAD_RE = /^\s*(?:\}\s*)?(?:else\s+)?(?:if|for|while|switch|catch|with|try|do|else)\b/;

function braceIsFunction(head) {
  const h = head.trim();
  if (h === '') return false;
  if (/=>\s*$/.test(h) || /\bfunction\b/.test(h)) return true;
  return h.endsWith(')') && !CONTROL_HEAD_RE.test(h.slice(h.lastIndexOf(';') + 1));
}

// The function enclosing line `lineIdx` (null at top level): the text of its
// head, the head's own line text before the brace, and that line's index.
function enclosingFunction(masked, lineIdx, before) {
  let depth = 0;
  for (let k = lineIdx; k >= Math.max(0, lineIdx - 400); k -= 1) {
    const text = k === lineIdx ? before : (masked[k] || '');
    for (let c = text.length - 1; c >= 0; c -= 1) {
      if (text[c] === '}') depth += 1;
      else if (text[c] === '{') {
        if (depth > 0) { depth -= 1; continue; }
        const own = text.slice(0, c);
        const head = own.trim() === '' || own.trim()[0] === ')'
          ? `${masked.slice(Math.max(0, k - 4), k).join('\n')}\n${own}`
          : own;
        if (braceIsFunction(own.trim() === '' ? head : own)) return { head, line: k, own };
      }
    }
  }
  return null;
}

// A function handed to `app|router|server.<verb>(path, ...)` is a request
// handler whatever its parameters are called.
const ROUTE_REGISTER_RE = /\b(?:app|router|server)\s*\.\s*(?:get|post|put|patch|delete|all|use)\s*\([^;]*$/;
// `(a, b)` ending a function head: the second parameter's name.
const TWO_PARAM_RE = /\(\s*[\w$]+\s*(?::[^,)]+)?,\s*([\w$]+)\s*(?::[^,)]+)?(?:,[^)]*)?\)\s*(?::[^{]+)?(?:=>\s*)?$/;

// Is the enclosing function a request handler? By its head (req/res-style
// names, a verb-named export), by being registered on a router, or by shape:
// two parameters, the second used as a response (`.status(`, `.json(`,
// `.send(`, `.end(`) in the body read so far.
function isRequestHandler(masked, lineIdx, before) {
  const fn = enclosingFunction(masked, lineIdx, before);
  if (!fn) return false;
  if (HANDLER_HEAD_RE.test(fn.head)) return true;
  const lead = `${masked.slice(Math.max(0, fn.line - 3), fn.line).join('\n')}\n${fn.own}`;
  if (ROUTE_REGISTER_RE.test(lead)) return true;
  const two = TWO_PARAM_RE.exec(fn.own.trimEnd());
  if (!two) return false;
  const name = two[1].replace(/\$/g, '\\$');
  const body = masked.slice(fn.line, lineIdx + SENTINEL_CHECK_LINES).join('\n');
  return new RegExp(`(?<![\\w$.])${name}\\s*\\.\\s*(?:status|json|send|end)\\s*\\(`).test(body);
}

// Index of the first reference to `name` in `tail` that is in the declaring
// function scope: not inside a nested closure, not a shadowing inner binding,
// not an assignment target. -1 when the declaring block closes first or the
// first reference is inside a closure (a test there is not this function's).
function firstScopedReference(tail, name) {
  const stack = [];
  let segStart = 0;
  let pendingShadow = false;
  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail[i];
    if (ch === '{') {
      stack.push({ fn: braceIsFunction(tail.slice(segStart, i)), shadow: pendingShadow });
      pendingShadow = false;
      segStart = i + 1;
    } else if (ch === '}') {
      if (stack.length === 0) return -1;
      stack.pop();
      segStart = i + 1;
    } else if (ch === ';') {
      segStart = i + 1;
      pendingShadow = false;
    } else if (/[A-Za-z_$]/.test(ch) && !/[\w$.]/.test(tail[i - 1] || '')) {
      let j = i + 1;
      while (j < tail.length && /[\w$]/.test(tail[j])) j += 1;
      if (tail.slice(i, j) === name) {
        const verdict = referenceKind(tail, i, j, stack);
        if (verdict === 'skip-header') { pendingShadow = true; continue; }
        if (verdict !== 'skip') return verdict === 'closure' ? -1 : i;
      }
      i = j - 1;
    }
  }
  return -1;
}

function referenceKind(tail, i, j, stack) {
  if (/\b(?:const|let|var)\s+$/.test(tail.slice(Math.max(0, i - 12), i))) {
    if (stack.length === 0) return 'skip-header';
    stack[stack.length - 1].shadow = true;
    return 'skip';
  }
  if (/^\s*=(?![=>])/.test(tail.slice(j, j + 8))) return 'skip';
  if (stack.some((f) => f.shadow)) return 'skip';
  return stack.some((f) => f.fn) ? 'closure' : 'scope';
}

// The branch body that follows a condition ending at `from` in `tail`.
function branchBody(tail, from) {
  let i = from;
  while (i < tail.length && /\s/.test(tail[i])) i += 1;
  if (tail[i] === '{') {
    let depth = 0;
    for (let j = i; j < tail.length; j += 1) {
      if (tail[j] === '{') depth += 1;
      else if (tail[j] === '}' && (depth -= 1) === 0) return tail.slice(i + 1, j);
    }
    return null;
  }
  const end = tail.indexOf(';', i);
  return tail.slice(i, end < 0 ? Math.min(tail.length, i + 300) : end + 1);
}

// Does the branch visibly handle the absence? A throw, an error response, a
// report call, or (outside a request handler) a return from the function.
function branchHandles(body, isHandler) {
  if (body === null || body.trim() === '') return false;
  if (/\bthrow\b/.test(body) || ERROR_RESPONSE_RE.test(body) || REPORT_CALL_RE.test(body)) return true;
  return !isHandler && /\breturn\b/.test(body);
}

// `at` is the index of the first reference in `tail`. Returns true only for the
// two accepted test shapes whose branch handles the failure.
function firstReferenceHandles(tail, at, name, isHandler) {
  const lead = tail.slice(Math.max(0, at - 40), at);
  const after = tail.slice(at + name.length, at + name.length + 40);
  let close = -1;
  if (/\bif\s*\(\s*!\s*$/.test(lead)) {
    const m = /^\s*\)/.exec(after);
    if (m) close = at + name.length + m[0].length;
  } else if (/\bif\s*\(\s*$/.test(lead)) {
    const m = new RegExp(`^\\s*(?:===?)\\s*${NULL_WORD}\\s*\\)`).exec(after);
    if (m) close = at + name.length + m[0].length;
  }
  return close >= 0 && branchHandles(branchBody(tail, close), isHandler);
}

// A fuzz driver generates inputs to break the code under test; it is a
// harness the way `tests/` and `benchmarks/` are (zod `scripts/compile-fuzz.ts`
// builds debug text for a failure report with `let code = ""; try { … } catch
// {}`). Decided on WORDS of the file name and the directory segments, so
// `fuzzy-matcher.ts` is not a fuzz driver. The one home for harness
// DIRECTORIES stays `HARNESS_DIR_RE` in src/core/scan-scope.js; a fuzz driver
// is a FILE by word, which that directory regex cannot express.
const FUZZ_WORDS = new Set(['fuzz', 'fuzzer', 'fuzzers', 'fuzzing']);
function isFuzzDriver(relPosix) {
  return relPosix.split('/').some((seg) => nameWords(seg.replace(/\.[A-Za-z0-9]+$/, '')).some((w) => FUZZ_WORDS.has(w)));
}

class ErrorSwallowModule extends BaseModule {
  constructor() {
    super(
      'errorSwallow',
      'Error Swallow — empty catch, .catch(noop), callback-err ignored, floating promises, global silent handlers',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    // Shared walk from BaseModule — honours --diff/--pr scoping (KI #104).
    const files = this._collectFiles(projectRoot, [...SOURCE_EXTS], EXTRA_EXCLUDES);

    if (files.length === 0) {
      result.addCheck('error-swallow:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('error-swallow:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s)`,
    });

    let issues = 0;
    this._neverRejects = createNeverRejects();
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('error-swallow:summary', true, {
      severity: 'info',
      message: `Error-swallow scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  // Returns true if the current line or the previous line carries a
  // `// error-ok` or `// gatetest-fire-and-forget` suppressor comment,
  // meaning the developer has documented that this specific swallow is
  // intentional.
  _isSuppressed(lines, lineIdx) {
    const line = lines[lineIdx] || '';
    const prev = lineIdx > 0 ? lines[lineIdx - 1] : '';
    const re = marker('error-ok', /\b(?:error-ok|gatetest-fire-and-forget)\b/);
    if (re.test(line) || re.test(prev)) return true;
    // A multi-line `catch {` whose FIRST body line is the marker comment:
    //
    //   } catch {
    //     // error-ok — partial snapshot is still useful for the dashboard
    //   }
    //
    // is the natural place to write the reason, and the self-scan of
    // 2026-09-13 found the rule reading only the catch line and the one
    // above it, so the documented swallow was reported anyway. Only a
    // line that OPENS the block qualifies, and only its first body line.
    if (/\bcatch\b[^{]*\{\s*$/.test(line)) {
      const next = lines[lineIdx + 1] || '';
      return re.test(next);
    }
    return false;
  }

  // Returns true when the `.catch(...)` on the current line is part of
  // a `void expression` statement — the explicit, idiomatic JS pattern
  // (also ESLint's `no-floating-promises` recommendation) for
  // intentional fire-and-forget. We walk back up to 2 lines looking
  // for a `void ` at statement start, stopping at a prior statement
  // boundary so we don't accidentally accept an unrelated `void` above.
  _isVoidFireAndForget(masked, lineIdx, col = -1) {
    if (col >= 0 && this._statementIsVoid(masked, lineIdx, col)) return true;
    for (let j = lineIdx; j >= Math.max(0, lineIdx - 2); j -= 1) {
      const trimmed = (masked[j] || '').trim();
      if (/^void\s+[\w$(]/.test(trimmed)) return true;
      // Hit a prior statement boundary — stop walking back. The
      // current line itself is allowed to end with `;` (the chain
      // we're checking).
      if (j !== lineIdx && /;\s*$/.test(trimmed)) return false;
    }
    return false;
  }

  /**
   * Does the statement the `.catch` at (lineIdx, col) ends START with `void`?
   * Walks back through the masked text with bracket balance, so a chain whose
   * callbacks span lines (`void p.finally(() => { ...; }).catch(() => undefined)`)
   * is read as ONE statement; the first `;` at depth zero, or an unbalanced
   * opening bracket, is the start. At most 60 lines back.
   */
  _statementIsVoid(masked, lineIdx, col) {
    const from = Math.max(0, lineIdx - 60);
    const text = [...masked.slice(from, lineIdx), (masked[lineIdx] || '').slice(0, col)].join('\n');
    let depth = 0;
    let start = 0;
    for (let p = text.length - 1; p >= 0; p -= 1) {
      const ch = text[p];
      if (ch === ')' || ch === '}' || ch === ']') depth += 1;
      else if (ch === '(' || ch === '{' || ch === '[') {
        if (depth === 0) { start = p + 1; break; }
        depth -= 1;
      } else if (ch === ';' && depth === 0) { start = p + 1; break; }
    }
    return /^\s*void\s+[\w$(]/.test(text.slice(start));
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    const relPosix = rel.replace(/\\/g, '/');
    // Another project's build copied into the repo (src/core/vendored.js):
    // every finding in this file is a warning that says whose code it is.
    this._vendored = { rel, bundle: vendoredBundle(projectRoot, relPosix, content) };
    // A benchmark is the same KIND of code as a test: a harness, not something
    // that ships. `HARNESS_DIR_RE` is the engine's single definition of that
    // (src/core/scan-scope.js) — this module used to know only about tests, so
    // zod's `packages/zod/src/v3/benchmarks/` measured the throw path 22 times
    // and was told 22 times that it had erased an error.
    const isHarness = this._isTestPath(relPosix) || HARNESS_DIR_RE.test(relPosix) || isFuzzDriver(relPosix);
    const lines = content.split(/\r?\n/);
    // Masked copy (string, regex and comment CONTENT blanked, offsets
    // preserved): every pattern below matches on it, and the structural
    // analysis in guarded-catch reads it. Built once per file. Found by
    // self-scan 2026-09-04: the doc comment at the top of guarded-catch.js
    // shows `try { await db.commit(); } catch {}` as the example of a genuine
    // swallow, and this module reported it — twice, at ERROR.
    const masked = this._maskedLines(content);
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];      // raw: only what lives inside quotes
      const code = masked[i] || ''; // masked: every pattern match
      if (!code.trim()) continue;

      // 1. Empty catch block — `catch (err) {}` or `catch {}` on one
      //    line, OR `catch (err) {` followed immediately by `}`.
      const catchOnLine = code.match(/\bcatch\s*(?:\(([^)]*)\))?\s*\{/);
      if (catchOnLine && !this._isSuppressed(lines, i)) {
        const block = this._collectBlockBody(masked, lines, i, catchOnLine.index);
        // `body` is the raw text between the braces; `code` the same text with
        // comments and strings blanked — a comment-only catch is one whose
        // body is not empty but whose code is.
        const isBareEmpty = block.closed && block.body === '';
        const isCommentOnly = block.closed && !isBareEmpty && block.code === '';
        if (isBareEmpty && eslintWaivesNoEmpty(lines)) {
          // The author waived ESLint's `no-empty` for this catch by name.
        } else if (isBareEmpty || isCommentOnly) {
          // Is the failure observable by the code around the catch? A
          // fallthrough alternative, or a target the next statement tests, is
          // a handled branch rather than a swallow. Only worth asking about a
          // bare empty catch that would otherwise block.
          // `lines` (raw) goes along for the DOCUMENTED judgement: the mask
          // has blanked every comment, and a comment is exactly what it reads.
          let guard = (isBareEmpty && !isHarness)
            ? classifyEmptyCatch(masked, i, catchOnLine.index, lines)
            : { guarded: false };
          if (isBareEmpty && !isHarness && !guard.guarded) guard = this._toleratedEmptyCatch(masked, i, catchOnLine.index);
          issues += this._flag(
            result,
            `error-swallow:empty-catch:${rel}:${i + 1}`,
            this._emptyCatchDetails({ rel, line: i + 1, isHarness, isBareEmpty, guard }),
          );
        } else if (block.closed && this._isLogAndEat(block.code)) {
          // WARNING, not blocking (issue #633): a logger call is evidence the
          // author chose fail-soft-and-log on purpose, a materially
          // different risk than a catch with no trace at all. That's still
          // `empty-catch`/`catch-noop` above, unchanged at `error`.
          issues += this._flag(result, `error-swallow:log-and-eat:${rel}:${i + 1}`, {
            severity: isHarness ? 'info' : 'warning',
            file: rel,
            line: i + 1,
            message: `${rel}:${i + 1} catch block only logs and does not re-throw — visible in logs but invisible to callers, breaks downstream error handling`,
            suggestion: 'Either re-throw after logging, call `next(err)` in Express, or convert to a typed Result. Don\'t pretend the operation succeeded.',
          });
        }
        if (block.closed && !isHarness) {
          const forgot = this._destructiveThenForget(masked, i, block);
          if (forgot) {
            issues += this._flag(result, `error-swallow:destructive-then-forget:${rel}:${i + 1}`, {
              severity: 'error',
              file: rel,
              line: i + 1,
              message: `${rel}:${i + 1} a failed ${forgot.call}() is caught without stopping, then the record that tracks it is deleted at line ${forgot.deleteLine} — the resource is orphaned and reported as gone`,
              suggestion: 'Return or throw from the catch, and delete the tracking record only on the success path (ideally after verifying the resource is really gone).',
            });
          }
        }
      }

      // 2. `.catch(() => {})` / `.catch(() => null)` / `.catch(noop)`
      // Suppressed when the chain is part of a `void expression`
      // statement — the idiomatic JS fire-and-forget pattern.
      const catchNoop = noopCatchAt(code, line, /\.catch\s*\(\s*(?:\(\s*\w*\s*\)|\w+)?\s*=>\s*(?:\{\s*\}|null|undefined|false|void\s+0)\s*\)/);
      if (catchNoop && !this._isSuppressed(lines, i) && !this._isVoidFireAndForget(masked, i, catchNoop.index)) {
        // The sentinel idiom (issue #769): a catch that RETURNS a value
        // (null/undefined/false — never a bare `{}` noop, which returns
        // nothing meaningful) is not a swallow if the caller actually reads
        // that value. Checked before the older stored-reference/rethrow/
        // cleanup guards so a consumed sentinel is never mis-labelled as one
        // of those shapes.
        const returnsSentinel = /=>\s*(?:null|undefined|false|void\s+0)\s*\)$/.test(catchNoop[0]);
        const sentinelGuard = (!isHarness && returnsSentinel) ? this._consumedSentinelGuard(masked, i, catchNoop) : { guarded: false };
        const guard = isHarness
          ? { guarded: false }
          : (sentinelGuard.guarded ? sentinelGuard : this._catchNoopGuard(masked, i, catchNoop, file, content));
        // The function tests the sentinel itself (issue #25404): the absent
        // value is handled where it is read, so there is nothing to report.
        const tested = !isHarness && returnsSentinel && this._sentinelIsTested(masked, i, catchNoop);
        if (!tested) issues += this._flag(result, `error-swallow:catch-noop:${rel}:${i + 1}`, this._catchNoopDetails({
          rel,
          line: i + 1,
          isHarness,
          guard,
          commentOnly: catchNoop.commentOnly,
          what: catchNoop.commentOnly ? 'has `.catch(() => { /* comment */ })` — a comment documents intent, it does not handle the error' : 'has `.catch(() => {})` or equivalent',
          suggestion: 'Replace with `.catch((err) => log.error({ err }, "context"))` and either rethrow or surface a typed error. If this is intentional fire-and-forget, use `void promise` (the JS idiom) or add `// gatetest-fire-and-forget` on the line above.',
        }));
      }
      // `.catch(noop)` / `.catch(ignore)` / `.catch(() => { /* ignore */ })`
      // — same void-prefix suppression applies.
      const catchNamedNoop = noopCatchAt(code, line, /\.catch\s*\(\s*(?:noop|ignore|swallow|_)\s*\)/);
      if (catchNamedNoop && !this._isSuppressed(lines, i) && !this._isVoidFireAndForget(masked, i, catchNamedNoop.index)) {
        const guard = isHarness ? { guarded: false } : this._catchNoopGuard(masked, i, catchNamedNoop, file, content);
        issues += this._flag(result, `error-swallow:catch-noop:${rel}:${i + 1}`, this._catchNoopDetails({
          rel,
          line: i + 1,
          isHarness,
          guard,
          what: 'passes a known noop (`noop`/`ignore`/`swallow`/`_`) to `.catch()`',
          suggestion: 'Give the handler a real body, or use `void promise` for fire-and-forget, or add `// gatetest-fire-and-forget`.',
        }));
      }

      // 2c. `.catch((e) => { logger.warn(e); })` — a ONE-LINE arrow body that
      // is only logger calls (the same `_isLogAndEat` test the try/catch
      // rule uses). Deliberately narrow: `[^{}]*` does not cross a nested
      // brace, so a multi-line or non-trivial handler body falls through
      // unclaimed rather than being misread. This is `log-and-eat`, not
      // `catch-noop` — the rejection IS visible, just not to the caller —
      // so it shares that rule's WARNING severity (issue #633).
      if (!catchNoop && !catchNamedNoop && !this._isSuppressed(lines, i) && !this._isVoidFireAndForget(masked, i)) {
        const catchLoggerOnly = code.match(/\.catch\s*\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*\{([^{}]*)\}\s*\)/);
        if (catchLoggerOnly && this._isLogAndEat(catchLoggerOnly[1])) {
          issues += this._flag(result, `error-swallow:log-and-eat:${rel}:${i + 1}`, {
            severity: isHarness ? 'info' : 'warning',
            file: rel,
            line: i + 1,
            message: `${rel}:${i + 1} \`.catch()\` handler only logs and does not re-throw — visible in logs but invisible to callers, breaks downstream error handling`,
            suggestion: 'Either re-throw after logging or surface a typed error to the caller. If this is intentional fire-and-forget, use `void promise` or add `// gatetest-fire-and-forget`.',
          });
        }
      }

      // 3. Global silent handlers — the call shape on the masked line, the
      //    event name from inside the quotes on the raw one.
      const handlerOpen = code.match(/process\.on\s*\(\s*['"`]/);
      const globalHandler = handlerOpen
        && line.slice(handlerOpen.index + handlerOpen[0].length).match(/^(uncaughtException|unhandledRejection)['"`]/);
      if (globalHandler && !this._isSuppressed(lines, i)) {
        // Look at next ~8 lines for a throw/exit/log-with-rethrow
        const windowText = masked.slice(i, Math.min(masked.length, i + 10)).join('\n');
        const hasExit = /\bprocess\.exit\s*\(/.test(windowText);
        const hasThrow = /\bthrow\b/.test(windowText);
        if (!hasExit && !hasThrow) {
          issues += this._flag(result, `error-swallow:global-silent-handler:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            event: globalHandler[1],
            message: `${rel}:${i + 1} attaches a \`process.on('${globalHandler[1]}', ...)\` handler that doesn't re-throw or exit — crashes become silent`,
            suggestion: 'Log with structured context, then `process.exit(1)` or rethrow. A silent `uncaughtException` handler turns every crash into data corruption.',
          });
        }
      }

      // 4. Node-callback `(err, ...) => { ... }` / `function (err, ...) { }`
      //    that doesn't branch on err. The classic `function` form is how
      //    every legacy Mongo/Redis/fs API takes its callback — the
      //    arrow-only regex missed all of them (2026-08-18 audit residue).
      //    Conservative: only flag if the callback BODY never mentions
      //    `err`, scanning to the brace-balanced end of the callback (the
      //    old fixed 5-line window false-fired on bodies that handle the
      //    error on line 6+). We look ONLY after the opening brace to
      //    avoid counting the param itself.
      const nodeCb = code.match(/\(\s*(err|error)\s*,\s*[^)]+\)\s*=>\s*\{/)
        || code.match(/function\s*(?:[A-Za-z_$][\w$]*\s*)?\(\s*(err|error)\s*,\s*[^)]+\)\s*\{/);
      if (nodeCb && !this._isSuppressed(lines, i)) {
        const errName = nodeCb[1];
        // Body starts right after the `{` on this line; scan until the
        // callback's braces balance (capped at 60 lines for pathological
        // files — a longer body that still never says `err` has earned it).
        const braceOffset = code.indexOf('{', nodeCb.index + nodeCb[0].length - 1);
        const sameLineBody = braceOffset >= 0 ? code.slice(braceOffset + 1) : '';
        const bodyLines = [sameLineBody];
        let depth = 1;
        for (const ch of sameLineBody) {
          if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
        }
        for (let k = i + 1; k < Math.min(masked.length, i + 61) && depth > 0; k += 1) {
          bodyLines.push(masked[k]);
          for (const ch of masked[k]) {
            if (ch === '{') depth += 1;
            else if (ch === '}') { depth -= 1; if (depth === 0) break; }
          }
        }
        const bodyWindow = bodyLines.join('\n');
        const mentionsErr = new RegExp(`\\b${errName}\\b`).test(bodyWindow);
        if (!mentionsErr) {
          issues += this._flag(result, `error-swallow:callback-err-ignored:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            message: `${rel}:${i + 1} Node-style callback \`(${errName}, ...)\` never references \`${errName}\` — every error is dropped`,
            suggestion: `Branch on \`if (${errName}) { /* handle or rethrow */ }\` or, better, promisify the API.`,
          });
        }
      }

      // 5. Floating promise heuristic — statement-level call to a
      //    known promise-returning method, NOT preceded by `await`,
      //    `return`, `void`, `=` etc., and NOT followed on the same
      //    line by `.then(` or `.catch(`. Deliberately narrow.
      if (!isHarness) {
        const flt = code.match(/^(\s*)([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.([A-Za-z_$][\w$]*)\s*\(/);
        if (flt && !this._isSuppressed(lines, i)) {
          const indent = flt[1];
          const receiver = flt[2];
          const method = flt[3];
          const topLevel = receiverTopLevel(receiver).toLowerCase();
          // Skip well-known sync receivers (res.send, app.delete, ctx.body,
          // stream.write, logger.send, etc.) — these would produce a flood
          // of false positives on any Express / Koa / Fastify / Hapi app.
          if (SYNC_RECEIVER_NAMES.has(topLevel)) continue;
          // Collection/cookie .delete() guard: Map/Set/WeakMap.delete(key) and
          // cookieStore.delete(name) return a boolean/void, not a promise, and
          // take a BARE KEY. An ORM delete (prisma.user.delete({where:{id}}))
          // takes an OBJECT LITERAL. So only treat `.delete(` as promise-ish
          // when its first argument opens with `{`. Kills the Map/Set/cookie
          // false-positive class without losing real floating DB deletes.
          if (method.toLowerCase() === 'delete') {
            const afterOpen = code.slice(flt.index + flt[0].length).trimStart();
            if (!afterOpen.startsWith('{')) continue;
          }
          if (PROMISE_METHOD_HINTS.includes(method.toLowerCase())) {
            // Prefix check — is the statement preceded by await/return/void/= ?
            const before = code.slice(0, flt.index + indent.length);
            const head = code.slice(flt.index + indent.length);
            const prevNonWs = before.trim();
            const looksAwaited = /\b(?:await|return|void|yield)\s*$/.test(prevNonWs)
              || /[=!?([,]\s*$/.test(prevNonWs);
            const chained = /\.(?:then|catch|finally)\s*\(/.test(head);
            if (!looksAwaited && !chained) {
              issues += this._flag(result, `error-swallow:floating-promise:${rel}:${i + 1}`, {
                severity: 'warning',
                file: rel,
                line: i + 1,
                method,
                message: `${rel}:${i + 1} calls \`.${method}()\` without \`await\` / \`.then(...)\` / \`.catch(...)\` — a rejection here becomes an unhandled promise rejection`,
                suggestion: `Add \`await\` if this is inside an async function, or chain \`.catch()\` to handle the rejection.`,
              });
            }
          }
        }
      }
    }

    this._result = result;
    if (!isHarness) issues += this._compensationScope(masked, lines, rel);
    return issues;
  }

  _compensationScope(masked, lines, rel) {
    // A catch / finally / .catch is the precondition of every kind: skip the rest of the work without one.
    if (!masked.some((l) => /\b(?:catch|finally)\b/.test(l))) return 0;
    const WHY = {
      between: (f) => `\`${f.callee}\` is created, then an \`await\` at line ${f.throwLine} can throw before the try at line ${f.tryLine} that undoes it with \`${f.undo}\`: the undo never runs and the resource is orphaned`,
      after: (f) => `\`${f.callee}\` runs after the compensating try at line ${f.tryLine} (\`${f.undo}\`) and is covered by no undo: if the await at line ${f.throwLine} throws, what the try created stays behind (a failed REVOKE leaves the database open to PUBLIC)`,
      swallowed: (f) => `the undo \`${f.callee}\` has its own failure swallowed: when the delete fails the orphan stays and nothing records it`,
      unchecked: (f) => `NOT CHECKED: \`${f.callee}\` is created, an await at line ${f.throwLine} can throw before the try at line ${f.tryLine}, and the undo \`${f.undo}\` is a helper whose calls go deeper than the three levels this reads, so whether it undoes this resource is unknown`,
    };
    let findings;
    try {
      findings = compensationScopeFindings(masked, lines);
    } catch (err) {
      // A throw (or a file over the work cap) is this FILE not checked for compensation, never a crash of the whole module.
      this._flag(this._result, `error-swallow:compensation-unchecked:${rel}:1`, {
        severity: 'info', file: rel, line: 1,
        // compensation-scope.js marks its own budget errors (line cap, step cap) with SCOPE_BUDGET_CODE: their text is authored, so it stays
        ...failureDetails(err && err.code === SCOPE_BUDGET_CODE ? `NOT CHECKED for compensation scope: ${err.message}` : 'NOT CHECKED for compensation scope.', err),
        suggestion: 'The other error-swallow rules ran on this file; only the compensation analysis was skipped.',
      });
      return 0;
    }
    let n = 0;
    for (const f of findings) {
      const unchecked = f.kind === 'unchecked';
      const flagged = this._flag(this._result, `error-swallow:compensation-${f.kind}:${rel}:${f.line}`, {
        severity: unchecked ? 'info' : 'warning', file: rel, line: f.line, message: WHY[f.kind](f),
        suggestion: f.kind === 'swallowed'
          ? 'Log the failed undo by resource name and record it for a reconciler; never `.catch(() => {})` a delete that cleans up after a failure.'
          : 'Put the create inside the try (or register the undo BEFORE the create runs) and make the undo idempotent (DROP ... IF EXISTS).',
      });
      if (!unchecked) n += flagged;
    }
    return n;
  }

  /**
   * Issue #769 (AlecRae cross-test, GT-17): `.catch(() => null)` /
   * `.catch(() => undefined)` / `.catch(() => false)` return a SENTINEL —
   * unlike a bare `.catch(() => {})`, the resolved value carries information
   * ("this failed"). When the caller actually reads that value, the pattern
   * is the documented idiom (`const u = await load().catch(() => null); if
   * (!u) return 404;`), not a swallow — 69 of AlecRae's 600 blocking findings
   * were exactly this. Three shapes, checked on the masked text:
   *
   *   same-statement   the call is immediately followed, in the same
   *                     statement, by `?? DEFAULT` or `|| fallback` — the
   *                     nullish/logical operator IS the read.
   *                     `const v = (await get().catch(() => undefined)) ??
   *                     DEFAULT;`
   *   direct-operand    nothing is assigned; the call is itself the
   *                     condition of an `if (`/`if (!` or the expression of
   *                     a `return` — the value is consumed on the spot.
   *   property value    the call is the value of an object property
   *                     (`defaultBranch: await getDefaultBranch(o, r).catch(()
   *                     => null),`) — the sentinel travels to whoever reads
   *                     the object, typed as nullable.
   *   assignment        `const/let/var NAME = …catch(...)` or a plain
   *                     `NAME = …catch(...)`, and NAME is READ — any
   *                     reference that is not itself an assignment target —
   *                     within the next dozen lines: a condition, `?.`, a
   *                     ternary, `||`/`??` on either side, a `return`, a call
   *                     argument, an object shorthand. `const u = await
   *                     load().catch(() => null); if (!u) return 404;`
   *                     Measured 2026-10-02 on Gluecron: 16 consumed
   *                     sentinels blocked because the read was `body?.get()`,
   *                     `refWrite ? … : 0`, `config.x || viewerIsAdmin`, a
   *                     `{ defaultBranch }` shorthand, or a plain
   *                     `prRisk = await …; if (!prRisk)` re-assignment.
   *
   * A sentinel assigned but never read again (`const r = await
   * fetch().catch(() => null); res.json({ ok: true });`) matches none of
   * these and keeps blocking — the value was thrown away, not consumed.
   */
  _consumedSentinelGuard(masked, lineIdx, match) {
    const mline = masked[lineIdx] || '';
    const before = mline.slice(0, match.index);
    const rest = mline.slice(match.index + match[0].length);

    // same-statement: `) ?? DEFAULT` / `) || fallback` right after the call
    // closes (any wrapping parens from `(await x.catch(...))` close first).
    if (/^\s*(?:\)\s*)*(?:\?\?|\|\|)\s*(?:\S|$)/.test(rest)) {
      return { guarded: true, shape: 'consumed-sentinel', context: 'the following `??`/`||`' };
    }

    // direct-operand: nothing assigned — the call itself is the `if (`
    // condition or the `return` expression.
    // direct-operand. `before` holds the whole callee (`if (!(await
    // s.isVisible()`), so an `if` whose paren is still open at the catch has
    // the call inside its condition — `if (!(await x.catch(() => false)))
    // continue;` included.
    const depth = (before.match(/\(/g) || []).length - (before.match(/\)/g) || []).length;
    if (/^\s*(?:\}\s*else\s+)?if\s*\(/.test(before) && depth >= 1) {
      return { guarded: true, shape: 'consumed-sentinel', context: 'the `if` condition' };
    }
    // A type-only tail (`as T`, `satisfies T`, `!`) does not change that the
    // value is returned: `return (await r.json().catch(() => null)) as T | null;`.
    if (/^\s*return\s/.test(before) && returnTailIsTypeOnly(rest)) {
      return { guarded: true, shape: 'consumed-sentinel', context: 'the `return` expression' };
    }

    // property value: `key: await f().catch(() => null),` on its own line of
    // an object literal (`before` opens with the key).
    const prop = before.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:await\s+)?[A-Za-z_$(]/);
    if (prop && /^\)*\s*(?:[,}]|$)/.test(rest)) {
      return { guarded: true, shape: 'consumed-sentinel', context: `the \`${prop[1]}\` property` };
    }

    // Promise.all element: `const [a, b] = await Promise.all([ f(),
    // g().catch(() => null), ]);` — the sentinel lands in a destructured
    // slot the caller reads, exactly like an assignment.
    // The array is found by bracket balance, not distance: an element can be
    // a 10-line query chain (Gluecron health-score.ts).
    if (/^\)*\s*(?:,\s*)?$/.test(rest)) {
      const opener = this._enclosingArrayOpen(masked, lineIdx, before);
      if (opener && /\bPromise\.(?:all|allSettled)\s*\(\s*$/.test(opener.head)) {
        return { guarded: true, shape: 'consumed-sentinel', context: 'a `Promise.all` result', consumerLine: opener.line + 1 };
      }
    }

    // A call that spans lines (`const x = await f(\n a,\n b\n).catch(...)`)
    // keeps its assignment on the line where the call's parens open; walk
    // back to it so the assignment shape below sees the statement head.
    // A chain continued on its own line (`await getFlag(F)\n  .then(…)\n
    // .catch(() => false);`) belongs to the statement above it the same way.
    const head = this._statementHead(masked, lineIdx, before);

    // verdict map: `const ok = await Promise.all(xs.map((x) => x.run().catch(()
    // => false)))` — the sentinel is one slot of a result the caller reads.
    const mapped = this._mappedPromiseAll(masked, lineIdx, rest);
    if (mapped) return mapped;

    // assignment: `const/let/var NAME = …` or `NAME = …` — scan the rest of
    // this statement plus the next dozen lines for a read of NAME, so the
    // finding can cite the exact consumer line. A read is any reference that
    // is not a property of something else (`obj.NAME`) and not itself the
    // target of a new assignment (`NAME = other`).
    const asgMatch = head.match(SENTINEL_ASSIGN_RE);
    const asg = asgMatch ? [asgMatch[0], asgMatch[1] || asgMatch[2]] : null;
    // A member target (`out.baseSha = await f().catch(() => null)`,
    // `this.cache = …`) stores the sentinel on an object that outlives the
    // statement: the caller reads it through that object, so there is no local
    // name to chase and the value is consumed by construction.
    if (asg && /[.]/.test(asg[1])) {
      // Consumed only if THAT member is read later, like a local: `o.paid =
      // await charge(o).catch(() => null)` with `o.paid` never read again is a
      // swallowed charge. `this.x` is read from other methods, so the whole
      // file is searched for those; any other object, the next 40 lines.
      const target = asg[1].replace(/\?\./g, '.').replace(/[.$]/g, '\\$&');
      const readRe = new RegExp(`(?<![\\w$.])${target}(?![\\w$])(?!\\s*=(?![=>]))`);
      const lastLine = /^(?:this|self)\./.test(asg[1]) ? masked.length : Math.min(masked.length, lineIdx + SENTINEL_READ_LINES);
      const firstLine = /^(?:this|self)\./.test(asg[1]) ? 0 : lineIdx;
      for (let k = firstLine; k < lastLine; k += 1) {
        if (k === lineIdx) { if (readRe.test(rest)) return { guarded: true, shape: 'consumed-sentinel', context: asg[1], consumerLine: k + 1 }; continue; }
        if (readRe.test(masked[k] || '')) return { guarded: true, shape: 'consumed-sentinel', context: asg[1], consumerLine: k + 1 };
      }
      return { guarded: false };
    }
    if (asg) {
      const name = asg[1].replace(/\$/g, '\\$');
      const readRe = new RegExp(`(?<![\\w$.])${name}(?![\\w$])(?!\\s*=(?![=>]))`);
      if (readRe.test(rest)) {
        return { guarded: true, shape: 'consumed-sentinel', context: name, consumerLine: lineIdx + 1 };
      }
      for (let k = lineIdx + 1; k < Math.min(masked.length, lineIdx + SENTINEL_READ_LINES); k += 1) {
        if (readRe.test(masked[k] || '')) {
          return { guarded: true, shape: 'consumed-sentinel', context: name, consumerLine: k + 1 };
        }
      }
    }

    // A `let` predicate assigned in a nested block and READ AS A CONDITION
    // further down (`let ok = f(); if (!ok) { ok = await g().catch(() => false); }
    // ... disabled={!ok} ... ok ? a : b`). The handler is a fail-closed default
    // for the predicate, not a swallow. Condition reads only, within 150 lines.
    if (asg && returnsBooleanSentinel(match[0])) {
      const name = asg[1].replace(/\$/g, '\\$');
      const cond = new RegExp(
        `(?:!\\s*|\\bif\\s*\\([^)\\n]*|&&\\s*|\\|\\|\\s*)(?<![\\w$.])${name}(?![\\w$])|(?<![\\w$.])${name}(?![\\w$])\\s*(?:\\?(?![.?])|&&|\\|\\|)`,
      );
      for (let k = lineIdx + 1; k < Math.min(masked.length, lineIdx + 151); k += 1) {
        if (cond.test(masked[k] || '')) {
          return { guarded: true, shape: 'consumed-sentinel', context: `${name} (read as a condition)`, consumerLine: k + 1 };
        }
      }
    }

    return { guarded: false };
  }

  /**
   * Is the promise `n` (an escaped name) an element of a `Promise.race` /
   * `all` / `allSettled` / `any` call in the lines after the noop catch? The
   * race observes its rejection: the noop only stops an unhandled-rejection
   * report for the loser that settles after the winner. The element is read
   * up to the call's closing bracket by balance, within forty lines.
   */
  _racedLater(masked, lineIdx, n) {
    const tail = masked.slice(lineIdx + 1, lineIdx + 41).join('\n');
    const call = /\bPromise\.(?:race|all|allSettled|any)\s*\(\s*\[/g;
    const inElement = new RegExp(`(?<![\\w$.])${n}(?![\\w$])`);
    let m;
    while ((m = call.exec(tail))) {
      let depth = 1;
      let i = m.index + m[0].length;
      for (; i < tail.length && depth > 0; i += 1) {
        if (tail[i] === '[') depth += 1;
        else if (tail[i] === ']') depth -= 1;
      }
      if (inElement.test(tail.slice(m.index + m[0].length, i))) return true;
    }
    return false;
  }

  /**
   * The line holding a statement's head. A call that spans lines (`const x =
   * await f(\n a,\n b\n).catch(...)`) keeps its assignment on the line where
   * the call's parens open; a chain continued on its own line belongs to the
   * statement above it the same way. Walks back at most twelve lines.
   */
  _statementHead(masked, lineIdx, before) {
    const balance = (t) => (t.match(/\)/g) || []).length - (t.match(/\(/g) || []).length;
    let head = before;
    let probe = masked[lineIdx] || '';
    let open = balance(before);
    for (let k = lineIdx - 1; k >= Math.max(0, lineIdx - 12); k -= 1) {
      if (open <= 0 && !/^\s*[.)?:]/.test(probe)) break;
      const prev = masked[k] || '';
      open += balance(prev);
      head = prev;
      probe = prev;
    }
    return head;
  }

  /**
   * `const results = await Promise.all(\n xs.map((x) =>\n x.run().catch(() =>
   * false),\n ),\n);` followed by a read of `results`: the sentinel is the
   * element value of a result the caller consumes (a health verdict). The
   * catch must end its statement as a `.map` callback's expression body, the
   * `.map` must sit inside a `Promise.all(` within a few lines, and that call
   * must be assigned to a name read in the next lines, or returned.
   */
  _mappedPromiseAll(masked, lineIdx, rest) {
    if (!/^\)*\s*(?:,\s*)?$/.test(rest)) return null;
    let mapLine = -1;
    for (let k = lineIdx; k >= Math.max(0, lineIdx - 3); k -= 1) {
      if (/\.map\s*\(/.test(masked[k] || '')) { mapLine = k; break; }
    }
    if (mapLine < 0) return null;
    for (let k = mapLine; k >= Math.max(0, mapLine - 3); k -= 1) {
      const text = masked[k] || '';
      if (!/\bPromise\.(?:all|allSettled)\s*\(/.test(text)) continue;
      if (/^\s*return\b/.test(text)) return { guarded: true, shape: 'consumed-sentinel', context: 'a returned `Promise.all` result', consumerLine: k + 1 };
      const asg = text.match(SENTINEL_ASSIGN_RE);
      const name = asg && (asg[1] || asg[2]);
      if (!name || /[.]/.test(name)) return null;
      const readRe = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])(?!\\s*=(?![=>]))`);
      for (let j = lineIdx + 1; j < Math.min(masked.length, lineIdx + SENTINEL_READ_LINES); j += 1) {
        if (readRe.test(masked[j] || '')) return { guarded: true, shape: 'consumed-sentinel', context: name, consumerLine: j + 1 };
      }
      return null;
    }
    return null;
  }

  /**
   * Does the function itself HANDLE the sentinel the catch returns? The
   * binding (`const data = await res.json().catch(() => null)`) is read after
   * the statement. Quiet only when its FIRST reference, in the same function
   * scope, is `if (!data)` / `if (data == null)` (`=== null`, `=== undefined`)
   * and that branch visibly handles the absence: it throws, returns an error
   * response (`return res.status(404)…`, `{ status: 500 }`, `{ error }`),
   * calls a logger or reporter, or returns from a function that is not a
   * request handler (a bare `return;` in a handler is a silent 200). Every
   * other shape (an empty branch, `?.`, `||`, `&&`, `??`, a ternary, `typeof`,
   * a bare argument) stays reported as the checked-return idiom warning:
   * downgrade, never suppress. A reference inside a nested closure is not the
   * test, and a shadowing inner binding is not a reference. The scan stops
   * when the declaring block closes and reads at most `SENTINEL_CHECK_LINES`.
   */
  _sentinelIsTested(masked, lineIdx, match) {
    const before = (masked[lineIdx] || '').slice(0, match.index);
    const asg = this._statementHead(masked, lineIdx, before).match(SENTINEL_ASSIGN_RE);
    const name = asg && asg[1];
    if (!name) return false;
    const tail = masked.slice(lineIdx + 1, lineIdx + SENTINEL_CHECK_LINES).join('\n');
    const at = firstScopedReference(tail, name);
    if (at < 0) return false;
    const isHandler = isRequestHandler(masked, lineIdx, before);
    return firstReferenceHandles(tail, at, name, isHandler);
  }

  /** The `[` enclosing the text before the catch (up to 60 lines back): its line and the text before it, or null. */
  _enclosingArrayOpen(masked, lineIdx, before) {
    let depth = 0;
    for (let k = lineIdx; k >= Math.max(0, lineIdx - 60); k -= 1) {
      const text = k === lineIdx ? before : (masked[k] || '');
      for (let j = text.length - 1; j >= 0; j -= 1) {
        if (text[j] === ']') depth += 1;
        else if (text[j] === '[') {
          if (depth === 0) return { line: k, head: text.slice(0, j) };
          depth -= 1;
        }
      }
    }
    return null;
  }

  /**
   * Is the rejection a `.catch(noop)` drops still observable, or already
   * subsumed? Measured 2026-09-05 on nest, trpc and prisma — 30 blocking
   * `catch-noop` findings, 25 of them one of three shapes. Text analysis on
   * the masked file; the answer is a downgrade, never a suppression.
   *
   *   stored-reference  the receiver is a bare reference (`this.connectionPromise`,
   *                     `connectPromise?`) that the file `await`s / `return`s /
   *                     `.then`s elsewhere. `.catch()` returns a NEW promise; the
   *                     stored one still rejects for whoever awaits it, so the
   *                     noop handler only marks the rejection as observed. nest
   *                     `client-redis.ts:129`: `this.connectionPromise =
   *                     Promise.reject(...); this.connectionPromise.catch(() => {})`
   *                     with `return this.connectionPromise` in `connect()`.
   *   rethrow           the next statement is a `throw`. prisma
   *                     `supabase-runtime.ts:72`: `await conn.destroy(err).catch(()
   *                     => undefined); throw err;` — the function is already
   *                     failing with the primary cause.
   *   cleanup           the callee is a teardown verb, or the call sits inside a
   *                     `finally` / a teardown function (`isTeardownName`). prisma
   *                     `control.ts:39` `await this.client.end().catch(() => {})`
   *                     inside `close()`; trpc `wsClient.ts:76` `this.close().catch(()
   *                     => null)` from an inactivity timer.
   *
   * A `const p = db.commit(); p.catch(() => {})` whose `p` is never read again
   * is NOT a stored reference — nothing awaits it — and keeps blocking; so does
   * `db.commit().catch(() => {})` anywhere but a `finally` or a teardown.
   */
  _catchNoopGuard(masked, lineIdx, match, file, content) {
    const mline = masked[lineIdx] || '';
    const before = mline.slice(0, match.index);
    const rest = mline.slice(match.index + match[0].length);

    // rethrow: statement ends here and the next code line throws.
    if (/^\s*(?:;\s*)?$/.test(rest)) {
      for (let k = lineIdx + 1; k < Math.min(masked.length, lineIdx + 4); k += 1) {
        const next = masked[k] || '';
        if (!next.trim()) continue;
        if (/^\s*throw\b/.test(next)) return { guarded: true, shape: 'rethrow' };
        break;
      }
    }

    // cleanup that is not named like cleanup: an argv verb, a filesystem
    // remove, or a `mkdir -p` whose very next statement writes there.
    const stmt = this._statementBefore(masked, content, lineIdx, match.index);
    if (stmt) {
      if (ARGV_CLEANUP_RES.some((re) => re.test(stmt.raw))) {
        return { guarded: true, shape: 'argv-cleanup', context: 'an argv `--abort` / `worktree remove` / `rm`' };
      }
      const stmtCallee = this._calleeBefore(stmt.masked);
      const lower = stmtCallee ? stmtCallee.toLowerCase() : '';
      if (FS_REMOVE_CALLEES.has(lower)) return { guarded: true, shape: 'cleanup', context: `${stmtCallee}()` };
      if (MKDIR_CALLEES.has(lower) && /\brecursive\b/.test(stmt.masked) && this._writesWhereMkdirMade(masked, lineIdx, stmt.masked)) {
        return { guarded: true, shape: 'mkdir-before-write', context: `${stmtCallee}()` };
      }
    }

    if (isStreamCancel(before)) return { guarded: true, shape: 'cleanup', context: 'a stream `.cancel()`' };
    if (isIteratorClose(before)) return { guarded: true, shape: 'cleanup', context: 'an iterator `.return()`' };
    if (BODY_DRAIN_RE.test(before)) return { guarded: true, shape: 'body-drain' };

    // cleanup: `x.close().catch(...)` / `destroyPool(...).catch(...)`.
    const callee = this._calleeBefore(before);
    if (callee && isTeardownName(callee)) return { guarded: true, shape: 'cleanup', context: `${callee}()` };
    const context = enclosingContext(masked, lineIdx, match.index);
    if (context.finally) return { guarded: true, shape: 'cleanup', context: 'finally' };
    if (context.teardown) return { guarded: true, shape: 'cleanup', context: `${context.fn}()` };

    // stored reference, observed elsewhere in the file.
    const ref = before.match(/(?:^|[^\w$.)\]])([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\s*\??$/);
    if (ref && !/^(?:this|self|window|globalThis|Promise)$/.test(ref[1])) {
      const name = ref[1].replace(/\?\./g, '.');
      const n = `(?<![\\w$.])${name.replace(/[.$]/g, '\\$&')}(?![\\w$])`;
      const elsewhere = masked.filter((_, k) => k !== lineIdx).join('\n');
      const observed = new RegExp(`\\b(?:await|return|yield)\\s+${n}|${n}\\s*!?\\s*\\??\\.then\\s*\\(`).test(elsewhere);
      if (observed || this._racedLater(masked, lineIdx, n)) return { guarded: true, shape: 'stored-reference', context: name };
    }

    // callee-never-rejects: `audit({ … }).catch(() => {})` where `audit` is
    // an async function whose whole body is a non-rethrowing try/catch
    // (src/core/never-rejects.js). The call may span lines, so the callee is
    // read from the statement up to the `.catch`.
    if (file && this._neverRejects) {
      const upTo = [...masked.slice(Math.max(0, lineIdx - 40), lineIdx), before].join('\n');
      const called = this._calleeBefore(upTo, true);
      if (called && this._neverRejects(file, content, called)) {
        return { guarded: true, shape: 'callee-never-rejects', context: called };
      }
    }
    // documented best-effort: the author's comment on this very call says it is optional,
    // and the call mutates nothing (a commit, a charge, a write keeps blocking).
    if (stmt && !MUTATING_CALL_RE.test(`${stmt.masked} `)) {
      const note = bestEffortNote(stmt.rawLines, lineIdx);
      if (note) return { guarded: true, shape: 'documented', context: note.slice(0, 80) };
    }
    return { guarded: false };
  }

  /**
   * The statement a `.catch` ends, as raw and masked text up to the catch: walk
   * back (at most ten lines) to the line after the previous `;` / `{` / `}` /
   * blank line. Null when there is no source text to read.
   */
  _statementBefore(masked, content, lineIdx, col) {
    if (typeof content !== 'string') return null;
    if (!this._rawLinesCache || this._rawLinesCache.content !== content) {
      this._rawLinesCache = { content, lines: content.split(/\r?\n/) };
    }
    const raw = this._rawLinesCache.lines;
    // Paren balance, not line endings: an options-object argument line ends
    // in `}` and a call can continue on a `).exited.catch(` line.
    const balance = (t) => (t.match(/\)/g) || []).length - (t.match(/\(/g) || []).length;
    let start = lineIdx;
    let open = balance((masked[lineIdx] || '').slice(0, col));
    for (let k = lineIdx - 1; k >= Math.max(0, lineIdx - 12); k -= 1) {
      if (open <= 0 && !/^\s*[.)]/.test(masked[start] || '')) break;
      open += balance(masked[k] || '');
      start = k;
    }
    const cut = (arr) => [...arr.slice(start, lineIdx), (arr[lineIdx] || '').slice(0, col)].join('\n');
    return { raw: cut(raw), masked: cut(masked), rawLines: raw };
  }

  /** `await mkdir(dir, { recursive: true }).catch(...)` whose next statement writes under the same path. */
  _writesWhereMkdirMade(masked, lineIdx, mkdirStmt) {
    const open = mkdirStmt.indexOf('(');
    const ids = (mkdirStmt.slice(open + 1).match(/[A-Za-z_$][\w$]*/g) || []).filter((w) => !MKDIR_ARG_STOP.has(w) && w.length > 2);
    for (let k = lineIdx + 1; k < Math.min(masked.length, lineIdx + 4); k += 1) {
      const next = masked[k] || '';
      if (!next.trim()) continue;
      return WRITE_CALL_RE.test(next) && ids.some((w) => new RegExp(`(?<![\\w$.])${w.replace(/\$/g, '\\$')}(?![\\w$])`).test(next));
    }
    return false;
  }

  /**
   * A bare `catch {}` whose try body is one settle-wait or one filesystem
   * remove. Downgrade, never suppress: the finding stays with the reason.
   */
  _toleratedEmptyCatch(masked, lineIdx, catchIdx) {
    const tryInfo = tryBlockBefore(masked, lineIdx, catchIdx);
    if (!tryInfo) return { guarded: false };
    const body = tryInfo.body.trim().replace(/;\s*$/, '');
    if (body && !body.includes(';')) {
      if (SETTLE_WAIT_STMT_RE.test(body)) return { guarded: true, shape: 'tolerated-timeout' };
      if (FS_REMOVE_STMT_RE.test(body)) return { guarded: true, shape: 'cleanup', context: 'a filesystem remove' };
      if (isSingleCall(body, STDERR_WRITE_HEAD_RE)) return { guarded: true, shape: 'best-effort-notice' };
    }
    return this._optionalEnrichment(masked, tryInfo, lineIdx);
  }

  /** See MUTATING_CALL_RE: a read-shaped try assigning optional variables that later code tolerates absent. */
  _optionalEnrichment(masked, tryInfo, catchLine) {
    const body = tryInfo.body.trim();
    if (!body || MUTATING_CALL_RE.test(`${body} `)) return { guarded: false };
    const stmts = body.split(/;|\n/).map((x) => x.trim()).filter(Boolean);
    const assign = /^([A-Za-z_$][\w$]*)\s*=\s*(?!=)/;
    const targets = stmts.map((x) => assign.exec(x)).filter(Boolean).map((m) => m[1]);
    if (stmts.length > 3 || targets.length === 0) return { guarded: false };
    const head = masked.slice(Math.max(0, tryInfo.tryLine - 12), tryInfo.tryLine).join('\n');
    const tail = masked.slice(catchLine + 1, catchLine + 21).join('\n');
    for (const name of targets) {
      const n = name.replace(/\$/g, '\\$');
      const decl = new RegExp(`\\b(?:let|var)\\s+${n}\\b([^=;\\n]*)(=)?`).exec(head);
      if (!decl || (decl[2] && !/^\s*=\s*(?:undefined|null)\b/.test(decl[0].slice(decl[0].indexOf(name) + name.length)))) return { guarded: false };
      if (decl[1] && !/\bundefined\b|\bnull\b/.test(decl[1])) return { guarded: false };
      const uses = [...tail.matchAll(new RegExp(`(?<![\\w$])${n}(?![\\w$])`, 'g'))]
        .filter((u) => !/(?<!\.)\.\s*$/.test(tail.slice(0, u.index)));
      if (uses.length === 0) return { guarded: false };
      const tolerated = (u) => /\.\.\.\s*$/.test(tail.slice(Math.max(0, u.index - 6), u.index))
        || /^\s*(?:\?\.|\?\?|\|\||&&)/.test(tail.slice(u.index + name.length, u.index + name.length + 4))
        || /\b(?:if|while)\s*\(\s*!?\s*$/.test(tail.slice(Math.max(0, u.index - 12), u.index));
      if (!uses.every(tolerated)) return { guarded: false };
    }
    return { guarded: true, shape: 'optional-enrichment', target: targets[0] };
  }

  /**
   * `await this.client.end()` → `end`; `ownedDispose?.()` → `ownedDispose`; a
   * bare reference → null. With `bareOnly`, a method call (`x.audit()`) → null:
   * only a plain function name can be resolved to its definition.
   */
  _calleeBefore(before, bareOnly = false) {
    const t = before.trimEnd();
    if (!t.endsWith(')')) return null;
    let depth = 0;
    let p = t.length - 1;
    for (; p >= 0; p -= 1) {
      if (t[p] === ')') depth += 1;
      else if (t[p] === '(') { depth -= 1; if (depth === 0) break; }
    }
    if (p <= 0) return null;
    const head = t.slice(0, p);
    // Read backwards, not with a regex: a long identifier or whitespace run
    // made the unanchored `([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*$` quadratic.
    let end = head.trimEnd().length;
    if (head.slice(0, end).endsWith('?.')) end = head.slice(0, end - 2).trimEnd().length;
    let start = end;
    while (start > 0 && /[\w$]/.test(head[start - 1])) start -= 1;
    while (start < end && /\d/.test(head[start])) start += 1;
    if (start === end) return null;
    if (bareOnly && /\.\s*$/.test(head.slice(0, start))) return null;
    return head.slice(start, end);
  }

  _catchNoopDetails({ rel, line, isHarness, guard, commentOnly, what, suggestion }) {
    const at = `${rel}:${line}`;
    if (guard && guard.guarded) {
      const why = {
        'stored-reference': `the promise is held in \`${guard.context}\`, which this file awaits or returns elsewhere — the noop handler only marks the rejection as observed`,
        rethrow: 'the next statement is a `throw`, so the function is already failing with its primary cause',
        'callee-never-rejects': `\`${guard.context}()\` catches its own errors and cannot reject, so this handler never runs — it is redundant, not a swallow`,
        cleanup: `this is teardown (${guard.context}) — the resource is being discarded and a failure to discard it has no consumer`,
        'argv-cleanup': `this is teardown by argv (${guard.context}) - an abort / worktree removal after the outcome is already decided, with no consumer for a failure to clean up`,
        documented: `the author's own comment on this call says it is optional ("${guard.context}") and the call mutates nothing`,
        'mkdir-before-write': `\`${guard.context}\` is followed by the write into the same path - a real failure to create the directory surfaces there`,
        'consumed-sentinel': guard.consumerLine
          ? `the returned sentinel is read at line ${guard.consumerLine} (\`${guard.context}\`) — the checked-return idiom, not a swallow`
          : `the returned sentinel is read by ${guard.context} in the same statement — the checked-return idiom, not a swallow`,
      }[guard.shape];
      return {
        severity: 'warning',
        file: rel,
        line,
        guarded: guard.shape,
        message: `${at} ${what}, but the rejection is not lost — ${why}`,
        suggestion: 'Not blocking. If the rejection carries information (a teardown that leaks, a connect that never succeeds), log it inside the handler instead of discarding it.',
      };
    }
    return {
      severity: isHarness || commentOnly ? 'warning' : 'error',
      file: rel,
      line,
      message: `${at} ${what} — Promise rejection is silently dropped`,
      suggestion,
    };
  }

  /**
   * The finding for an empty / comment-only catch, at the severity its
   * evidence supports.
   *
   *   error    a bare `catch {}` in shipped code whose failure nothing
   *            downstream can observe — the real swallow
   *   warning  a comment-only catch (a comment documents intent, it does not
   *            handle the error), a catch in a test/benchmark harness, or a
   *            GUARDED ATTEMPT: the try's success path exits and code follows,
   *            or the try only assigns a target the next statement tests
   *
   * A guarded attempt is downgraded, never dropped. "The repo went quiet" is
   * not evidence that a rule got smarter, so the finding stays on the report
   * with the reason it is not blocking written into it.
   */
  _emptyCatchDetails({ rel, line, isHarness, isBareEmpty, guard }) {
    const at = `${rel}:${line}`;
    if (!isBareEmpty) {
      return {
        severity: 'warning',
        file: rel,
        line,
        message: `${at} catch block contains only comments — a comment documents intent but does not handle the error`,
        suggestion: 'A comment alone doesn\'t handle the error — if it\'s genuinely safe to ignore, keep the comment AND add a log call so the swallow is visible in production.',
      };
    }
    if (guard && guard.guarded) {
      const docWhere = { before: 'right above the try', inside: 'on the first line of the try', after: 'after the catch' }[guard.where];
      const why = {
        fallthrough: 'the try block exits on success, so the code after the catch IS the failure path',
        'checked-target': `the try block only sets \`${guard.target}\`, which the code after the catch then tests`,
        rethrow: 'the code after the catch throws, so the function is already failing with its primary cause',
        cleanup: guard.context === 'finally'
          ? 'the catch is inside a `finally` block, where a thrown cleanup error would replace the primary result'
          : `the catch is inside \`${guard.context}()\`, a teardown — the resource is being discarded`,
        documented: `a comment ${docWhere} (line ${guard.commentLine}) explains the attempt — the same standing as a comment-only catch`,
        'opt-in': `the catch sits under \`if (${guard.flag})\` — silence the caller switched on by name`,
        nested: `the catch is inside a try whose own catch (line ${guard.outerLine}) is empty — the failure is erased one level up regardless, and that outer catch is the finding`,
        observer: 'the try/catch is the whole body of an anonymous async function that only awaits — a rejection observer marking the promise handled, the same standing as `.catch(noop)` on a promise held elsewhere',
        'tolerated-timeout': 'the try block is one settle-wait (`waitForLoadState` / `waitForTimeout`) - a timeout is the tolerated outcome and the page state is judged elsewhere',
        'result-return': 'the try block returns on its success paths and the code after the catch returns its own value — the caller receives the outcome',
        'predicate-return': `the try only computes \`${guard.target}\`, a yes/no answer that starts falsy and is returned — a failed attempt reads as "no"`,
        'optional-enrichment': `the try only sets \`${guard.target}\`, declared optional, and the code after the catch reads it where absent is tolerated (spread, \`?.\`, \`??\`) - read-only enrichment, the request proceeds without it`,
        'best-effort-notice': 'the try block is one write to stderr — a best-effort notice; if the diagnostic channel itself is closed there is nowhere else to report it',
      }[guard.shape];
      return {
        severity: 'warning',
        file: rel,
        line,
        guarded: guard.shape,
        message: `${at} has an empty catch block, but the failure is handled by the surrounding control flow — ${why}`,
        suggestion: 'Not blocking: this reads as an attempted operation with a fallback path, not a swallowed error. Confirm the fallback covers every failure (a bare `catch` also swallows programmer errors such as TypeError); one comment naming the fallback makes that explicit.',
      };
    }
    return {
      severity: isHarness ? 'warning' : 'error',
      file: rel,
      line,
      message: `${at} has an empty catch block — any error thrown in the try is erased`,
      suggestion: 'At minimum log the error with context; preferably rethrow or handle it. If the error is genuinely expected and benign, comment WHY.',
    };
  }

  // Best-effort block-body extractor. Starting at `masked[lineIdx]` with
  // `{` at or after `hintIdx`, walk forward counting braces on the MASKED
  // text (a brace inside a string or a comment is not a brace) and return
  // the text between the outermost braces twice — `body` raw, `code` masked
  // — plus whether the block was closed.
  _collectBlockBody(masked, lines, lineIdx, hintIdx) {
    const braceIdx = (masked[lineIdx] || '').indexOf('{', hintIdx);
    if (braceIdx === -1) return { body: '', code: '', closed: false };

    let depth = 1;
    let body = '';
    let code = '';
    const done = (closed) => ({ body: body.trim(), code: code.trim(), closed });
    const walkLine = (j, from) => {
      const m = masked[j] || '';
      const r = lines[j] || '';
      for (let k = from; k < m.length; k += 1) {
        const ch = m[k];
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) return true;
        }
        body += r[k];
        code += ch;
      }
      return false;
    };
    if (walkLine(lineIdx, braceIdx + 1)) return done(true);
    for (let j = lineIdx + 1; j < lines.length && j < lineIdx + 40; j += 1) {
      body += '\n';
      code += '\n';
      if (walkLine(j, 0)) return done(true);
    }
    return done(false);
  }

  /**
   * `try { await dropDatabase(x) } catch (e) { log }` followed by deleting the
   * row that tracks x: the destroy failed, nothing stopped, and the only
   * record of the still-running resource is erased. Tallrig shipped this in
   * deleteTenantDB (TALLRIG-2026-016, fixed): a failed DROP left the
   * customer's database alive with no row pointing at it.
   */
  _destructiveThenForget(masked, catchIdx, block) {
    if (/\b(?:throw|return|reject\s*\(|process\.exit|next\s*\(\s*\w)/.test(block.code)) return null;
    let tryIdx = -1;
    for (let j = catchIdx; j >= Math.max(0, catchIdx - 40); j -= 1) {
      if (/\btry\s*\{/.test(masked[j] || '')) { tryIdx = j; break; }
    }
    if (tryIdx === -1) return null;
    const tryBody = masked.slice(tryIdx, catchIdx + 1).join('\n');
    const call = /\bawait\s+(?:[\w$.]+\.)?((?:delete|drop|destroy|remove|purge|terminate|deprovision)\w*)\s*\(/i.exec(tryBody);
    if (!call) return null;
    const endIdx = catchIdx + (block.body.match(/\n/g) || []).length;
    // Same function only: the record is "next" in the control flow, not in the
    // file. A delete in the following function (a retention sweep under a
    // destroy helper) is a different call, never reached from this catch.
    const limit = Math.min(masked.length, endIdx + 13, this._functionEndLine(masked, tryIdx) + 1);
    const reach = this._reachableLines(masked, catchIdx, endIdx, limit);
    for (let j = endIdx + 1; j < limit; j += 1) {
      if (reach[j] && /\.delete\s*\(|\bDELETE\s+FROM\b|\.destroy\s*\(|\.deleteOne\s*\(|\.deleteMany\s*\(/i.test(masked[j] || '')) {
        return { call: call[1], deleteLine: j + 1 };
      }
    }
    return null;
  }

  /**
   * Which lines after a catch can run after it. When the catch's enclosing
   * block is an arm of an if/else chain, the sibling `else if` / `else` arms
   * are alternatives to that arm, never successors of it (alecrae.com
   * snooze.ts, reported by Sazvy 2026-11-22): they are skipped, and the
   * code after the whole chain counts again. Braces on the masked text.
   */
  _reachableLines(masked, catchIdx, endIdx, limit) {
    const reach = {};
    for (let j = endIdx + 1; j < limit; j += 1) reach[j] = true;
    let depth = 0;
    for (let j = endIdx + 1; j < limit; j += 1) {
      for (let k = 0; k < (masked[j] || '').length; k += 1) {
        const ch = masked[j][k];
        if (ch === '{') depth += 1;
        else if (ch !== '}') continue;
        else if (depth > 0) depth -= 1;
        else if (this._elseFollows(masked, j, k + 1)) {
          const end = this._skipElseChain(masked, j, k + 1, limit);
          if (!end) continue; // cannot tell where the arms end: stay reachable
          for (let m = j + 1; m < end.j; m += 1) reach[m] = false;
          if (end.j > j) reach[end.j] = (masked[end.j] || '').slice(end.k).trim() !== '';
          j = end.j;
          k = end.k - 1;
        }
      }
    }
    return reach;
  }

  /** True when an `else` is the next token after (j, k), within 3 blank lines. */
  _elseFollows(masked, j, k) {
    if (/^\s*else\b/.test((masked[j] || '').slice(k))) return true;
    if ((masked[j] || '').slice(k).trim() !== '') return false;
    for (let m = j + 1; m < masked.length && m < j + 4; m += 1) {
      if ((masked[m] || '').trim() !== '') return /^\s*else\b/.test(masked[m]);
    }
    return false;
  }

  /** First non-space position at or after (j, k), across lines; null past limit. */
  _skipWs(masked, j, k, limit) {
    for (let m = j; m < limit; m += 1) {
      const text = masked[m] || '';
      for (let c = m === j ? k : 0; c < text.length; c += 1) {
        if (!/\s/.test(text[c])) return { j: m, k: c };
      }
    }
    return null;
  }

  /** Position just after the bracket at (j, k) closes; null when it does not. */
  _afterBalanced(masked, j, k, limit) {
    const open = masked[j][k];
    const close = open === '(' ? ')' : '}';
    let depth = 0;
    for (let m = j; m < limit; m += 1) {
      const text = masked[m] || '';
      for (let c = m === j ? k : 0; c < text.length; c += 1) {
        if (text[c] === open) depth += 1;
        else if (text[c] === close && (depth -= 1) === 0) return { j: m, k: c + 1 };
      }
    }
    return null;
  }

  /**
   * End of one brace-less statement starting at (j, k): its `;` at bracket
   * depth 0, or the end of the line where it stops. A `{` inside it, or a line
   * that may continue on the next, is not understood: null.
   */
  _afterStatement(masked, j, k, limit) {
    let depth = 0;
    for (let m = j; m < limit; m += 1) {
      const text = masked[m] || '';
      for (let c = m === j ? k : 0; c < text.length; c += 1) {
        const ch = text[c];
        if (ch === '(' || ch === '[') depth += 1;
        else if (ch === ')' || ch === ']') depth -= 1;
        else if (ch === '{' || depth < 0) return null;
        else if (ch === ';' && depth === 0) return { j: m, k: c + 1 };
      }
      if (depth !== 0) continue;
      if (/(?:\+\+|--)\s*$/.test(text)) return { j: m, k: text.length };
      if (/[,=+\-&|?:.]\s*$/.test(text)) continue;
      if (/[*/%<>!^~]\s*$/.test(text)) return null; // unclear: stay reachable
      const next = this._skipWs(masked, m + 1, 0, limit);
      if (next && !/^(?:\+\+|--)/.test(masked[next.j].slice(next.k)) && /^[.,?:=+\-*/%&|<>^)\]]/.test(masked[next.j].slice(next.k))) continue;
      return { j: m, k: text.length };
    }
    return null;
  }

  /** End of the `else` / `else if` arms chained from (j, k); null if unclear. */
  _skipElseChain(masked, j, k, limit) {
    let pos = { j, k };
    for (;;) {
      pos = this._skipWs(masked, pos.j, pos.k, limit);
      if (!pos || !/^else\b/.test(masked[pos.j].slice(pos.k))) return null;
      pos = this._skipWs(masked, pos.j, pos.k + 4, limit);
      if (pos && /^if\b/.test(masked[pos.j].slice(pos.k))) {
        pos = this._skipWs(masked, pos.j, pos.k + 2, limit);
        if (!pos || masked[pos.j][pos.k] !== '(') return null;
        pos = this._afterBalanced(masked, pos.j, pos.k, limit);
        if (pos) pos = this._skipWs(masked, pos.j, pos.k, limit);
      }
      if (!pos) return null;
      pos = masked[pos.j][pos.k] === '{'
        ? this._afterBalanced(masked, pos.j, pos.k, limit)
        : this._afterStatement(masked, pos.j, pos.k, limit);
      if (!pos) return null;
      if (!this._elseFollows(masked, pos.j, pos.k)) return pos;
    }
  }

  /**
   * The line holding the `}` that closes the function (named or anonymous
   * callback; not an `if`/`for`/`try`/`finally` body) enclosing line `lineIdx`.
   * Braces are counted on the masked text, so a brace in a string or comment
   * is not one. Infinity when the line is not inside a function (top level).
   */
  _functionEndLine(masked, lineIdx) {
    const col = Math.max(0, (masked[lineIdx] || '').search(/\btry\s*\{/));
    const fn = enclosingBlocks(masked, lineIdx, col).find((b) => !b.control && !b.finally);
    if (!fn) return Infinity;
    let depth = 0;
    for (let j = fn.line; j < masked.length; j += 1) {
      const text = masked[j] || '';
      for (let k = j === fn.line ? fn.col : 0; k < text.length; k += 1) {
        if (text[k] === '{') depth += 1;
        else if (text[k] === '}' && (depth -= 1) === 0) return j;
      }
    }
    return Infinity;
  }

  // True if the catch body only contains `console.*` calls (or a
  // comment) and no throw / reject / return with an error.
  _isLogAndEat(body) {
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('//'));
    if (lines.length === 0) return false;
    // Must not throw or reject or return an error value
    if (/\bthrow\b/.test(body)) return false;
    if (/\breject\s*\(/.test(body)) return false;
    if (/\breturn\s+.*\berr(?:or)?\b/.test(body)) return false;
    if (/\bnext\s*\(\s*\w+/.test(body)) return false; // Express-style next(err)
    // A catch that ends the process is the opposite of a swallow: nothing
    // downstream runs to be misled. `console.error(...); process.exit(2)`
    // is the standard CLI shape and was reported as log-and-eat until
    // 2026-09-05 (bin/gatetest.js verify-report).
    if (/\bprocess\.(?:exit\s*\(|exitCode\s*=)/.test(body)) return false;
    // Every non-empty line must look like a log call
    return lines.every((l) => /^console\.(?:log|warn|error|info|debug)\s*\(/.test(l)
      || /^(?:log|logger)\.(?:log|warn|error|info|debug)\s*\(/.test(l));
  }

  _flag(result, name, details) {
    const v = this._vendored;
    result.addCheck(name, false, v && v.bundle && details && details.file === v.rel ? asVendoredFinding(details, v.bundle) : details);
    return 1;
  }
}

module.exports = ErrorSwallowModule;
