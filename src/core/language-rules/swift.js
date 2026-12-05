'use strict';
/** Swift line rules (matched on literal-mask.js masked lines). */

const FORCE_TRY_RE = /\btry!\s+/g;
const PURE_STR_LITERAL_RE = /^(?:#*"""[\s]*"""#*|"[\s]*"|#+?"[\s]*"#+)(?:\s*\+\s*(?:#*"""[\s]*"""#*|"[\s]*"|#+?"[\s]*"#+))*$/;
const REGEX_CALL_RE = /^(?:NSRegularExpression\s*\(\s*pattern\s*:\s*|Regex\s*\(\s*)/;
const ESCAPED_PATTERN_RE = /^NSRegularExpression\.escapedPattern\s*\(/;
const DATA_DETECTOR_RE = /^NSDataDetector\s*\(\s*types\s*:\s*([^)]+)\)/;
const STATIC_CHECK_TYPE_RE = /^(?:NSTextCheckingResult\.CheckingType(?:\.[A-Za-z_]\w*)+|\.rawValue|\s|\||UInt64\s*\(|\))+$/;
const INIT_CODER_RE = /\brequired\s+(?:(?:public|internal|open|fileprivate|private|convenience|nonisolated)\s+)*init\??\s*\(\s*coder\b/;
const UNAVAILABLE_ATTR_RE = /@available\s*\(\s*\*\s*,\s*unavailable\b/;

function maskedCallWindow(ctx, afterTryIdx) {
  const parts = [];
  let depth = 0;
  let opened = false;
  for (let k = ctx.index; k < Math.min(ctx.maskedLines.length, ctx.index + 20); k += 1) {
    const seg = k === ctx.index ? ctx.masked.slice(afterTryIdx) : ctx.maskedLines[k];
    parts.push(seg);
    for (let j = 0; j < seg.length; j += 1) {
      if (seg[j] === '(') { depth += 1; opened = true; }
      else if (seg[j] === ')' && opened && --depth === 0) return parts.join('\n');
    }
  }
  return parts.join('\n');
}

function firstArgSlice(text) {
  let depth = 0;
  for (let k = 0; k < text.length; k += 1) {
    const ch = text[k];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) return text.slice(0, k).trim(); depth -= 1; }
    else if (ch === ',' && depth === 0) return text.slice(0, k).trim();
  }
  return null;
}

function isPureEscapedPattern(arg) {
  const m = ESCAPED_PATTERN_RE.exec(arg);
  if (!m) return false;
  let depth = 0;
  for (let k = m[0].length - 1; k < arg.length; k += 1) {
    if (arg[k] === '(') depth += 1;
    else if (arg[k] === ')' && --depth === 0) return k === arg.length - 1;
  }
  return false;
}

function isInfallibleForceTry(ctx, afterTryIdx) {
  const win = maskedCallWindow(ctx, afterTryIdx).trimStart();
  const dd = DATA_DETECTOR_RE.exec(win);
  if (dd && STATIC_CHECK_TYPE_RE.test(dd[1].trim())) return true;
  const rm = REGEX_CALL_RE.exec(win);
  if (!rm) return false;
  const arg = firstArgSlice(win.slice(rm[0].length));
  return arg !== null && (PURE_STR_LITERAL_RE.test(arg) || (rm[0].startsWith('NSRegularExpression') && isPureEscapedPattern(arg)));
}

/** Quiet only when every `try!` on the line is a compile-time-constant regex or NSDataDetector literal. */
function quietForceTry(ctx) {
  FORCE_TRY_RE.lastIndex = 0;
  let m;
  let count = 0;
  while ((m = FORCE_TRY_RE.exec(ctx.masked)) !== null) {
    count += 1;
    if (!isInfallibleForceTry(ctx, m.index + m[0].length)) return null;
  }
  return count > 0 ? 'compile-time constant regex / NSDataDetector literal' : null;
}

/** Quiet compiler-required UIKit/AppKit `required init?(coder:)` and `@available(*, unavailable)` stubs. */
function quietFatalError(ctx) {
  if (INIT_CODER_RE.test(ctx.masked)) return 'required init?(coder:) boilerplate';
  for (let k = ctx.index - 1; k >= Math.max(0, ctx.index - 4); k -= 1) {
    const line = ctx.maskedLines[k].trim();
    if (!line) continue;
    if (INIT_CODER_RE.test(line) || UNAVAILABLE_ATTR_RE.test(line)) return 'required init?(coder:) or @available(*, unavailable) boilerplate';
    if (line.includes('}')) break;
  }
  return null;
}

const SWIFT_SPEC = {
  name: 'swift',
  displayName: 'Swift',
  extensions: ['.swift'],
  testFilePattern: /Tests?\.swift$|(^|\/)(?:[A-Za-z0-9_-]*Tests?|UITesting)\/|\.playground\//,
  patterns: [
    { name: 'fatal-error', pattern: /\bfatalError\s*\(/, severity: 'warning',
      quietIf: quietFatalError,
      message: 'fatalError crashes the app — use only for truly unrecoverable states',
      suggestion: 'Return an optional, throw, or degrade gracefully.' },
    { name: 'force-try', pattern: /\btry!\s/, severity: 'warning',
      quietIf: quietForceTry,
      message: 'try! crashes on error — handle with do/catch or try?',
      suggestion: 'Use do { try ... } catch { ... } or try? for optional handling.' },
    { name: 'force-unwrap', pattern: /!\s*(\.|\)|\r?$|,)/, severity: 'info',
      message: 'Force-unwrap — verify the value cannot be nil',
      suggestion: 'Use if-let, guard-let, or the nil-coalescing operator.' },
    { name: 'print-in-lib', pattern: /^\s*print\s*\(/, severity: 'info',
      message: 'print() in source — consider os_log or a logger',
      suggestion: 'Use Logger (Apple Unified Logging) for production code.' },
  ],
};

module.exports = { SWIFT_SPEC, quietForceTry, quietFatalError };
