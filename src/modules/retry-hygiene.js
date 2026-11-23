/**
 * Retry-Hygiene Module — tight retry loops, no backoff, unbounded.
 *
 * Retries are the second-most common silent performance killer
 * after N+1. Every backend has them. Nobody writes them well:
 *
 *   a) "Retry on failure" with a constant 100ms sleep → thundering
 *      herd on the next downstream blip. One 5xx spike becomes
 *      sustained overload.
 *   b) `while (!success)` with no max attempts → a permanent outage
 *      turns into infinite retries, filling logs, pinning CPU.
 *   c) `setTimeout(fn, 1000)` repeat without jitter → every client
 *      retries in lockstep, synchronised stampede.
 *   d) Retry after a 4xx → 400/401/403 are permanent failures.
 *      Retrying them wastes time and sometimes locks accounts.
 *
 * Competitors: nothing. Runtime profilers notice the symptom after
 * it's already knocked down an upstream. We catch it statically,
 * pre-commit, across every HTTP client.
 *
 * Approach (line-heuristic, no AST):
 *
 *   1. Walk JS/TS files.
 *   2. Find retry-shaped blocks:
 *        - `while (!ok)` / `while (!success)` / `while (retries < N)`
 *          / `while (true)` / `for (;;)` — loops where the exit
 *          condition depends on a success variable
 *        - `async-retry`, `p-retry`, `retry(...)` library calls
 *        - explicit `catch { setTimeout(fn, N); ... }` retry patterns
 *   3. Within each retry block, flag:
 *        - `sleep(N)` / `setTimeout(fn, N)` / `delay(N)` with a
 *          LITERAL number (no `Math.random`, no `* attempt`)
 *          → missing jitter + backoff
 *        - no max-attempts counter → unbounded retry
 *        - retry after `res.status === 4xx` without a status guard
 *          → retrying permanent failures
 *
 * Rules:
 *
 *   error:   `while (true)` / `for (;;)` containing an `await` to an
 *            HTTP client, with no visible break on max-attempts.
 *            (rule: `retry-hygiene:unbounded-loop:<rel>:<line>`)
 *
 *   warning: Retry block with a literal sleep/delay that has no
 *            multiplier by attempt count and no `Math.random()` term.
 *            (rule: `retry-hygiene:no-backoff:<rel>:<line>`)
 *
 *   warning: Retry block with a constant sleep and no `Math.random`
 *            anywhere in the window — no jitter means thundering
 *            herd across multiple clients.
 *            (rule: `retry-hygiene:no-jitter:<rel>:<line>`)
 *
 *   warning: Explicit retry inside a `catch` that matches a 4xx
 *            status error, without a status-guard that filters it
 *            out. Retrying 400/401/403 is wasteful.
 *            (rule: `retry-hygiene:retry-on-4xx:<rel>:<line>`)
 *
 *   warning: A loop that re-runs after a caught failure (`catch { continue }`
 *            or a `try` that breaks on success) with no sleep/delay/backoff
 *            and an unbounded or large (> 5) literal bound. Quiet when a
 *            delay is present or the bound is small.
 *            (rule: `retry-hygiene:no-delay-loop:<rel>:<line>`)
 *
 *   info:    Retry block using `async-retry` / `p-retry` / `retry`
 *            library — these libraries handle backoff + jitter for
 *            you. Recorded for dashboard confidence.
 *            (rule: `retry-hygiene:library-ok:<rel>:<line>`)
 *
 * TODO(gluecron): host-neutral; no change needed when we add
 * Gluecron.
 */

const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');

// Directory excludes beyond what `BaseModule._collectFiles` already skips
// (node_modules, .git, dist, build, coverage, .next, out, …). The old
// private walk (removed under KI #104) also skipped these.
const EXTRA_EXCLUDES = ['.terraform'];

const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);

