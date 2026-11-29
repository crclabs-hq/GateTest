'use strict';
/** The dead-code vocabulary test-integrity-live.js proves a test line runs by: what ends a body, defers it, or skips it. */

// A statement that ends the test body, or the test, before a later line runs.
const JS_DEAD_RE = /(?<![\w$.])(?:return|throw)\b|\.\s*skip\s*\(|(?<![\w$.])(?:skip|pending)\s*\(|process\s*\.\s*exit\s*\(|(?<![\w$.])exit\s*\(/;
const PY_DEAD_RE = /^\s*(?:return\b|raise\b|pytest\.skip\s*\(|self\.skipTest\s*\(|sys\.exit\s*\(|exit\s*\(|os\._exit\s*\()/;
const PY_SKIP_DECORATOR_RE = /^\s*@.*(?:skip|xfail)/i;
const DEFERRED_RE = /(?<![\w$.])(?:setTimeout|setInterval|setImmediate|queueMicrotask|requestAnimationFrame)\s*\(|(?<![\w$])process\s*\.\s*nextTick\s*\(|\.\s*(?:addEventListener|addListener|on|once)\s*\(/;
// A statement that ends the body, or the test, before a later line runs (an unconditional one: `if (x) return` starts with `if`).
const DEAD_STATEMENT_RE = /^(?:return|throw)\b|^(?:this|t|test|ctx|context)\s*\.\s*(?:skip|fixme)\s*\(\s*\)|^(?:skip|pending)\s*\(|^process\s*\.\s*exit\s*\(|^exit\s*\(/;
const FAKE_TIMERS_RE = /\buseFakeTimers\s*\(|\.\s*(?:runAllTimers|runOnlyPendingTimers|advanceTimersByTime|advanceTimersToNextTimer|runAllTicks)\s*\(/;
const COMPLETES_RE = /(?<![\w$.])(?:done|resolve|next)\s*\(/;

module.exports = { JS_DEAD_RE, PY_DEAD_RE, PY_SKIP_DECORATOR_RE, DEFERRED_RE, DEAD_STATEMENT_RE, FAKE_TIMERS_RE, COMPLETES_RE };
