'use strict';
/**
 * Pure scanners behind the forensicStub module (src/modules/forensic-stub.js).
 *
 * Each scanner takes one file's text and returns `[{ rule, offset, message,
 * fix, severity? }]`; the module turns offsets into lines and findings. Every
 * deciding regex runs on the MASKED text (src/core/source-strip.js: strings,
 * regexes and comments blanked, offsets preserved), so prose and fixture
 * strings cannot fire a rule. The raw text is read only where the evidence
 * lives inside quotes (a "mock-key" fallback) or in a comment (a TODO).
 * Words are compared as WORDS (`nameWords`, Doctrine 5): `mockingbird` and
 * `stubborn` are not `mock` and `stub`.
 */

const { nameWords } = require('../core/guarded-catch');
const { ROUTE_OBJECTS } = require('../core/route-grammar');

const FAKE_WORDS = new Set([
  'mock', 'mocks', 'mocked', 'simulated', 'fake', 'fakes', 'dummy', 'stub', 'stubs', 'stubbed',
]);
const CREDENTIAL_WORDS = new Set([
  'key', 'token', 'secret', 'credential', 'credentials', 'password', 'apikey', 'dsn',
]);
const RESPONSE_CALLS = new Set([
  'json', 'send', 'status', 'sendstatus', 'end', 'code', 'text', 'set', 'header', 'setheader',
  'type', 'response', 'nextresponse', 'headers', 'resolve',
]);
const NOT_A_CALL = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'async', 'new', 'void',
]);
const HEALTH_WORDS = new Set([
  'health', 'healthz', 'healthcheck', 'ping', 'ready', 'readiness', 'liveness', 'live', 'alive', 'heartbeat',
]);
const STATUS_KEY_RE = /\b(?:ok|success|status|message|queued|accepted|received|pending|done)\s*:/;

/** Index of the bracket closing the one at `open` in masked text, or -1. */
function matchClose(m, open) {
  const pair = { '(': ')', '{': '}', '[': ']' }[m[open]];
  const opener = m[open];
  let depth = 0;
  for (let i = open; i < m.length; i += 1) {
    if (m[i] === opener) depth += 1;
    else if (m[i] === pair) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

/** End (exclusive) of the expression starting at `from`: depth-0 `;`, newline or closer. */
function exprEnd(m, from, limit = m.length) {
  let depth = 0;
  let seen = false;
  for (let i = from; i < limit; i += 1) {
    const c = m[i];
    if (c === '(' || c === '{' || c === '[') { depth += 1; seen = true; }
    else if (c === ')' || c === '}' || c === ']') { if (depth === 0) return i; depth -= 1; }
    else if (depth === 0 && c === ';') return i;
    else if (depth === 0 && c === '\n' && seen) return i;
    else if (depth === 0 && c === '\n' && /\S/.test(m.slice(from, i))) return i;
  }
  return limit;
}

function stripComments(raw) {
  return raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\w])\/\/[^\n]*/g, '$1');
}

function fakeWordIn(text) {
  const idents = String(text).match(/[A-Za-z_$][\w$-]*/g) || [];
  for (const id of idents) {
    for (const w of nameWords(id)) if (FAKE_WORDS.has(w)) return id;
  }
  return null;
}

/** A block `{ … }` or the single statement after `)` at `after`; returns [start, end). */
function bodyAfter(m, after) {
  let i = after;
  while (i < m.length && /\s/.test(m[i])) i += 1;
  if (m[i] === '{') { const c = matchClose(m, i); return c < 0 ? null : [i + 1, c]; }
  return [i, exprEnd(m, i)];
}

function isConfigOperand(op) {
  const t = op.trim().replace(/^!+\s*/, '').replace(/[()\s]/g, '');
  if (/^(?:process\.env|import\.meta\.env|env)\.[A-Za-z_]\w*$/.test(t)) return true;
  const last = t.split(/[.?]+/).pop();
  return nameWords(last).some((w) => CREDENTIAL_WORDS.has(w));
}