// Every deciding regex runs on the MASKED line (BaseModule._maskedLines:
// string, regex and comment content blanked, offsets preserved). The raw line
// is read only for the loop head quoted in a message and for a retry
// library's name, which lives inside the import's quotes.
function usesRetryLib(codeText, rawText) {
  const open = /\b(?:require|import)\s*\(?\s*['"`]/g;
  let m;
  while ((m = open.exec(codeText)) !== null) {
    if (/^(?:async-retry|p-retry|retry|cockatiel|opossum)['"`]/.test(rawText.slice(m.index + m[0].length))) return true;
  }
  return false;
}

// Identify any HTTP / network call shape inside a retry block.
const HTTP_CALL_RES = [
  /\bfetch\s*\(/,
  /\baxios\.(?:get|post|put|patch|delete|head|options|request)\s*\(/,
  /\baxios\s*\(/,
  /\bgot\.(?:get|post|put|patch|delete|head)\s*\(/,
  /\brequest\s*\(\s*['"`{]/,
  /\bhttp\.(?:request|get)\s*\(/,
  /\bhttps\.(?:request|get)\s*\(/,
  /\bneedle\.(?:get|post|put|patch|delete|head)\s*\(/,
  /\bsuperagent\.(?:get|post|put|patch|delete)\s*\(/,
];

// Library-backed retry wrappers — these ship with backoff + jitter.
const RETRY_LIB_RES = [
  /\bretry\s*\(\s*async/,
  /\bpRetry\s*\(/,
  /\basyncRetry\s*\(/,
];

// Sleep / delay primitives with a literal-number first argument.
// Capture group = the numeric literal.
const LITERAL_SLEEP_RES = [
  /\bsetTimeout\s*\(\s*[^,]+,\s*(\d+)\s*[),]/,
  /\bsleep\s*\(\s*(\d+)\s*\)/,
  /\bdelay\s*\(\s*(\d+)\s*\)/,
  /\bawait\s+new\s+Promise\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*setTimeout\s*\([^,]+,\s*(\d+)\s*\)\s*\)/,
];

// issue #771 (GT-07): a hop-bounded `for (;;)` has a real, visible bound the
// old check could not see. The old check was two blunt instruments: any
// `break` anywhere in the body (even one that only fires on SUCCESS, with
// no counter or delay at all — the genuinely unbounded shape) counted as
// "bounded", and the only recognised bound vocabulary was the literal words
// attempts/tries/retries/maxAttempts/MAX_<UPPER>.
//
// Two new, narrowly-scoped bound shapes replace the blanket "any break"
// check — narrow on purpose, so a loop that merely throws on an unrelated
// 5xx status (no counting, no deadline) still correctly fires as unbounded:
//   - a counter that is incremented/decremented, compared against a bound,
//     and then exits — `if (hops++ > MAX) throw` — the `++`/`--` right next
//     to the comparison is the tell; an HTTP status code is never `++`'d.
//   - a wall-clock deadline compare — `Date.now() < deadline`.
const COUNTER_BOUND_EXIT_RE =
  /(?<![\w$])\$*[A-Za-z_][\w$]*\s*(?:\+\+|--)\s*[<>]=?\s*(?:[A-Za-z_$][\w$]*|\d+)\b[^\n;]*(?:throw|break|return|continue)\b/;
const DEADLINE_BOUND_RE = /\bDate\.now\s*\(\s*\)\s*[<>]=?\s*[A-Za-z_$][\w$]*/;

// #771 GT-07 residual: the bound is often a plain comparison whose counter is
// bumped LATER in the body — AlecRae's ssrf-guard `for (;;)`:
//
//   if (hops >= maxRedirects) { return err(...); }   // exits
//   ...
//   hops += 1;                                        // counts
//
// Neither the `++`-beside-the-compare shape nor the attempt vocabulary sees
// it. So: a comparison (`>=`, `>`, `<=`, `<`) whose statement is a `return`,
// `throw` or `break`, where one operand is a counter the body mutates
// (`++`, `--`, `+=`, `-=`, `= x + 1`). BOTH halves are required — an HTTP
// status compared and thrown on (`res.status >= 500`) is never mutated, and a
// counter that is compared but never advanced bounds nothing.
const COMPARE_EXIT_RE =
  /([A-Za-z_$][\w$.]*)\s*(?:>=|<=|>|<)\s*([A-Za-z_$][\w$.]*|\d+)[^\n{;]*?\)\s*\{?\s*(?:return|throw|break)\b/g;

function isMutated(name, body) {
  const n = name.split('.').pop().replace(/[$]/g, (c) => `\\${c}`);
  return new RegExp(
    String.raw`\b${n}\s*(?:\+\+|--|[+-]=)|(?:\+\+|--)\s*${n}\b|\b${n}\s*=\s*[\w$.]+\s*[+-]\s*[\w$]+`,
  ).test(body);
}

function hasCounterCompareBound(body) {
  COMPARE_EXIT_RE.lastIndex = 0;
  let m;
  while ((m = COMPARE_EXIT_RE.exec(body)) !== null) {
    if (isMutated(m[1], body) || (!/^\d+$/.test(m[2]) && isMutated(m[2], body))) return true;
  }
  return false;
}

// A wall-clock give-up held in a variable: `const deadline = Date.now() + MS;
// for (;;) { ...; if (now >= deadline) return { busy }; await sleep(500); }`
// (Gluecron runner-agent.ts:76). The comparison names a deadline-shaped
// operand (deadline / expires / until / cutoff) on either side and its
// statement exits. A bare `if (r.ok) return r` (success-only exit) is NOT a
// bound and is not matched: there is no time operand.
const DEADLINE_WORD = String.raw`[\w$.]*(?:deadline|expir\w*|until|cutoff)\w*`;
const DEADLINE_VAR_EXIT_RES = [
  new RegExp(String.raw`(?:Date\.now\s*\(\s*\)|[A-Za-z_$][\w$.]*)\s*(?:>=|<=|>|<)\s*${DEADLINE_WORD}\b[^\n{;]*?\)\s*\{?\s*(?:return|throw|break)\b`, 'i'),
  new RegExp(String.raw`\b${DEADLINE_WORD}\s*(?:>=|<=|>|<)\s*(?:Date\.now\s*\(\s*\)|[A-Za-z_$][\w$.]*)[^\n{;]*?\)\s*\{?\s*(?:return|throw|break)\b`, 'i'),
];

// Elapsed-time and abort bounds (Tallrig #17805, process-manager.test.ts:129):
// `const started = Date.now(); for (;;) { if (done || Date.now() - started > ms)
// return logs; ... }` is deadline-bounded though no operand is NAMED deadline.
// Each shape must EXIT (return/throw/break) AND be able to end THIS loop:
//   - clock difference vs a limit: `Date.now() - t0 > ms` -- t0 is declared
//     OUTSIDE the loop and never reset inside it
//   - budget-shaped compare: `elapsed >= budget` -- the operands are defined
//     (declared before the loop or a literal) and one is advanced in the loop
//   - an AbortSignal check -- the signal is a parameter / outer value, or a
//     local controller something actually aborts
const CLOCK_NOW = String.raw`(?:Date\.now|performance\.now|hrtime\.bigint)\s*\(\s*\)`;
const EXIT_TAIL = String.raw`[^\n{;]*?\)\s*\{?\s*(?:return|throw|break)\b`;
const BUDGET_WORD = String.raw`[\w$.]*(?:elapsed|budget|timeout|timedOut|waited)\w*`;
const CMP = String.raw`(?:>=|<=|>|<)`;
const CLOCK_DIFF_RES = [
  new RegExp(String.raw`${CLOCK_NOW}\s*-\s*([A-Za-z_$][\w$]*)\s*${CMP}\s*[\w$.]+${EXIT_TAIL}`),
  new RegExp(String.raw`[\w$.]+\s*${CMP}\s*${CLOCK_NOW}\s*-\s*([A-Za-z_$][\w$]*)${EXIT_TAIL}`),
];
const BUDGET_CMP_RES = [
  new RegExp(String.raw`\b(${BUDGET_WORD})\s*${CMP}\s*([\w$.]+)${EXIT_TAIL}`, 'i'),
  new RegExp(String.raw`([\w$.]+)\s*${CMP}\s*(${BUDGET_WORD})\b${EXIT_TAIL}`, 'i'),
];
const SIGNAL_RES = [
  new RegExp(String.raw`([\w$.]*signal[\w$.]*)\.aborted\b${EXIT_TAIL}`, 'i'),
  /([\w$.]+)\.throwIfAborted\s*\(/,
];

const esc = (n) => n.replace(/\$/g, '\\$');
const root = (n) => n.split('.')[0];
const declaredIn = (name, text) => new RegExp(String.raw`\b(?:const|let|var)\s+${esc(root(name))}\b|[(,]\s*${esc(root(name))}\s*[,)=:?]`).test(text);
const assignedIn = (name, text) => new RegExp(String.raw`\b${esc(root(name))}\s*(?:\+\+|--|[-+*]=|=(?![=>]))|(?:\+\+|--)\s*${esc(root(name))}\b`).test(text);
// Declared inside the loop body itself (`const start = Date.now()` per pass)?
const declaredInLoop = (name, body) => new RegExp(String.raw`\b(?:const|let|var)\s+${esc(root(name))}\b`).test(body);

function clockBound(body, pre) {
  for (const re of CLOCK_DIFF_RES) {
    const m = re.exec(body);
    if (!m) continue;
    const t0 = m[1];
    if (declaredIn(t0, pre) && !declaredInLoop(t0, body) && !assignedIn(t0, body)) return true;
  }
  return false;
}

function budgetBound(body, pre) {
  for (const re of BUDGET_CMP_RES) {
    const m = re.exec(body);
    if (!m) continue;
    const ops = (re === BUDGET_CMP_RES[0] ? [m[1], m[2]] : [m[1], m[2]]).filter((o) => !/^\d/.test(o));
    const defined = ops.every((o) => declaredIn(o, pre) || declaredIn(o, body));
    const advanced = ops.some((o) => assignedIn(o, body));
    const insideOnly = ops.some((o) => declaredInLoop(o, body) && !declaredIn(o, pre));
    if (defined && advanced && !insideOnly) return true;
  }
  return false;
}

function signalBound(body, pre) {
  const all = `${pre}\n${body}`;
  for (const re of SIGNAL_RES) {
    const m = re.exec(body);
    if (!m) continue;
    const r = root(m[1]);
    // The signal may be an alias of a local controller's: follow one level
    // (`const ctrl = new AbortController(); const signal = ctrl.signal;`).
    const names = [r];
    const alias = new RegExp(String.raw`\b(?:const|let|var)\s+${esc(r)}\s*=\s*([A-Za-z_$][\w$]*)\.signal\b`).exec(all);
    if (alias) names.push(alias[1]);
    const local = names.some((n) => new RegExp(String.raw`\b(?:const|let|var)\s+${esc(n)}\s*=\s*new\s+AbortController\b`).test(all));
    const aborted = names.some((n) => new RegExp(String.raw`\b${esc(n)}\.abort\s*\(`).test(all));
    if (!local || aborted) return true;
  }
  return false;
}

function hasElapsedBound(body, pre) {
  return clockBound(body, pre) || budgetBound(body, pre) || signalBound(body, pre);
}

function hasVisibleBound(body, pre = '') {
  return /\b(?:attempts?|tries|retries|maxAttempts|MAX_[A-Z_]*)\b/.test(body)
    || COUNTER_BOUND_EXIT_RE.test(body)
    || hasCounterCompareBound(body)
    || DEADLINE_BOUND_RE.test(body)
    || DEADLINE_VAR_EXIT_RES.some((re) => re.test(body))
    || hasElapsedBound(body, pre);
}

// What makes a sleeping loop a RETRY rather than pacing: the loop's own text
// catches a failure, checks a response status, or names its attempts. A bare
// `for (...) { scrollBy(); await sleep(300); }` has none of these.
function hasRetryEvidence(loopText) {
  return /\bcatch\b/.test(loopText)
    || /\b(?:status|statusCode)\b|\.ok\b/.test(loopText)
    || /\b(?:attempts?|tries|retr(?:y|ies|ying)|maxAttempts)\b/i.test(loopText);
}

// ---- Retry loops with no pause between attempts (rule `no-delay-loop`) ----
//
// A loop that re-runs an operation after a caught failure (`catch { continue }`,
// or a `try` that `break`s on success) and never waits hammers the
// dependency as fast as the CPU allows. It is only reported when the loop is
// unbounded or its bound is a literal above SMALL_RETRY_BOUND (resolved through a
// file-level numeric constant); a name the file does not define is not guessed.
const SMALL_RETRY_BOUND = 5;
const DELAY_TOKEN_RE = /\b(?:sleep|delay|wait|backoff|pause|throttle|setTimeout|setInterval|setImmediate|nextTick|retryAfter|Atomics)\b/i;
const COUNT_COMPARE_RE = /([A-Za-z_$][\w$.]*)\s*(<=|<)\s*([A-Za-z_$][\w$.]*|\d[\d_]*)\b/;
const INFINITE_HEAD_RE = /\bwhile\s*\(\s*(?:true|1|!\s*[A-Za-z_$][\w$.]*)\s*\)|\bfor\s*\(\s*;\s*;\s*\)/;

/** Inner text of every `catch (...) { ... }` block in `body` (masked, so braces are real). */
function catchBlocks(body) {
  const blocks = [];
  const re = /\bcatch\b/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const open = body.indexOf('{', m.index);
    if (open === -1) break;
    let depth = 0;
    for (let k = open; k < body.length; k += 1) {
      if (body[k] === '{') depth += 1;
      else if (body[k] === '}' && --depth === 0) { blocks.push(body.slice(open + 1, k)); break; }
    }
  }
  return blocks;
}

/** The loop's retry bound: { unbounded: true } | { bound: N } | null when it cannot be read. */
function retryBound(head, fileText) {
  if (INFINITE_HEAD_RE.test(head)) return { unbounded: true };
  const cmp = COUNT_COMPARE_RE.exec(head);
  if (!cmp) return null;
  let limit = cmp[3].replace(/_/g, '');
  if (!/^\d+$/.test(limit)) {
    const decl = new RegExp(String.raw`\b(?:const|let|var)\s+${limit.replace(/\$/g, '\\$')}\s*=\s*(\d[\d_]*)\b`).exec(fileText);
    if (!decl) return null;
    limit = decl[1].replace(/_/g, '');
  }
  return { bound: Number(limit) + (cmp[2] === '<=' ? 1 : 0) };
}

/**
 * What bounds a loop whose head has no bound: a counter compared and advanced in the body
 * (`catch { if (n < 10) { n++; continue } throw e }`, graceful-fs), or a wall-clock deadline.
 * Returns { attempts: N } | { deadline: true } | null.
 */
function bodyBound(body, fileText) {
  const cmp = /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*(<=|<)\s*([A-Za-z_$][\w$]*|\d[\d_]*)\b/g;
  let m;
  while ((m = cmp.exec(body)) !== null) {
    const name = m[1].replace(/\$/g, '\\$');
    if (!new RegExp(String.raw`\b${name}\s*(?:\+\+|\+=|=\s*${name}\s*\+)|(?:\+\+)\s*${name}\b`).test(body)) continue;
    let limit = m[3].replace(/_/g, '');
    if (!/^\d+$/.test(limit)) {
      const decl = new RegExp(String.raw`\b(?:const|let|var)\s+${limit.replace(/\$/g, '\\$')}\s*=\s*(\d[\d_]*)\b`).exec(fileText);
      if (!decl) continue;
      limit = decl[1].replace(/_/g, '');
    }
    return { attempts: Number(limit) + (m[2] === '<=' ? 1 : 0) };
  }
  return /\bDate\.now\s*\(\s*\)\s*[<>]=?/.test(body) || /[<>]=?\s*Date\.now\s*\(\s*\)/.test(body) ? { deadline: true } : null;
}

/** Does the loop body re-run an operation after a caught failure? */
/** Inner text of the first `try { ... }` block in `body`. */
function tryBlock(body) {
  const at = body.search(/\btry\b/);
  const open = at === -1 ? -1 : body.indexOf('{', at);
  if (open === -1) return '';
  let depth = 0;
  for (let k = open; k < body.length; k += 1) {
    if (body[k] === '{') depth += 1;
    else if (body[k] === '}' && --depth === 0) return body.slice(open + 1, k);
  }
  return '';
}

// A loop that advances a reader, iterator, stream or queue each pass consumes its input; the failure
// it skips is a bad ITEM, not a failing dependency being re-attempted.
const CONSUMES_INPUT_RE = /\bfor\s+await\b|\.\s*(?:read|next|shift|pop|readLine|readline)\s*\(|\[\s*(?:i|idx|index|n|k)\s*(?:\+\+|--)?\s*\]/;
// `catch (e) { if (e.code === '23505') continue; return null; }`: continues for ONE named failure and exits on
// every other, so a failing dependency is not hammered (a slug-collision retry).
// Statements may precede the `continue` inside the named-error branch (the fresh value is often assigned right there).
const TARGETED_CONTINUE_RE = /\bif\s*\([^\n]*?(?:\bcode\b|\bstatus\b|\berrno\b|\.name\b|\.message\b|\binstanceof\b|\bis[A-Z]\w*\s*\()[^\n]*?\)\s*(?:\{\s*(?:(?:[^;{}]|\$\{[^}]*\})*;\s*){0,3})?continue\b/;

// Calls that only transform the value in hand: failing them is a bad ITEM, retrying them changes nothing.
const PURE_CALL_RE = /\b(?:JSON\.parse|parse[A-Z]\w*|Number|String|Boolean|BigInt|decodeURIComponent|decodeURI|atob|Buffer\.from|new\s+URL|Date\.parse)\s*\(/g;
// `(?<![\w$])\$*[A-Za-z_][\w$.]*\s*\(` as a regex starts at every identifier of a dotted chain and re-reads the chain from each (64 KB of
// `a.b.c.` took four seconds). Every start in a `[\w$.]` token shares the token's end, so the token is read once: a call is named when
// the token is followed by `(` and some identifier in it begins with a letter or `_` (after its `$`s).
const CALL_TOKEN_RE = /[\w$.]+/g;
const OPEN_PAREN_RE = /\s*\(/y;
const IDENT_START_RE = /(?<![\w$])\$*[A-Za-z_]/;
function namesACall(text) {
  CALL_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = CALL_TOKEN_RE.exec(text)) !== null) {
    OPEN_PAREN_RE.lastIndex = CALL_TOKEN_RE.lastIndex;
    if (OPEN_PAREN_RE.test(text) && IDENT_START_RE.test(m[0])) return true;
  }
  return false;
}
function reattemptsAnOperation(attempt) {
  return /\bawait\b/.test(attempt) || namesACall(attempt.replace(PURE_CALL_RE, ' '));
}

/** Does the loop re-attempt the SAME operation after it fails? */
// A named failure that is TRANSIENT (the dependency is down or throttling): retrying it with no delay is the retry storm
// this rule exists for, whatever the condition looks like.
const TRANSIENT_RE = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|ENOTFOUND|\b(?:429|502|503|504)\b|timeout|timed?[ _-]?out|network|transient|retryable|retriable|unavailable|throttl|rate[ _-]?limit|NetworkError|\bisTransient|\bisRetr/i;
// What makes a targeted continue legitimate: the retried INPUT is different each attempt (a fresh random or time value,
// or one built from the loop counter), so the same failure cannot repeat. A fixed value retried on a unique violation can never succeed.
const FRESH_INPUT_RE = /\b(?:Math\.random|randomBytes|randomUUID|randomInt|nanoid|uuid\w*|crypto\.\w+|Date\.now|rand\w*)\s*\(/;

function inputChangesEachAttempt(rawBody, head) {
  const attempt = tryBlock(rawBody);
  if (!attempt) return false;
  const counter = /\bfor\s*\(\s*(?:let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(head);
  const counterRe = counter ? new RegExp(String.raw`\b${counter[1].replace(/\$/g, '\\$')}\b`) : null;
  // a fresh value counts only where the retried call receives it: directly in the try block, or through a name assigned from it
  const fresh = (text) => FRESH_INPUT_RE.test(text) || Boolean(counterRe && counterRe.test(text) && /[?+`]/.test(text));
  if (fresh(attempt)) return true;
  for (const m of rawBody.matchAll(/(?<![\w$])(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?!=)([^;]{0,400})/g)) {
    if (fresh(m[2]) && new RegExp(String.raw`(?<![\w$.])${m[1].replace(/\$/g, '\\$')}(?![\w$])`).test(attempt)) return true;
  }
  return false;
}

/** Names taken off a queue in the loop (`const job = queue.shift()`, `const { dir, depth } = queue.shift()`). */
function shiftedNames(body) {
  const names = [];
  for (const m of body.matchAll(/\b(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\})\s*=\s*(?:await\s+)?[\w$.]+\s*\.\s*(?:shift|pop)\s*\(/g)) {
    if (m[1]) names.push(m[1]);
    else for (const part of m[2].split(',')) { const n = part.trim().split(':').pop().trim(); if (/^[A-Za-z_$][\w$]*$/.test(n)) names.push(n); }
  }
  return names;
}

/** Does a catch put the item it took off the queue back (push/unshift of that very item)? Pushing something else (an error list) is not a re-attempt. */
function requeuesItem(body, catches) {
  const names = shiftedNames(body);
  return catches.some((c) => names.some((n) => new RegExp(String.raw`\.\s*(?:push|unshift)\s*\(\s*(?:\.\.\.\s*)?${n.replace(/\$/g, '\\$')}\s*[,)]`).test(c)));
}

/**
 * The loop's own counter is an argument of the attempted call (`fetchPage(page)`, `listen(port)`, `op({ attempt })`):
 * that is an iteration over inputs, not the same call re-attempted. A TRANSIENT class in a catch still makes it a retry.
 */
function iteratesOverCounter(head, attempt) {
  const counter = /\bfor\s*\(\s*(?:let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(head);
  return Boolean(counter) && new RegExp(String.raw`(?<![\w$.])${counter[1].replace(/\$/g, '\\$')}(?![\w$])`).test(attempt);
}

/** Does the loop re-attempt the SAME operation after it fails? `rawBody` keeps strings (error codes live there). */
function hasRetryLoopShape(body, head = '', rawBody = body) {
  const attempt = tryBlock(body);
  if (!attempt || !reattemptsAnOperation(attempt)) return false; // parsing a frame is not a re-attempted call
  const catches = catchBlocks(body);
  if (iteratesOverCounter(head, attempt) && !TRANSIENT_RE.test(catchBlocks(rawBody).join('\n'))) return false;
  // A catch that puts the item back (`queue.push(job); continue`) re-attempts it: consuming the queue is no excuse.
  const requeues = requeuesItem(body, catches);
  if (!requeues && (CONSUMES_INPUT_RE.test(head) || CONSUMES_INPUT_RE.test(body.replace(attempt, '')))) return false;
  if (catches.some((c) => /\bcontinue\b/.test(c))) {
    const rawCatches = catchBlocks(rawBody);
    const targeted = rawCatches.some((c) => TARGETED_CONTINUE_RE.test(c) && /\b(?:return|throw|break)\b/.test(c) && !TRANSIENT_RE.test(c.slice(0, c.search(/\bcontinue\b/) + 8)));
    return !(targeted && inputChangesEachAttempt(rawBody, head));
  }
  const catchAt = body.search(/\bcatch\b/);
  const tryAt = body.search(/\btry\b/);
  return catches.length > 0 && catchAt > tryAt && /\bbreak\b/.test(body.slice(tryAt, catchAt));
}

class RetryHygieneModule extends BaseModule {
  constructor() {
    super(
      'retryHygiene',
      'Retry hygiene — tight retry loops, no backoff, unbounded retry, retry-on-4xx across fetch, axios, got, node-http',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    // Shared walk from BaseModule — honours --diff/--pr scoping (KI #104).
    const files = this._collectFiles(projectRoot, [...SOURCE_EXTS], EXTRA_EXCLUDES);

    if (files.length === 0) {
      result.addCheck('retry-hygiene:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('retry-hygiene:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s) for retry hygiene`,
    });

    let issues = 0;
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('retry-hygiene:summary', true, {
      severity: 'info',
      message: `Retry hygiene scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    const lines = content.split(/\r?\n/);
    const masked = this._maskedLines(content);
    let issues = 0;

    // Find retry-shaped loop blocks first. A retry block is a loop
    // whose body contains an HTTP call AND either awaits a `sleep`
    // or matches a `while (!ok)` / `for (;;)` / `while (true)` head.
    const retryBlocks = this._findRetryBlocks(masked);

    for (const block of retryBlocks) {
      const rawHead = lines[block.start] || '';
      const head = masked[block.start] || '';
      const body = masked.slice(block.start, block.end + 1).join('\n');
      const rawBody = lines.slice(block.start, block.end + 1).join('\n');

      // Rule: library-backed retry → info.
      if (RETRY_LIB_RES.some((re) => re.test(head) || re.test(body)) || usesRetryLib(body, rawBody)) {
        result.addCheck(`retry-hygiene:library-ok:${rel}:${block.start + 1}`, true, {
          severity: 'info',
          file: rel,
          line: block.start + 1,
          message: `${rel}:${block.start + 1} retry uses a retry library (async-retry/p-retry/retry/cockatiel) — backoff + jitter expected`,
        });
        continue;
      }

      // Rule: unbounded loop — `while (true)` or `for (;;)` with an
      // HTTP call and no `break` in the body.
      const isInfinite = /\bwhile\s*\(\s*true\s*\)/.test(head) || /\bfor\s*\(\s*;\s*;\s*\)/.test(head);
      if (isInfinite && !hasVisibleBound(body, masked.slice(Math.max(0, block.start - 80), block.start).join('\n'))) {
        issues += this._flag(result, `retry-hygiene:unbounded-loop:${rel}:${block.start + 1}`, {
          severity: 'error',
          file: rel,
          line: block.start + 1,
          message: `${rel}:${block.start + 1} infinite retry loop (\`${rawHead.trim().slice(0, 50)}\`) with no visible \`break\` or max-attempts counter — a permanent upstream failure becomes an infinite loop that pins CPU and fills logs`,
          suggestion: 'Add `if (attempt >= MAX_ATTEMPTS) throw err;` OR use a retry library (async-retry / p-retry) that enforces a bound.',
        });
      }

      // Rule: literal sleep with no multiplier / no jitter.
      // Scan each body line for LITERAL_SLEEP_RES; if the delay
      // argument is a raw number and the surrounding code does NOT
      // multiply by `attempt`/`i`/`n` and does NOT use `Math.random`,
      // flag no-backoff + no-jitter.
      const literalSleep = this._findLiteralSleep(masked, block);
      if (literalSleep) {
        const { lineIdx, delay } = literalSleep;
        const window = masked.slice(Math.max(block.start, lineIdx - 3), Math.min(block.end + 1, lineIdx + 4)).join('\n');
        const hasMultiplier = /(?:attempt|tries|retries|i|n)\s*[*]/.test(window)
          || /Math\.pow\s*\(/.test(window)
          || /\*\*\s*(?:attempt|tries|retries|i|n)/.test(window)
          || /<<\s*(?:attempt|tries|retries|i|n)/.test(window);
        const hasJitter = /Math\.random\s*\(/.test(window)
          || /crypto\.randomInt\s*\(/.test(window);

        if (!hasMultiplier) {
          issues += this._flag(result, `retry-hygiene:no-backoff:${rel}:${lineIdx + 1}`, {
            severity: 'warning',
            file: rel,
            line: lineIdx + 1,
            loopStart: block.start + 1,
            delay,
            message: `${rel}:${lineIdx + 1} retry sleeps a constant ${delay}ms with no backoff multiplier — every retry attempt waits the same duration, thundering-herd on the next upstream blip`,
            suggestion: 'Multiply the delay by attempt count: `sleep(baseMs * 2 ** attempt)` (exponential backoff). Or use async-retry with `factor: 2`.',
          });
        }
        if (!hasJitter) {
          issues += this._flag(result, `retry-hygiene:no-jitter:${rel}:${lineIdx + 1}`, {
            severity: 'warning',
            file: rel,
            line: lineIdx + 1,
            loopStart: block.start + 1,
            message: `${rel}:${lineIdx + 1} retry delay contains no \`Math.random()\` jitter — multiple clients retrying in lockstep cause synchronised traffic spikes`,
            suggestion: 'Add jitter: `sleep(base * (0.5 + Math.random()))`. Or use async-retry with `randomize: true`.',
          });
        }
      }

      // Rule: retry on 4xx — catch block contains a retry trigger
      // AND references a 4xx status without a guard.
      const fourXxRetried = /\b(?:status|statusCode)\s*===?\s*4\d\d\b/.test(body)
        && !/\b(?:status|statusCode)\s*<\s*5\d\d\b/.test(body)
        && !/\b(?:status|statusCode)\s*>=\s*5\d\d\b/.test(body);
      if (fourXxRetried && (isInfinite || this._bodyHasRetryShape(body))) {
        // Only flag if the 4xx status is NOT inside an early-return
        // / throw guard.
        // "Guarded" = bail-out on 4xx (throw/return/break), NOT
        // just an `if (status === 4xx) continue` (which IS retrying).
        const guarded = /\b(?:throw|return|break)\b[^\n;]*(?:status|statusCode)\s*[><=]=?\s*4\d\d/.test(body)
          || /(?:status|statusCode)\s*[><=]=?\s*4\d\d[^\n;]*\b(?:throw|return|break)\b/.test(body);
        if (!guarded) {
          issues += this._flag(result, `retry-hygiene:retry-on-4xx:${rel}:${block.start + 1}`, {
            severity: 'warning',
            file: rel,
            line: block.start + 1,
            message: `${rel}:${block.start + 1} retry block references a 4xx status without an early-return guard — 400/401/403 are permanent failures; retrying them wastes quota and can lock accounts`,
            suggestion: 'Guard: `if (res.status >= 400 && res.status < 500) throw new NonRetryableError(...);` before the retry. Retry only on 5xx and network errors.',
          });
        }
      }
    }

    const handled = new Set(retryBlocks.filter((b) => this._isHttpInfinite(masked, b)).map((b) => b.start));
    issues += this._noDelayLoops(lines, masked, rel, result, handled);
    return issues;
  }

  // A loop that retries after a caught failure with no pause and no small bound.
  _noDelayLoops(lines, masked, rel, result, skipStarts) {
    const fileText = masked.join('\n');
    let issues = 0;
    for (let i = 0; i < masked.length; i += 1) {
      if (skipStarts.has(i) || !/\b(?:while|for)\s*\(/.test(masked[i])) continue;
      const braceLine = this._findOpenBraceLine(masked, i);
      const end = braceLine < 0 ? -1 : this._findMatchingBrace(masked, braceLine);
      if (end < 0) continue;
      const head = masked.slice(i, braceLine + 1).join(' ');
      const body = masked.slice(braceLine, end + 1).join('\n');
      const rawBody = lines.slice(braceLine, end + 1).join('\n');
      // a queue drain that puts a failed item back (`while (queue.length) { ... catch { queue.push(job); continue } }`) has no bound either
      const requeue = /\bwhile\s*\(/.test(head) && requeuesItem(body, catchBlocks(body).filter((c) => /\bcontinue\b/.test(c)));
      const bound = retryBound(head, fileText) || (requeue ? { unbounded: true } : null);
      if (!bound || (!bound.unbounded && bound.bound <= SMALL_RETRY_BOUND)) continue;
      if (DELAY_TOKEN_RE.test(body) || !hasRetryLoopShape(body, head, rawBody)) continue;
      const inner = bound.unbounded ? bodyBound(body, fileText) : null;
      if (inner && inner.attempts !== undefined && inner.attempts <= SMALL_RETRY_BOUND) continue;
      let why = bound.unbounded ? 'has no attempt bound' : `allows ${bound.bound} attempts`;
      if (inner && inner.attempts !== undefined) why = `is bounded by ${inner.attempts} attempts`;
      else if (inner && inner.deadline) why = 'is bounded only by a deadline, not by attempts';
      issues += this._flag(result, `retry-hygiene:no-delay-loop:${rel}:${i + 1}`, {
        severity: 'warning',
        file: rel,
        line: i + 1,
        message: `${rel}:${i + 1} retry loop (\`${(lines[i] || '').trim().slice(0, 50)}\`) re-runs after a caught failure with no delay or backoff and ${why} — it hammers the failing dependency as fast as the CPU allows`,
        suggestion: 'Wait between attempts with exponential backoff and jitter (`await sleep(base * 2 ** attempt * (0.5 + Math.random()))`) and cap the attempts, or use a retry library.',
      });
    }
    return issues;
  }

  // The existing unbounded-loop rule owns an infinite loop that makes HTTP calls.
  _isHttpInfinite(masked, block) {
    const head = masked[block.start] || '';
    return INFINITE_HEAD_RE.test(head) && HTTP_CALL_RES.some((re) => re.test(masked.slice(block.start, block.end + 1).join('\n')));
  }

  // A retry block is a loop whose body awaits an HTTP call.
  // Use the same loop-range approach as n-plus-one but restrict
  // to loops that contain HTTP.
  _findRetryBlocks(masked) {
    const blocks = [];
    for (let i = 0; i < masked.length; i += 1) {
      // Match: while (...), for (...), for (;;)
      if (!/\b(?:while|for)\s*\(/.test(masked[i])) continue;

      // Find `{`
      const braceLine = this._findOpenBraceLine(masked, i);
      if (braceLine < 0) continue;
      const end = this._findMatchingBrace(masked, braceLine);
      if (end < 0) continue;

      const bodyStr = masked.slice(braceLine, end + 1).join('\n');
      const hasHttp = HTTP_CALL_RES.some((re) => re.test(bodyStr));
      const hasSleep = LITERAL_SLEEP_RES.some((re) => re.test(bodyStr));
      // A sleep alone is pacing (scroll/animation/poll cadence), not a retry:
      // it needs retry evidence of its own (see hasRetryEvidence).
      if (hasHttp || (hasSleep && hasRetryEvidence(masked.slice(i, end + 1).join('\n')))) {
        blocks.push({ start: i, end });
      }
    }
    return blocks;
  }

  _bodyHasRetryShape(body) {
    return /\b(?:attempt|tries|retries|retry)\b/i.test(body)
      || LITERAL_SLEEP_RES.some((re) => re.test(body));
  }

  // Prose about sleep(5) is not a call to sleep(5): `// Time-based: send
  // sleep(5), expect response delay` was reported as a real un-backed-off
  // retry (KI #77). The masked lines carry no comment or string content.
  _findLiteralSleep(masked, block) {
    for (let i = block.start; i <= block.end; i += 1) {
      for (const re of LITERAL_SLEEP_RES) {
        const m = masked[i].match(re);
        if (m) {
          const delay = parseInt(m[1] || m[2] || '0', 10);
          if (Number.isFinite(delay) && delay > 0) {
            return { lineIdx: i, delay };
          }
        }
      }
    }
    return null;
  }

  _findOpenBraceLine(masked, startLine) {
    let depthParen = 0;
    let seenOpenParen = false;
    for (let i = startLine; i < masked.length && i < startLine + 30; i += 1) {
      const line = masked[i];
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j];
        if (ch === '(') { depthParen += 1; seenOpenParen = true; }
        else if (ch === ')') { depthParen -= 1; }
        else if (ch === '{' && (depthParen === 0 || !seenOpenParen)) {
          return i;
        }
      }
    }
    return -1;
  }

  _findMatchingBrace(masked, braceLine) {
    let depth = 0;
    let started = false;
    for (let i = braceLine; i < masked.length && i < braceLine + 200; i += 1) {
      const line = masked[i];
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j];
        if (ch === '{') { depth += 1; started = true; }
        else if (ch === '}') {
          depth -= 1;
          if (started && depth === 0) return i;
        }
      }
    }
    return -1;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = RetryHygieneModule;