function guardIsMissingConfig(cond) {
  const ops = cond.split(/\|\||&&|\?\?/).map((s) => s.trim()).filter(Boolean);
  if (ops.length === 0 || !ops.every((o) => /^!(?!=)/.test(o))) return false;
  return ops.some(isConfigOperand);
}

/** Does a guard body (masked `mb`, raw `rb`) answer with a fake success? */
function fakeSuccessIn(mb, rb) {
  if (/\bthrow\b/.test(mb) || /\bprocess\.exit\b/.test(mb)) return null;
  if (/\bstatus\s*:\s*[45]\d\d|\.status\(\s*[45]\d\d|\bsendStatus\(\s*[45]\d\d|\bResponse\.error\b/.test(mb)) return null;
  const values = [];
  const re = /\breturn\b|\bresolve\s*\(|(?:^|[\s;{(])[A-Za-z_$][\w$.]*\s*=(?![=>])/g;
  let h;
  while ((h = re.exec(mb)) !== null) {
    const start = h.index + h[0].length;
    values.push(rb.slice(start, h[0].endsWith('(') ? matchClose(mb, start - 1) : exprEnd(mb, start)));
  }
  for (const v of values) {
    const t = stripComments(v).trim();
    if (/^(?:null|undefined|false|void\s+0)?\s*;?$/.test(t) || /^\{\s*\}$/.test(t)) continue;
    if (/\berror\s*:/.test(t) && !/\b(?:success|ok)\s*:\s*true\b/.test(t)) continue;
    const word = fakeWordIn(t);
    if (word) return `\`${word.length > 40 ? word.slice(0, 40) : word}\` is a mock/stub/simulated value`;
    if (/\b(?:success|ok)\s*:\s*true\b/.test(t) && !/\bawait\b/.test(mb) && !/\bfetch\s*\(/.test(mb)) {
      return 'answers `success: true` / `ok: true` having done no work';
    }
  }
  return null;
}

/** RULE mock-fallback. */
function scanMockFallback(content, masked) {
  const out = [];
  const guard = /\bif\s*\(/g;
  let g;
  while ((g = guard.exec(masked)) !== null) {
    const open = g.index + g[0].length - 1;
    const close = matchClose(masked, open);
    if (close < 0 || !guardIsMissingConfig(masked.slice(open + 1, close))) continue;
    const span = bodyAfter(masked, close + 1);
    if (!span || span[1] - span[0] > 1500) continue;
    const why = fakeSuccessIn(masked.slice(span[0], span[1]), content.slice(span[0], span[1]));
    if (why) {
      out.push({
        rule: 'mock-fallback',
        offset: g.index,
        message: `A missing config/credential check answers with a fake success: ${why}. The caller believes the work happened.`,
        fix: 'Fail closed when the config is missing: throw, or return an error status (503/501) or null. Keep a mock behind an explicit test-only switch, never behind an absent key.',
      });
    }
  }
  scanEnvFallbacks(content, masked, out);
  return out;
}

/** `process.env.X ?? 'mock-key'` / `|| fakeClient` — a fake standing in for an absent value. */
function scanEnvFallbacks(content, masked, out) {
  const re = /\bprocess\.env\.[A-Za-z_]\w*\s*(?:\?\?|\|\|)\s*/g;
  let h;
  while ((h = re.exec(masked)) !== null) {
    const start = h.index + h[0].length;
    const word = fakeWordIn(stripComments(content.slice(start, exprEnd(masked, start))));
    if (word) {
      out.push({
        rule: 'mock-fallback',
        offset: h.index,
        message: `An absent environment value falls back to \`${word.slice(0, 40)}\`, a mock/stub value that production would run with.`,
        fix: 'Do not default a missing credential to a fake. Throw at startup or return an error status when it is absent.',
      });
    }
  }
}

function callNames(mb) {
  const names = [];
  const re = /([A-Za-z_$][\w$.]*)\s*\(/g;
  let h;
  while ((h = re.exec(mb)) !== null) {
    const last = h[1].split('.').pop().toLowerCase();
    if (!NOT_A_CALL.has(last)) names.push(last);
  }
  return names;
}

function onlyResponseCalls(mb) {
  return callNames(mb).every((n) => RESPONSE_CALLS.has(n));
}

function hardcodedResponse(mb, rb) {
  const re = /\b(?:json|send|Response|NextResponse\.json)\s*\(/g;
  let h;
  while ((h = re.exec(mb)) !== null) {
    const open = h.index + h[0].length - 1;
    const close = matchClose(mb, open);
    if (close < 0) continue;
    const args = mb.slice(open + 1, close);
    const rawArgs = rb.slice(open + 1, close);
    if (rawArgs.includes('${') || rawArgs.length > 200 || !STATUS_KEY_RE.test(args)) continue;
    const bare = args.replace(/\b[\w$]+\s*:/g, '').replace(/\b(?:true|false|null|undefined)\b/g, '');
    if (!/[A-Za-z_$]/.test(bare)) return true;
  }
  return false;
}

const ERROR_STATUS_RE = /\bstatus\s*:\s*[45]\d\d|\.status\(\s*[45]\d\d|\bsendStatus\(\s*[45]\d\d/;

/** The comment lines directly above `offset`, as words — a handler that says it is a health shim. */
function leadingCommentWords(content, offset) {
  const above = content.slice(0, offset).split(/\r?\n/).slice(0, -1);
  const words = [];
  for (let i = above.length - 1; i >= 0 && /^\s*(?:\/\/|\/?\*|\*\/)/.test(above[i]); i -= 1) {
    words.push(...nameWords(above[i].replace(/[^A-Za-z]+/g, ' ')));
  }
  return words;
}

function hollowReason(mb, rb, pathWords) {
  if (/\b(?:TODO|FIXME)\b|not\s+implemented/i.test(rb)) return 'contains a TODO / FIXME / "not implemented" marker';
  const sleeps = /\bsetTimeout\s*\(\s*(?:resolve|res|r|done|cb)\b|\bawait\s+(?:sleep|delay|wait)\s*\(/.test(mb);
  const noRealWork = !/\bawait\b/.test(mb.replace(/\bawait\s+(?:sleep|delay|wait)\s*\([^)]*\)/g, '').replace(/\bawait\s+new\s+Promise\b/g, ''));
  const others = callNames(mb).filter((n) => !RESPONSE_CALLS.has(n) && !['settimeout', 'promise', 'sleep', 'delay', 'wait'].includes(n));
  if (sleeps && noRealWork && others.length === 0) return 'simulates latency with a timer and does no work';
  if (pathWords.some((w) => HEALTH_WORDS.has(w)) || ERROR_STATUS_RE.test(mb)) return null;
  if (!/\bawait\b/.test(mb) && onlyResponseCalls(mb) && hardcodedResponse(mb, rb)) {
    return 'returns a hardcoded literal and performs no work (no await, no call but the response)';
  }
  return null;
}

/** [bodyStart, bodyEnd) of the verb export at `h`, or null. */
function exportBody(masked, h) {
  const open = masked.indexOf('(', h.index + h[0].length - 1);
  if (open < 0) return null;
  const close = matchClose(masked, open);
  if (close < 0) return null;
  const brace = masked.indexOf('{', close);
  if (brace < 0) return null;
  const end = matchClose(masked, brace);
  return end < 0 ? null : [brace + 1, end];
}

function expressHandlerBody(masked, open, close) {
  let depth = 0;
  for (let i = open + 1; i < close; i += 1) {
    const c = masked[i];
    if ('({['.includes(c)) depth += 1;
    else if (')}]'.includes(c)) depth -= 1;
    else if (depth === 0 && c === '=' && masked[i + 1] === '>') return bodyAfter(masked, i + 2);
  }
  const fn = /\bfunction\b[^(]*\(/g;
  fn.lastIndex = open;
  let f;
  while ((f = fn.exec(masked)) !== null && f.index < close) {
    const pc = matchClose(masked, f.index + f[0].length - 1);
    const b = masked.indexOf('{', pc);
    if (pc > 0 && b > 0 && b < close) return [b + 1, matchClose(masked, b)];
  }
  return null;
}

function pathWordsOf(relPosix) {
  return relPosix.split('/').flatMap((seg) => nameWords(seg.replace(/\.[A-Za-z0-9]+$/, '').replace(/[[\]().]/g, ' ')));
}

/** RULE hollow-route. */
function scanHollowRoute(content, masked, relPosix) {
  const out = [];
  const pathWords = pathWordsOf(relPosix);
  const add = (offset, why) => out.push({
    rule: 'hollow-route',
    offset,
    message: `This route handler ${why}. A client calling it is told it worked.`,
    fix: 'Implement the handler, or return 501 with an honest body until it exists. A TODO inside a shipped handler is a stub.',
  });
  const verbs = /\bexport\s+(?:async\s+)?(?:function\s+|const\s+)(?:GET|POST|PUT|PATCH|DELETE)\b[^({=]*(?:\(|=\s*(?:async\s*)?\()/g;
  let h;
  while ((h = verbs.exec(masked)) !== null) {
    const span = /(?:^|\/)route\.[cm]?[jt]sx?$/.test(relPosix) ? exportBody(masked, h) : null;
    if (!span) continue;
    const why = hollowReason(masked.slice(span[0], span[1]), content.slice(span[0], span[1]), [...pathWords, ...leadingCommentWords(content, h.index)]);
    if (why) add(h.index, why);
  }
  const call = new RegExp(`\\b${ROUTE_OBJECTS}\\s*\\.\\s*(?:get|post|put|patch|delete)\\s*\\(`, 'g');
  while ((h = call.exec(masked)) !== null) {
    const open = h.index + h[0].length - 1;
    const close = matchClose(masked, open);
    const span = close < 0 ? null : expressHandlerBody(masked, open, close);
    if (!span || span[1] < span[0]) continue;
    const routePath = (content.slice(open + 1, close).match(/^\s*['"`]([^'"`]*)['"`]/) || [])[1] || '';
    const why = hollowReason(masked.slice(span[0], span[1]), content.slice(span[0], span[1]), [...pathWords, ...pathWordsOf(routePath), ...leadingCommentWords(content, h.index)]);
    if (why) add(h.index, why);
  }
  return out;
}

function emptyFnNames(masked) {
  const names = new Set();
  const decl = /(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*=>\s*\{\s*\}|function\s+([\w$]+)\s*\([^)]*\)\s*\{\s*\}/g;
  let d;
  while ((d = decl.exec(masked)) !== null) names.add(d[1] || d[2]);
  return names;
}

function deadHandlerShape(inner, empties) {
  const t = inner.trim();
  const arrow = /^(?:async\s+)?(?:\([^()]*\)|[\w$]+)\s*=>\s*([\s\S]*)$/.exec(t);
  if (/^[\w$]+$/.test(t)) return empties.has(t) ? `\`${t}\` is a local empty function` : null;
  if (/^function\s*[\w$]*\s*\([^)]*\)\s*\{\s*\}$/.test(t)) return 'an empty function';
  if (!arrow) return null;
  const b = arrow[1].trim();
  if (/^\{\s*(?:return\s*;?\s*)?\}$/.test(b) || /^(?:null|undefined|void\s+0)$/.test(b)) return 'an empty arrow function';
  const c = /^\{?\s*console\s*\.\s*(?:log|info|debug)\s*\(/.exec(b);
  if (c) {
    const close = matchClose(b, c[0].length - 1);
    if (close > 0 && /^\s*;?\s*\}?\s*$/.test(b.slice(close + 1))) return 'a handler that only logs to the console';
  }
  return null;
}

/** RULE dead-ui-wire. */
function scanDeadUiWire(masked) {
  const out = [];
  const empties = emptyFnNames(masked);
  const re = /\bon(Click|Submit)\s*=\s*\{/g;
  let h;
  while ((h = re.exec(masked)) !== null) {
    const open = h.index + h[0].length - 1;
    const close = matchClose(masked, open);
    if (close < 0) continue;
    const shape = deadHandlerShape(masked.slice(open + 1, close), empties);
    if (shape) {
      out.push({
        rule: 'dead-ui-wire',
        offset: h.index,
        message: `on${h[1]} is wired to ${shape}: the control looks live and does nothing.`,
        fix: `Wire on${h[1]} to the real action, or remove the control (or disable it and say why). (\`href="#"\` is owned by the links module.)`,
      });
    }
  }
  return out;
}

const FOCUS_RE = /\b(?:describe|it|test|context|suite)(?:\.\w+)*\.only\s*\(/g;
const SKIP_RE = /\b(?:(?:describe|it|test|context)(?:\.\w+)*\.(?:skip|todo)|xit|xdescribe)\s*\(/g;

/** RULE drift-bypass, test files: a focused test silently skips the rest; skip/todo is a warning. */
function scanFocusedTests(masked, content = masked) {
  const out = [];
  let h;
  while ((h = FOCUS_RE.exec(masked)) !== null) {
    out.push({
      rule: 'drift-bypass',
      offset: h.index,
      message: 'A focused test (`.only`) makes the runner skip every other test in the run while still reporting green.',
      fix: 'Remove `.only`. Run a single test from the command line instead of committing the focus.',
    });
  }
  while ((h = SKIP_RE.exec(masked)) !== null) {
    // `test.skip(cond, 'reason')` inside a test is a runtime condition (a
    // platform gate), not a disabled test: only a TITLE first argument is one.
    if (!/^\s*['"`]/.test(content.slice(h.index + h[0].length))) continue;
    out.push({
      rule: 'drift-bypass',
      severity: 'warning',
      offset: h.index,
      message: 'A skipped / todo test is not run. Legitimate for a platform-gated case, a bypass if it hides a failure.',
      fix: 'Fix the test, or state why it is skipped next to the skip.',
    });
  }
  return out;
}

const BASELINE_RE = /\b(?:known|expected|allowed|accepted|baseline|pre-?existing)[-_. ]?(?:test[-_. ]?)?(?:failures?|failing|fails|broken)\b|\b(?:broken|red)[-_. ]main\b|\bmain[-_. ]broken\b/i;
const SUBTRACT_RE = /\bcomm\s+-\S*\d|\bgrep\s+-\w*v|\bdiff\b|\.filter\s*\(|\.includes\s*\(|\.has\s*\(|\bnot\s+in\b|\bexcept\b|\bsubtract|\bnew[-_ ]failures?\b/i;
const COMMENT_LINE_RE = /^\s*(?:#|\/\/|\*|\/\*)/;

function baselineMessage(line) {
  return {
    rule: 'drift-bypass',
    message: `The gate compares failures to a known-failures baseline (\`${line.trim().slice(0, 80)}\`): a test already red stays red and the run still passes.`,
    fix: 'Fix or delete the failing test. A gate that subtracts yesterday\'s failures cannot tell a regression from a pre-existing one.',
  };
}

/** RULE drift-bypass, scripts / workflows: subtracting a known-failures list to pass. */
function scanBaselineBypass(content) {
  const lines = content.split(/\r?\n/);
  const out = [];
  let offset = 0;
  const starts = lines.map((l) => { const o = offset; offset += l.length + 1; return o; });
  for (let i = 0; i < lines.length; i += 1) {
    if (COMMENT_LINE_RE.test(lines[i]) || !BASELINE_RE.test(lines[i])) continue;
    const near = lines.slice(Math.max(0, i - 6), i + 7).filter((l) => !COMMENT_LINE_RE.test(l)).join('\n');
    if (SUBTRACT_RE.test(near)) out.push({ ...baselineMessage(lines[i]), offset: starts[i] });
  }
  return out;
}

function scanPackageScripts(content) {
  let scripts;
  try { scripts = JSON.parse(content).scripts; } catch { return []; }
  const out = [];
  for (const [name, cmd] of Object.entries(scripts || {})) {
    if (typeof cmd !== 'string' || !BASELINE_RE.test(cmd) || !SUBTRACT_RE.test(cmd)) continue;
    out.push({ ...baselineMessage(cmd), offset: Math.max(0, content.indexOf(`"${name}"`)) });
  }
  return out;
}

module.exports = {
  scanMockFallback,
  scanHollowRoute,
  scanDeadUiWire,
  scanFocusedTests,
  scanBaselineBypass,
  scanPackageScripts,
  fakeWordIn,
  matchClose,
};
