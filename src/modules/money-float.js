/**
 * Money / Currency Float-Safety Detector Module.
 *
 * Storing currency in a floating-point type is the textbook bug
 * that every fintech eventually ships. `0.1 + 0.2 !== 0.3` is the
 * punchline — a $100.00 invoice becomes $99.99999999... after three
 * additions; a $0.01 fee over a million transactions accrues
 * hundreds of dollars of drift; a $19.99 line item rounds to $20.00
 * on display and to $19.989 in the database. Regulators call this
 * fraud. Tax authorities call this fraud. Your customers call this
 * fraud.
 *
 * The fix is always: use a fixed-precision decimal type. In JS:
 * Decimal.js, big.js, bignumber.js, dinero.js, currency.js. In
 * Python: the `decimal.Decimal` type from the stdlib. In Go:
 * `math/big` or `shopspring/decimal`. In Java: `BigDecimal`. The
 * anti-pattern we catch: a money-named variable (`price`, `total`,
 * `amount`, `tax`, `subtotal`, `balance`, currency codes like `usd`,
 * `eur`, etc.) assigned from `parseFloat(...)` / `Number(...)` in
 * JS or `float(...)` in Python, or receiving `.toFixed(0)` /
 * `.toFixed(1)` (sub-cent precision) when no decimal library is
 * visible in the file.
 *
 * Rules:
 *
 *   error:   JS: money-named variable assigned from `parseFloat(...)`
 *            or `Number(...)`.
 *            (rule: `money-float:js-parse-float:<rel>:<line>`)
 *
 *   error:   Python: money-named variable assigned from `float(...)`.
 *            (rule: `money-float:py-float-cast:<rel>:<line>`)
 *
 *   warning: `.toFixed(0)` or `.toFixed(1)` on a money-named variable.
 *            Sub-cent precision — rounding bugs are almost certain.
 *            (rule: `money-float:insufficient-precision:<rel>:<line>`)
 *
 *   error:   plain arithmetic (`*`, `/`, `+=`, `-=`, `*=`, `/=`) applied
 *            directly to a money-named identifier or property access with
 *            no decimal library in scope. JS has no separate int type —
 *            `price * (1 + taxRate)` and `total += item.price * item.qty`
 *            ARE float arithmetic, with no explicit cast required to
 *            trigger the exact `0.1 + 0.2 !== 0.3` bug this module exists
 *            to catch. EXCEPTION: the four generic accumulator names
 *            `total`/`balance`/`credit`/`margin` double as plain counters
 *            in real repos (`all.total += 1`, `total += items.length`) —
 *            those four only fire when the same statement also carries a
 *            SECOND, distinct money-named identifier (`total += item.price
 *            * item.qty` fires via `price`), and never fire on a bare
 *            integer increment or a `.length` read. Specific names
 *            (price, cost, fee, salary, ...) are unambiguous and keep
 *            firing alone.
 *            (rule: `money-float:arithmetic:<rel>:<line>`)
 *
 *   info:    Decimal library detected (safe-harbour marker).
 *            (rule: `money-float:decimal-library-ok`)
 *
 * Suppressions:
 *   - `// money-float-ok` / `# money-float-ok` on same or preceding line.
 *   - Test / spec / fixture paths downgrade error → warning.
 *   - If file imports a known decimal library (decimal.js, big.js,
 *     bignumber.js, dinero.js, currency.js, @decimal, or Python
 *     `decimal` / `from decimal import Decimal`), the entire file is
 *     treated as safe-harbour — no float-cast rule fires.
 *   - `.gatetestignore` for deliberate, legitimate corroborating samples
 *     (e.g. marketing/demo code that intentionally renders the anti-pattern).
 *
 * Competitors:
 *   - SonarQube has one Java-only rule on `float`/`double` for
 *     money — nothing for JS / Python / Go.
 *   - ESLint has nothing. Pylint has nothing. ruff has nothing.
 *   - Semgrep has a handful of community rules with high FP.
 *   - Nothing unifies JS + Python + library-aware safe-harbour at the gate.
 *
 * TODO(gluecron): host-neutral — pure static scan.
 */

const BaseModule = require('./base-module');
const { marker } = require('../core/inline-markers');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');

const JS_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
]);
const PY_EXTS = new Set(['.py']);


const SUPPRESS_RE = marker('money-float-ok', /\bmoney-float-ok\b/);

// Money-named identifiers. We anchor on the IDENTIFIER, not the
// value. Conservative list to keep FP rate low — only terms that
// are unambiguously about money.
const MONEY_NAME_RE =
  /\b(price|amount|total|cost|fee|tax|subtotal|balance|payment|charge|refund|credit|debit|salary|wage|rent|bill|invoice|revenue|profit|margin|discount|coupon|tip|gratuity|usd|eur|gbp|jpy|cad|aud|nzd|chf|dollar|dollars|euro|euros|pound|pounds|yen|yuan|rupee|peso|cents?)s?\b/i;

// #666: `money-float:arithmetic` fired on a duration parser
// (`apps/api/src/automation/freshness.ts:351`, seconds only, no money
// anywhere in the file) because several MONEY_NAME_RE words (`cost`,
// `charge`, `credit`, `discount`, currency codes, ...) double as ordinary
// English outside a money domain. Bare mul/div arithmetic (the shape with
// no cast and no compound accumulator, `price * 1.15`) now also requires a
// money-CONTEXT signal to appear somewhere in the file before it fires.
//
// Two tiers, because a single generic word is not always enough evidence
// on its own (customer follow-up, same file: `amount` appears three times
// as the numeric part of a `(\d+)\s*(ms|s|min|h|d|w)` duration parser — no
// other money signal anywhere — and firing on `amount` alone reproduced the
// exact false positive `price`/`currency`/etc. were added to fix):
//   - STRONG: unambiguous even alone (`cents`, `currency`, `price`,
//     `invoice`, `payment`, `stripe`, `tax`, `fee`), or a money-typed
//     import (`Money`) / an import from a payments-or-billing module.
//   - WEAK: common enough as ordinary English (`amount`, `total`,
//     `balance`, `cost`) that ONE occurrence — however many times it
//     repeats — proves nothing; firing requires a SECOND, DISTINCT signal
//     (strong or weak) elsewhere in the file. `total`+`balance` in the same
//     file corroborate each other; three `amount`s alone do not.
const STRONG_CONTEXT_WORD_RES = [
  /\bcents?\b/i, /\bcurrency\b/i, /\bprice\b/i, /\binvoice\b/i,
  /\bpayment\b/i, /\bstripe\b/i, /\btax\b/i, /\bfee\b/i,
];
const WEAK_CONTEXT_WORD_RES = [
  /\bamount\b/i, /\btotal\b/i, /\bbalance\b/i, /\bcost\b/i,
];
// A shared `Money` type, imported or used as a type annotation.
const MONEY_TYPED_IMPORT_RE = /\bimport\b[^;\n]{0,120}\bMoney\b|:\s*Money(?:\[\])?\b/;
// An import/require whose module path names a payments or billing
// subsystem (`from '../payments/client'`, `require('./billing/invoicer')`)
// even when the imported binding itself carries no money-named word.
const PAYMENTS_OR_BILLING_IMPORT_RE =
  /\b(?:import|require)\b[^;\n]{0,160}['"][^'"]*\b(?:payments?|billing)\b[^'"]*['"]/i;

function distinctWordTypesPresent(text, wordRes) {
  let n = 0;
  for (const re of wordRes) {
    if (re.test(text)) n += 1;
  }
  return n;
}

function hasMoneyContext(text) {
  if (MONEY_TYPED_IMPORT_RE.test(text) || PAYMENTS_OR_BILLING_IMPORT_RE.test(text)) return true;
  if (distinctWordTypesPresent(text, STRONG_CONTEXT_WORD_RES) >= 1) return true;
  // Weak words alone, in a capacity/scheduling file, are work units.
  if (NON_MONEY_DOMAIN_RE.test(text)) return false;
  // A weak signal only counts once corroborated by a SECOND, distinct
  // signal — which, since no strong signal or typed import matched above,
  // must be a second distinct WEAK word type.
  return distinctWordTypesPresent(text, WEAK_CONTEXT_WORD_RES) >= 2;
}

// A handful of MONEY_NAME_RE entries double as plain accumulator/counter
// names in non-money contexts (`all.total += 1`, `total += items.length`,
// a running `balance` of unrelated items, a loop `credit`/`margin` counter).
// For these — and ONLY these — the arithmetic rule (below) requires a SECOND,
// distinct money-named identifier in the same statement before firing, and
// never fires on a bare integer increment or a `.length` read. Specific
// names (price, cost, fee, salary, ...) are unambiguous and keep firing alone.
const GENERIC_MONEY_NAMES = new Set(['total', 'balance', 'credit', 'margin']);

// RHS shapes that are never a currency computation even when the accumulator
// is named `total`/`balance`/etc: a bare integer literal (`total += 1`) or a
// `.length` property read (`total += items.length`).
const TRIVIAL_INCREMENT_RHS_RE = /^\s*\d+\s*;?\s*$/;
const DOT_LENGTH_RHS_RE = /^\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.length\s*;?\s*$/;

// sazvy #9003: `totals.sent` / `metrics.totals.clicks` - a money word in a
// NON-final segment with a final segment that is a known COUNT word is a
// message/event count, not money. Every other leaf behaves as before.
const COUNT_LEAF_RE = /^(sent|deferred|opened|clicks?|clicked|count|delivered|bounced|failed|retr(?:y|ies)|attempts?|views?|visits?|items?|rows?|messages?|emails?|users?|errors?|hits?|events?)$/i;
function isCountLeafOnMoneyParent(identifier) {
  const parts = String(identifier || '').split('.');
  if (parts.length < 2 || !COUNT_LEAF_RE.test(parts[parts.length - 1])) return false;
  return parts.slice(0, -1).some((p) => MONEY_NAME_RE.test(p));
}

// quantity x price is real money math: the count-leaf exception holds only when
// no OTHER operand in the expression is money-shaped (a money-named or
// price/rate/fx-style identifier, a 2-decimal literal, or a dotted name that is
// not itself a count leaf).
const MONEY_OPERAND_RE = /\b(price|rate|fx|cost|fee|amount|tax)s?\b/i;
function hasMoneyShapedOperand(code, mArith) {
  const before = code.slice(0, mArith.index);
  const eq = before.lastIndexOf('=');
  const expr = (eq >= 0 ? before.slice(eq + 1) : before)
    + ' ' + code.slice(mArith.index + mArith[1].length);
  if (/(?:^|[^\w.])\d*\.\d{2}(?!\d)/.test(expr)) return true;
  const idRe = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g;
  let m;
  while ((m = idRe.exec(expr)) !== null) {
    if (isCountLeafOnMoneyParent(m[0])) continue;
    const spaced = m[0].replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[._]/g, ' ');
    if (MONEY_NAME_RE.test(spaced) || MONEY_OPERAND_RE.test(spaced)) return true;
  }
  return false;
}

function isGenericMoneyName(identifier) {
  const parts = String(identifier || '').split('.');
  return GENERIC_MONEY_NAMES.has(parts[parts.length - 1].toLowerCase());
}

function isTrivialIncrementRhs(rhs) {
  const trimmed = String(rhs || '').trim();
  return TRIVIAL_INCREMENT_RHS_RE.test(trimmed) || DOT_LENGTH_RHS_RE.test(trimmed);
}

// True when `line` carries a money-named identifier OTHER than `exclude`
// (case-insensitive, whole-word) — corroboration required before a generic
// accumulator name fires on its own. `exclude` may be a dotted access
// (`stats.total`); the identifier tokenizer below yields dotted paths as
// SEPARATE tokens (`stats`, `total`), so comparison is against `exclude`'s
// own last dotted segment — otherwise the accumulator's tail token (`total`)
// never matches the full dotted exclude string and self-corroborates.
function hasCorroboratingMoneyIdentifier(line, exclude) {
  const excludeParts = String(exclude || '').toLowerCase().split('.');
  const excludeLast = excludeParts[excludeParts.length - 1];
  const idRe = /[A-Za-z_$][\w$]*/g;
  let m;
  while ((m = idRe.exec(line)) !== null) {
    if (m[0].toLowerCase() === excludeLast) continue;
    if (MONEY_NAME_RE.test(m[0])) return true;
  }
  return false;
}

// A `/` immediately followed by 0-3 lowercase regex-flag letters then `.` is
// almost certainly a JS regex literal's closing delimiter chained straight
// into a method call (`/pattern/i.test(x)`), not division — e.g. a money-named
// word inside a regex alternation like `/credit|balance/i.test(msg)` reads as
// "credit / i" to a naive identifier-then-operator scan. Real division never
// has zero whitespace on both sides AND a bare method call as the divisor.
const REGEX_LITERAL_TAIL_RE = /^[a-z]{0,3}\./;

// JS: `const price = parseFloat(...)` / `let total = Number(...)` /
// `var amount = +input`.
// `const price: number = parseFloat(` -- scanned, not matched: the old regex's
// `[:\w<>\s,|&]*=` ran to the end of the line from every `let`/`const`
// (quadratic on a long line). `runEnd` memoises the end of the annotation run
// across the ascending candidates, so the whole line costs O(n).
const DECL_HEAD_RE = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*/g;
const ANNOTATION_CHAR_RE = /[:\w<>\s,|&]/;
const FLOAT_CALL_RE = /\s*(parseFloat|Number)\s*\(/y;
function matchAssignFloat(code) {
  const head = new RegExp(DECL_HEAD_RE.source, 'g');
  let runStart = -1;
  let runEnd = -1;
  let h;
  while ((h = head.exec(code)) !== null) {
    const k = head.lastIndex;
    if (k < runStart || k > runEnd) {
      runStart = k;
      runEnd = k;
      while (runEnd < code.length && ANNOTATION_CHAR_RE.test(code[runEnd])) runEnd += 1;
    }
    if (code[runEnd] !== '=') continue;
    FLOAT_CALL_RE.lastIndex = runEnd + 1;
    const call = FLOAT_CALL_RE.exec(code);
    if (!call) continue;
    const m = [code.slice(h.index, FLOAT_CALL_RE.lastIndex), h[1], call[1]];
    m.index = h.index;
    return m;
  }
  return null;
}
// Class / object property form: `this.price = parseFloat(...)` /
// `obj.total = Number(...)`.
const JS_PROP_FLOAT_RE =
  /(?<![\w$])(?:this|[A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*=\s*(parseFloat|Number)\s*\(/;

// Python: `price = float(x)` / `self.total = float(x)`.
const PY_ASSIGN_FLOAT_RE =
  /\b(?:self\.)?([A-Za-z_][\w]*)\s*(?::\s*[\w[\]., ]+)?\s*=\s*float\s*\(/;

// `.toFixed(N)`. We capture N so we can check precision.
// Anchored on the literal `.toFixed(N)` and the receiver read backwards: the unanchored `([A-Za-z_$][\w$]*)\.toFixed` restarted at
// every position of a long identifier (64 KB took 34 s). Returns the first match as the regex did: [full, receiver, digits] + index
// (the receiver's first identifier-start character, so `1abc.toFixed(2)` still reads `abc`).
const TOFIXED_CALL_RE = /\.toFixed\s*\(\s*(\d+)\s*\)/g;
const TOFIXED_IDENT_CH = /[\w$]/;
const TOFIXED_START_CH = /[A-Za-z_$]/;
function matchToFixed(code) {
  const re = new RegExp(TOFIXED_CALL_RE.source, 'g');
  let m;
  while ((m = re.exec(code)) !== null) {
    let s = m.index;
    while (s > 0 && TOFIXED_IDENT_CH.test(code[s - 1])) s--;
    let p = s;
    while (p < m.index && !TOFIXED_START_CH.test(code[p])) p++;
    if (p >= m.index) continue;
    const out = [code.slice(p, re.lastIndex), code.slice(p, m.index), m[1]];
    out.index = p;
    return out;
  }
  return null;
}

// Compound assignment directly on a money-named identifier — e.g.
// `total += item.price * item.qty`. The accumulator itself never goes
// through parseFloat/Number, but every `+=` on a JS number IS float
// arithmetic, so this is the same bug class as the explicit-cast rule.
const JS_COMPOUND_ASSIGN_RE = /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*(\+=|-=|\*=|\/=)/;

// Multiplication / division directly on a money-named identifier or
// money-named property access (`price * (...)`, `item.price * item.qty`).
// Negative lookahead on `=` excludes `*=`/`/=` (handled by the compound-
// assignment rule above) and `==`/`===`.
// Linear scan, not a regex: `\b(ident\.)*ident\s*[*/]` backtracked quadratically
// on a long dotted chain with no operator (160 KB `total.total.` took seconds).
// Returns the same shape the regex did: [full, chain, op] with `.index`.
const IDENT_START_RE = /[A-Za-z_$]/;
const WORD_CHAR_RE = /[\w$]/;
function chainEndingAt(code, end) {
  let i = end;
  while (i > 0 && WORD_CHAR_RE.test(code[i - 1])) i -= 1;
  if (i === end || !IDENT_START_RE.test(code[i])) return -1;
  while (i > 1 && code[i - 1] === '.' && WORD_CHAR_RE.test(code[i - 2])) {
    let j = i - 1;
    while (j > 0 && WORD_CHAR_RE.test(code[j - 1])) j -= 1;
    if (!IDENT_START_RE.test(code[j])) break;
    i = j;
  }
  return i;
}
function nonSpaceFollows(code, from) {
  for (let i = from; i < code.length; i += 1) if (!/\s/.test(code[i])) return true;
  return false;
}
function matchMulDiv(code) {
  for (let op = 0; op < code.length; op += 1) {
    const ch = code[op];
    if ((ch !== '*' && ch !== '/') || code[op + 1] === '=' || !nonSpaceFollows(code, op + 1)) continue;
    let end = op;
    while (end > 0 && /\s/.test(code[end - 1])) end -= 1;
    const start = chainEndingAt(code, end);
    if (start < 0) continue;
    const m = [code.slice(start, op + 1), code.slice(start, end), ch];
    m.index = start;
    return m;
  }
  return null;
}

// Minor-units display: `cents / 100` (or 1000, 10000) whose result is
// consumed by a formatter on the same line — Math.round/floor/ceil,
// .toFixed, Intl.NumberFormat / toLocaleString — or interpolated straight
// into a template literal. The identifier must NAME minor units (cents,
// pence, minor, subunit, satoshi…) so `price / 100` still fires.
const MINOR_UNITS_NAME_RE = /(?:^|[._$])(?:cents?|pence|pennies|minor(?:Units?)?|sub[-_]?units?|sat(?:oshi)?s?|_?in_?cents)$/i;
const DISPLAY_FORMATTER_RE = /\bMath\.(?:round|floor|ceil|trunc)\s*\(|\.toFixed\s*\(|\bIntl\.NumberFormat\b|\.toLocaleString\s*\(|\.format\s*\(/;

// issue #633 (2026-09-22): `const label = cents / 100;` — no formatter call
// and no template literal on the SAME line, so it fell through the two
// checks above and fired as "money arithmetic" even though nothing is
// stored: the result goes straight into a variable the FILE ITSELF names
// as display text. The identifier, not the value (same principle as
// MONEY_NAME_RE) — a target named `label`/`display`/`text`/… is read by a
// person, not persisted or computed on further, so this is the same
// "render minor units for a human" idiom the formatter/template checks
// already exempt. `total`/`amount`/etc. as a target name do NOT match this
// list — only names that say "this is text for display", so `const total =
// cents / 100` (a stored, further-computable total) still fires.
const DISPLAY_TARGET_WORDS = new Set([
  'label', 'display', 'formatted', 'text', 'caption', 'pretty', 'readable',
  'string', 'str', 'html', 'markup', 'title', 'subtitle', 'placeholder',
]);
// `const label =` / `let display: string =` / bare `label = ` reassignment,
// optionally opening one or more parens before the arithmetic starts
// (`const label = (cents / 100).toFixed(2)`).
// Linear scan replacing `(?:kw\s+)?(ident)\s*(?::[^=]+)?=\s*\(*$`, whose
// `:[^=]+` ran to the end of the line from every identifier (quadratic on a
// long annotation-looking line). Returns [full, name] or null.
const IDENT_TOKEN_RE = /[A-Za-z_$][\w$]*/g;
function assignTarget(before) {
  let end = before.length;
  while (end > 0 && before[end - 1] === '(') end -= 1;
  while (end > 0 && /\s/.test(before[end - 1])) end -= 1;
  if (end === 0 || before[end - 1] !== '=') return null;
  const head = before.slice(0, end - 1);
  const region = head.slice(head.lastIndexOf('=') + 1);
  IDENT_TOKEN_RE.lastIndex = 0;
  let t;
  while ((t = IDENT_TOKEN_RE.exec(region)) !== null) {
    let k = t.index + t[0].length;
    while (k < region.length && /\s/.test(region[k])) k += 1;
    if (region[k] === ':' && k + 1 < region.length) return [region.slice(t.index), t[0]];
  }
  const tail = /([A-Za-z_$][\w$]*)\s*$/.exec(head.slice(Math.max(0, head.length - 256)));
  return tail ? [tail[0], tail[1]] : null;
}
function nameWords(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[_\-\s]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}
function isDisplayTargetName(name) {
  return nameWords(name).some((w) => DISPLAY_TARGET_WORDS.has(w));
}

// An identifier whose own name says it holds integer minor units (`cents`,
// `totalCents`, `price_cents`, `row.amountMicros`). Adding or subtracting
// integers is exact, and `Number(x)` of such a column is a width change, not a
// fractional parse. Multiplying or dividing it by a rate still fires.
const MINOR_UNIT_WORDS = new Set(['cent', 'cents', 'pence', 'pennies', 'micros', 'minor', 'subunits', 'subunit', 'sats', 'satoshis']);
function isMinorUnitsIdentifier(id) {
  const parts = String(id || '').split('.');
  return nameWords(parts[parts.length - 1]).some((w) => MINOR_UNIT_WORDS.has(w));
}
// The money-named identifiers on the right of a compound assignment are all
// minor-unit integers (and there is at least one): `total += row.priceCents`.
function rhsIsAllMinorUnits(rhs) {
  const ids = String(rhs || '').match(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g) || [];
  const money = ids.filter((id) => MONEY_NAME_RE.test(id.split('.').pop()));
  return money.length > 0 && money.every(isMinorUnitsIdentifier);
}

// Layout maths is not currency: a bar height or an SVG coordinate that is the
// RATIO of a money-named series to a normaliser (`const h = (s.cents / max) *
// 100`, `<rect height={s.cents / max} />`) is a series fitted to a canvas.
// It takes ALL of: (1) a division whose denominator is an identifier (a ratio,
// not a rate: `amount * 0.2` and `total * 1.0825` are never exempt), (2) layout
// context, either an attribute position (`height={...}`) or a layout-named
// target in a file that draws (SVG / canvas / a chart library), and (3) no
// OTHER money-named operand on the line.
const LAYOUT_CONTEXT_RE = /<svg\b|\bviewBox\b|\bcreateElementNS\b|\bgetContext\s*\(|<canvas\b|\bfrom\s+['"](?:d3[\w-]*|recharts|chart\.js|victory[\w-]*|@visx\/[\w-]+|@nivo\/[\w-]+|react-chartjs-2)['"]|\brequire\(\s*['"](?:d3[\w-]*|chart\.js)['"]/i;
const GEOMETRY_TARGET_WORDS = new Set([
  'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'w', 'h', 'width', 'height', 'pct', 'percent', 'percentage',
  'ratio', 'fraction', 'radius', 'angle', 'bar', 'points', 'coord', 'coords',
]);
const GEOMETRY_ATTR_RE = /\b(?:x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|width|height|points|transform|strokeDasharray|strokeDashoffset)\s*=\s*\{[^}]*$/;
function isGeometryUse(code, mArith, opIdx, layout) {
  if (mArith[2] !== '/' || !/^\s*\(?\s*[A-Za-z_$]/.test(code.slice(opIdx + 1))) return false;
  const before = code.slice(0, mArith.index);
  const target = assignTarget(before);
  const placed = GEOMETRY_ATTR_RE.test(before)
    || (layout && !!target && nameWords(target[1]).some((w) => GEOMETRY_TARGET_WORDS.has(w)));
  if (!placed) return false;
  return !hasCorroboratingMoneyIdentifier(code, mArith[1]);
}

// Capacity and scheduling code uses `cost`, `total` and `balance` for work
// units. A file in that domain with no STRONG money signal is not currency.
const NON_MONEY_DOMAIN_RE = /\b(?:capacity|replicas?|cpu|utili[sz]ation|autoscal\w*|runners?|throughput|latency|scheduler|scheduling|queue[_ ]?depth|workloads?)\b/i;

// Object keys the file fills from SQL `count(...)` or a `::int` cast —
// `{ total: count() }`, `{ n: sql<number>`count(*)::int` }`. A generic money
// word (`total`) assigned from `Number(row.total)` where `total` is one of
// these keys is a row count, not an amount (Gluecron symbols.tsx:536,
// repair-flywheel.ts:193, health-score.ts:75).
const SQL_COUNT_KEY_RE =
  /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*:\s*(?:sql\s*(?:<[^>]*>)?\s*`[^`]*?(?:\bcount\s*\(|::\s*int\b)[^`]*`|count\s*\(\s*\))/g;
// The aliased form: `sum(x)::int AS total` / `::bigint as "total"` in a SQL
// string. The cast says the column is an integer; the alias is the key a row
// is read back under.
const SQL_INT_ALIAS_RE = /::\s*(?:int|integer|int4|int8|bigint|smallint)\b[^`'"\n;]*?\bas\s+"?([A-Za-z_$][\w$]*)"?/gi;
function sqlCountKeys(text) {
  const keys = new Set();
  const re = new RegExp(SQL_COUNT_KEY_RE.source, 'g');
  let m;
  while ((m = re.exec(text)) !== null) keys.add(m[1]);
  const alias = new RegExp(SQL_INT_ALIAS_RE.source, 'gi');
  while ((m = alias.exec(text)) !== null) keys.add(m[1]);
  return keys;
}
function isCountCast(name, rest, countKeys) {
  if (!countKeys.size || !isGenericMoneyName(name)) return false;
  const re = /(?:\.|\?\.)([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = re.exec(rest)) !== null) if (countKeys.has(m[1])) return true;
  return false;
}

// Names the file itself pins to an integer: `const amount =
// Math.max(0, Math.floor(x))` / `Math.round(x)`. An integer times an integer
// constant (`amount * BPS`, `dollars * 100`) is exact — no IEEE-754 drift.
const INT_DECL_HEAD_RE = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*/g;
const INT_DECL_TAIL_RE = /\s*(?:Math\.max\(\s*\d+\s*,\s*)?Math\.(?:floor|round|trunc|ceil)\s*\(/y;
function integerNames(text) {
  const names = new Set();
  const head = new RegExp(INT_DECL_HEAD_RE.source, 'g');
  let eq = -2; // next '=' at or after the last probe; candidates ascend, so one indexOf per gap
  let m;
  while ((m = head.exec(text)) !== null) {
    const k = head.lastIndex;
    let at = k;
    if (text[k] === ':') {
      if (eq < k + 1) eq = text.indexOf('=', k + 1);
      if (eq === -1) break; // no '=' left in the file: no later declaration can match
      if (eq === k + 1) continue; // `[^=]+` needs one char of annotation
      at = eq;
    }
    if (text[at] !== '=') continue;
    INT_DECL_TAIL_RE.lastIndex = at + 1;
    if (INT_DECL_TAIL_RE.test(text)) names.add(m[1]);
  }
  return names;
}
// Time and count quantities named like money (Merjax src/lib/ci-burst-guard.ts:
// `const cost = Math.ceil(ms / HOUR_MS); margin -= cost;`, machine-hours). The
// evidence is the declaration itself: `const|let|var NAME = <init>` whose
// initializer (read to its TRUE end, across brackets and continued lines)
// carries a time/count unit word (`hours`, `HOUR_MS`, `durationMs`, `length`,
// `count`; a Math.ceil alone is not evidence) and NO currency signal (a money
// word, a rate word, `fx`, `qty`, a non-integer literal, or a string operand
// whose body the masker blanked: unknown, never exempt).
//
// Writes are found by a TOKEN scan of the whole masked file, not by matching
// assignment statements: an identifier (not a property: `a.cost` is not `cost`)
// followed by `=` or a compound operator, `++`/`--` on either side, or any
// binding form (parameter, catch parameter, destructuring target, for-of/in
// head, import, function/class name, a declaration with no initializer) is a
// write wherever it sits, nested in a right side, an arrow body or an object
// literal. Every write's right side is read with the same end-of-expression
// reader and must be unit-derived (a still-exempt name on it counts as a unit
// word); a binding with no readable value removes the name. Scope is not
// tracked: the name is out for the whole file (a false alarm beats a false
// quiet). One pass, linear in the file; a right side longer than EXPR_CAP
// tokens is unknown, and unknown disqualifies.
const UNIT_WORDS = new Set([
  'hour', 'hours', 'minute', 'minutes', 'min', 'mins', 'second', 'seconds', 'sec', 'secs',
  'ms', 'millis', 'milliseconds', 'duration', 'elapsed', 'uptime', 'timeout', 'ticks',
  'day', 'days', 'week', 'weeks', 'count', 'counts', 'length', 'size',
]);
// Words that make an initializer a currency computation: a rate (`hours * rate`,
// `hours * tariff`, `size * perByte`: the word `per` of `perMinute|perHour|...`).
const RATE_WORDS = new Set(['rate', 'fx', 'qty', 'tariff', 'tariffs', 'per', 'billing', 'billings', 'multiplier', 'multipliers', 'factor', 'factors']);
const TOKEN_RE = /([A-Za-z_$][\w$]*)|(\d[\w.]*|\.\d\w*)|(\n)|([`'"])|(>>>=|\*\*=|&&=|\|\|=|\?\?=|<<=|>>=|>>>|===|!==|\.\.\.|\?\.(?!\d)|=>|==|!=|<=|>=|&&|\|\||\?\?|\+\+|--|\*\*|<<|>>|[-+*/%&|^]=|\S)/g;
const T_ID = 0;
const T_NUM = 1;
const T_QUOTE = 2;
const T_OP = 3;
function tokenize(joined) {
  const kind = [];
  const text = [];
  const nl = [];
  const ln = [];
  let line = 0;
  let sawNl = 0;
  const re = new RegExp(TOKEN_RE.source, 'g');
  let m;
  while ((m = re.exec(joined)) !== null) {
    if (m[3] !== undefined) { line += 1; sawNl = 1; continue; }
    kind.push(m[1] !== undefined ? T_ID : m[2] !== undefined ? T_NUM : m[4] !== undefined ? T_QUOTE : T_OP);
    text.push(m[0]);
    nl.push(sawNl);
    ln.push(line);
    sawNl = 0;
  }
  return { kind, text, nl, ln, n: text.length };
}
function matchBrackets(tk) {
  const match = new Int32Array(tk.n).fill(-1);
  const stack = [];
  for (let i = 0; i < tk.n; i += 1) {
    if (tk.kind[i] !== T_OP) continue;
    const t = tk.text[i];
    if (t === '(' || t === '[' || t === '{') stack.push(i);
    else if ((t === ')' || t === ']' || t === '}') && stack.length) match[stack.pop()] = i;
  }
  return match;
}
const WRITE_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '&&=', '||=', '??=']);
const NON_CONTINUING_PREV = new Set([')', ']', '}', ';', '++', '--']);
const KEYWORD_OPERATORS = new Set(['in', 'instanceof', 'typeof', 'new', 'await', 'void', 'delete', 'yield', 'of']);
const CONTINUING_NEXT = new Set([
  '.', '?.', '(', '[', '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??', '?', ':', '<', '>', '<=', '>=',
  '==', '!=', '===', '!==', '<<', '>>', '>>>', ',', '=>', 'in', 'instanceof', 'as', 'satisfies',
]);
const EXPR_CAP = 400;
// Index just past the expression that starts at token `start` (exclusive end),
// or -1 when it runs past EXPR_CAP tokens (unknown). Ends at `;` or `,` at depth
// 0, at an unmatched closer, or at a newline at depth 0 where the previous token
// is not an operator and the next token does not continue an expression.
function exprEnd(tk, start) {
  let depth = 0;
  const limit = Math.min(tk.n, start + EXPR_CAP);
  for (let j = start; j < limit; j += 1) {
    const t = tk.text[j];
    if (depth === 0 && tk.nl[j] && j > 0 && !tokenContinues(tk, j)) return j;
    if (tk.kind[j] !== T_OP) continue;
    if (t === '(' || t === '[' || t === '{') depth += 1;
    else if (t === ')' || t === ']' || t === '}') { if (depth === 0) return j; depth -= 1; }
    else if (depth === 0 && (t === ';' || t === ',')) return j;
  }
  return limit >= tk.n ? tk.n : -1;
}
function tokenContinues(tk, j) {
  const pk = tk.kind[j - 1];
  const pt = tk.text[j - 1];
  if (pk === T_OP && !NON_CONTINUING_PREV.has(pt)) return true;
  if (pk === T_ID && KEYWORD_OPERATORS.has(pt)) return true;
  return tk.kind[j] === T_OP || tk.kind[j] === T_ID ? CONTINUING_NEXT.has(tk.text[j]) || WRITE_OPS.has(tk.text[j]) : false;
}
const DECL_KEYWORDS = new Set(['const', 'let', 'var']);
const NOT_PARAM_HEADS = new Set(['if', 'for', 'while', 'switch', 'with', 'return', 'else', 'do', 'typeof', 'in', 'of', 'await']);
const moneyishMemo = new Map();
function isMoneyishName(name) {
  let v = moneyishMemo.get(name);
  if (v === undefined) {
    v = MONEY_NAME_RE.test(name) || nameWords(name).some((w) => MONEY_NAME_RE.test(w));
    if (moneyishMemo.size > 5000) moneyishMemo.clear();
    moneyishMemo.set(name, v);
  }
  return v;
}
// ---- B. The closed grammar of a unit-derived right side (anything outside it fires) ----
//   expr    := term (('+' | '-') term)*
//   term    := factor (('/' | '%') divisor)*  [`as T`]
//   factor  := unit chain | exempt name | Math.ceil|floor|round|trunc|max|min(expr, ...) | '(' expr ')'
//   divisor := integer conversion constant | unit-named ALL_CAPS constant (HOUR_MS, MS_PER_HOUR)
// A unit chain is `a.b.c` whose last segment carries a unit word and whose segments carry
// no money or rate word. Multiplication never appears: the names judged here are money-named,
// and `minutes * 60` under a money name is an hourly rate. No unary operators, calls other
// than the Math list, index access, `||`/`??`/ternary, literals as terms. A generic
// accumulator (margin, total, balance, credit) may also add or subtract a neutral
// identifier chain (`b.hours - used`) as long as a unit term is present.
const MATH_FNS = new Set(['ceil', 'floor', 'round', 'trunc', 'max', 'min']);
const CONVERSION_CONSTANTS = [86400, 3600, 1024, 1000, 365, 60, 24, 7];
function isConversionConstant(n) {
  if (n === 1) return true;
  return n > 1 && CONVERSION_CONSTANTS.some((c) => n % c === 0 && isConversionConstant(n / c));
}
const GRAMMAR_DEPTH_CAP = 40;
function chainOf(g) {
  const { tk } = g;
  const segs = [tk.text[g.i]];
  g.i += 1;
  while (g.i + 1 < g.e && (tk.text[g.i] === '.' || tk.text[g.i] === '?.') && tk.kind[g.i + 1] === T_ID) {
    segs.push(tk.text[g.i + 1]);
    g.i += 2;
  }
  return segs;
}
function gFactor(g, neutralOk) {
  const { tk } = g;
  if (!g.ok || g.i >= g.e) { g.ok = false; return; }
  const t = tk.text[g.i];
  if (tk.kind[g.i] === T_OP && t === '(') {
    g.i += 1;
    gGroup(g, ')');
  } else if (tk.kind[g.i] === T_ID && t === 'Math' && tk.text[g.i + 1] === '.' && MATH_FNS.has(tk.text[g.i + 2]) && tk.text[g.i + 3] === '(') {
    g.i += 4;
    gGroup(g, ')', true);
  } else if (tk.kind[g.i] === T_ID) gChain(g, neutralOk);
  else g.ok = false;
  if (g.ok && g.i + 1 < g.e && tk.text[g.i] === 'as' && tk.kind[g.i + 1] === T_ID) g.i += 2;
}
function gGroup(g, close, list) {
  g.depth += 1;
  if (g.depth > GRAMMAR_DEPTH_CAP) { g.ok = false; return; }
  gExpr(g, g.generic);
  while (g.ok && list && g.tk.text[g.i] === ',') { g.i += 1; gExpr(g, g.generic); }
  if (g.ok && g.tk.text[g.i] === close && g.i < g.e) g.i += 1; else g.ok = false;
  g.depth -= 1;
}
function gChain(g, neutralOk) {
  const { tk } = g;
  const nextTok = g.i;
  const segs = chainOf(g);
  const after = g.i < g.e ? tk.text[g.i] : '';
  if (after === '(' || after === '[' || tk.kind[nextTok - 1] === T_OP && (tk.text[nextTok - 1] === '.' || tk.text[nextTok - 1] === '?.')) { g.ok = false; return; }
  if (segs.length === 1 && g.cands && g.cands.has(segs[0])) { g.unit = true; g.refs.push(segs[0]); return; }
  for (const seg of segs) {
    for (const w of nameWords(seg)) if (MONEY_NAME_RE.test(w) || RATE_WORDS.has(w)) { g.ok = false; return; }
  }
  if (nameWords(segs[segs.length - 1]).some((w) => UNIT_WORDS.has(w))) { g.unit = true; return; }
  if (!neutralOk) g.ok = false;
}
function gDivisor(g) {
  const { tk } = g;
  const t = g.i < g.e ? tk.text[g.i] : '';
  if (tk.kind[g.i] === T_NUM && /^\d+$/.test(t) && isConversionConstant(Number(t))) { g.i += 1; return; }
  if (tk.kind[g.i] === T_ID && /^[A-Z][A-Z0-9_]*$/.test(t)) {
    const words = nameWords(t);
    if (words.some((w) => UNIT_WORDS.has(w)) && words.every((w) => UNIT_WORDS.has(w) || w === 'per')) { g.i += 1; return; }
  }
  g.ok = false;
}
function gExpr(g, neutralOk) {
  gTerm(g, neutralOk);
  while (g.ok && g.i < g.e && (g.tk.text[g.i] === '+' || g.tk.text[g.i] === '-') && g.tk.kind[g.i] === T_OP) {
    g.i += 1;
    gTerm(g, neutralOk);
  }
}
function gTerm(g, neutralOk) {
  gFactor(g, neutralOk);
  while (g.ok && g.i < g.e && g.tk.kind[g.i] === T_OP && (g.tk.text[g.i] === '/' || g.tk.text[g.i] === '%')) {
    g.i += 1;
    gDivisor(g);
  }
}
// { ok, refs }: tokens [s, e) are exactly one grammar expression carrying a unit term
// (e < 0 = unknown). `cands` are the still-exempt names that count as unit terms.
function parseGrammar(tk, s, e, cands, generic) {
  if (e < 0 || e <= s) return { ok: false, refs: [] };
  const g = { tk, i: s, e, cands, generic, unit: false, refs: [], ok: true, depth: 0 };
  gExpr(g, generic);
  return { ok: g.ok && g.i === e && g.unit, refs: g.refs };
}
// ---- A. Every later occurrence of a candidate name must be positively a read ----
const READ_PREV_OPS = new Set([
  '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??', '<', '<=', '>=', '==', '!=', '===', '!==', '<<', '>>', '>>>',
  ...WRITE_OPS, '(', ',', '[', '?', ':', '!', '~', '=>',
]);
const READ_PREV_WORDS = new Set(['return', 'typeof', 'await', 'yield', 'case', 'throw', 'void']);
const READ_NEXT_OPS = new Set([
  '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??', '<', '>', '<=', '>=', '==', '!=', '===', '!==', '<<', '>>', '>>>',
  ';', ',', ']', '}', ':', '?',
]);
const NEWLINE_BAD_NEXT = new Set([...WRITE_OPS, '++', '--', '!', '.', '?.', '(', '[', '=>', '...', 'as', 'satisfies', 'of', 'in', 'instanceof']);
function readNextOk(tk, j) {
  if (j >= tk.n) return true;
  const t = tk.text[j];
  if (tk.kind[j] === T_OP && READ_NEXT_OPS.has(t)) return true;
  if (!tk.nl[j]) return false;
  return !(NEWLINE_BAD_NEXT.has(t) || tk.kind[j] === T_QUOTE);
}
// The name at i is a read when the token before it is in the closed set (never `++`, `as`,
// a `<Type>` cast's `>`, a declaration, a binding) and what follows it (after a run of
// closing parens) is not an assignment, `++`/`--`, `as`/`satisfies`, `!`, `of`/`in` or `=>`.
function isReadContext(tk, i) {
  if (i === 0) return false;
  const pt = tk.text[i - 1];
  if (tk.kind[i - 1] === T_ID ? !READ_PREV_WORDS.has(pt) : !READ_PREV_OPS.has(pt) && !(pt === '{' && tk.text[i - 2] === '$')) return false;
  if (pt === '(') {
    let b = i - 1;
    while (b > 0 && tk.text[b] === '(') b -= 1;
    if (tk.text[b] === '++' || tk.text[b] === '--') return false;
  }
  let j = i + 1;
  while (j < tk.n && tk.kind[j] === T_OP && tk.text[j] === ')') j += 1;
  return readNextOk(tk, j);
}
function paramsGroup(tk, o, c) {
  const nx = c + 1 < tk.n ? tk.text[c + 1] : '';
  if (nx === '=>') return true;
  const pv = o > 0 ? tk.text[o - 1] : '';
  if (pv === 'catch') return true;
  const named = o > 0 && ((tk.kind[o - 1] === T_ID && !NOT_PARAM_HEADS.has(pv)) || pv === '*');
  if (nx === '{') return named;
  if (nx !== ':') return false;
  for (let k = c + 2; k < Math.min(tk.n, c + 60); k += 1) {
    if (tk.text[k] === ';') return false;
    if (tk.text[k] === '=>' || tk.text[k] === '{') return true;
  }
  return false;
}
function markBindingRange(tk, a, b, forced) {
  for (let k = a; k < b; k += 1) if (tk.kind[k] === T_ID && isMoneyishName(tk.text[k])) forced.add(tk.text[k]);
}
// Bracketed binding forms: parameter lists, destructuring targets, for-of/in heads.
function scanOpener(tk, i, match, forced) {
  const c = match[i];
  if (c < 0) return;
  const t = tk.text[i];
  const nx = c + 1 < tk.n ? tk.text[c + 1] : '';
  if (t === '(') {
    if (paramsGroup(tk, i, c) || WRITE_OPS.has(nx) || nx === '++' || nx === '--') markBindingRange(tk, i + 1, c, forced);
    return;
  }
  const pv = i > 0 ? tk.text[i - 1] : '';
  if (nx === '=' || ((nx === 'of' || nx === 'in') && (DECL_KEYWORDS.has(pv) || pv === '('))) markBindingRange(tk, i + 1, c, forced);
}
function scanImport(tk, i, forced) {
  if (tk.text[i + 1] === '(' || tk.text[i + 1] === '.') return;
  for (let k = i + 1; k < Math.min(tk.n, i + 300); k += 1) {
    if (tk.kind[k] === T_QUOTE || tk.text[k] === ';' || tk.text[k] === 'from') return;
    if (tk.kind[k] === T_ID && isMoneyishName(tk.text[k])) forced.add(tk.text[k]);
  }
}
// The `=` of `const NAME: Type = init`, or -1.
function typedDeclEquals(tk, i) {
  for (let k = i + 2; k < Math.min(tk.n, i + 60); k += 1) {
    if (tk.text[k] === '=') return k;
    if (tk.text[k] === ';') return -1;
  }
  return -1;
}
function scanIdentifier(tk, i, st) {
  const name = tk.text[i];
  if (!isMoneyishName(name)) return;
  const pv = i > 0 ? tk.text[i - 1] : '';
  const nx = i + 1 < tk.n ? tk.text[i + 1] : '';
  if (i > 0 && tk.kind[i - 1] === T_OP && (pv === '.' || pv === '?.')) return;
  if (i > 0 && tk.kind[i - 1] === T_ID && DECL_KEYWORDS.has(pv)) {
    const eq = nx === '=' ? i + 1 : nx === ':' ? typedDeclEquals(tk, i) : -1;
    if (eq < 0) { st.forced.add(name); return; }
    st.decls.push({ name, s: eq + 1, e: exprEnd(tk, eq + 1) });
    st.declCount.set(name, (st.declCount.get(name) || 0) + 1);
    return;
  }
  if ((nx === ':' && (pv === '{' || pv === ',')) && tk.kind[i + 1] === T_OP) return;
  if ((nx === '+=' || nx === '-=') && tk.kind[i + 1] === T_OP) {
    const e = exprEnd(tk, i + 2);
    st.writes.push({ name, s: i + 2, e });
    st.compound.set(tk.ln[i], Math.max(st.compound.get(tk.ln[i]) || 0, e < 0 ? -1 : tk.ln[Math.max(i, e - 1)]));
    return;
  }
  if (!isReadContext(tk, i)) st.forced.add(name);
}
function scanWrites(tk, match) {
  const st = { forced: new Set(), decls: [], declCount: new Map(), writes: [], compound: new Map() };
  for (let i = 0; i < tk.n; i += 1) {
    const kd = tk.kind[i];
    if (kd === T_ID) {
      if (tk.text[i] === 'import') scanImport(tk, i, st.forced);
      else scanIdentifier(tk, i, st);
    } else if (kd === T_OP && (tk.text[i] === '(' || tk.text[i] === '[' || tk.text[i] === '{')) scanOpener(tk, i, match, st.forced);
  }
  return st;
}
// Names with exactly one declaration, read only, whose declaration and every `+=`/`-=`
// write are grammar expressions. A removal removes every name that read it (worklist).
function exemptNames(tk, st) {
  const cands = new Set();
  for (const [name, n] of st.declCount) if (n === 1 && !st.forced.has(name)) cands.add(name);
  const readers = new Map();
  const queue = [];
  const drop = (name) => { if (cands.delete(name)) queue.push(name); };
  for (const w of [...st.decls, ...st.writes]) {
    if (!cands.has(w.name)) continue;
    const ev = parseGrammar(tk, w.s, w.e, cands, isGenericMoneyName(w.name));
    if (!ev.ok) { drop(w.name); continue; }
    for (const r of ev.refs) {
      if (!readers.has(r)) readers.set(r, []);
      readers.get(r).push(w.name);
    }
  }
  while (queue.length) for (const dep of readers.get(queue.pop()) || []) drop(dep);
  return cands;
}
const UNIT_SCAN_MAX_CHARS = 16000000;
// { names, endLine, lines }: names = exempt time/count names; endLine maps a
// line holding a compound write to the last line its right side reaches (-1 =
// unknown); lines = the masked file, so a statement is judged to its true end.
function unitDerivedNames(maskedLines) {
  const empty = { names: new Set(), endLine: new Map(), lines: maskedLines };
  const joined = maskedLines.join('\n');
  if (joined.length > UNIT_SCAN_MAX_CHARS) return empty;
  const tk = tokenize(joined);
  const st = scanWrites(tk, matchBrackets(tk));
  return { names: exemptNames(tk, st), endLine: st.compound, lines: maskedLines };
}
// Every money-named identifier on the statement (the target and the right side,
// read to its true end) is a declared time/count quantity: nothing on it is a
// currency value. A property chain (`order.price`, `f().cost`) is never a name.
function statementIsUnitQuantities(code, line0, unit) {
  let text = String(code);
  if (unit.endLine.has(line0)) {
    const end = unit.endLine.get(line0);
    if (end < 0) return false;
    for (let l = line0 + 1; l <= end; l += 1) text += ' ' + (unit.lines[l] || '');
  }
  const ids = text.match(/(?:\.\s*)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g) || [];
  const money = ids.filter((id) => MONEY_NAME_RE.test(id.split('.').pop()));
  return money.length > 0 && money.every((id) => unit.names.has(id));
}
const INT_CONSTANT_RE = /^\s*(?:\d[\d_]*|[A-Z][A-Z0-9_]*)\b(?!\s*[.(\w])/;
function isIntegerTimesConstant(line, mArith, opIdx, intNames) {
  if (mArith[2] !== '*' || !intNames.has(mArith[1])) return false;
  return INT_CONSTANT_RE.test(line.slice(opIdx + 1));
}

// Arithmetic formatted only into a log line. The line is info only when EVERY
// `*` or `/` on it sits inside a `${...}` hole of a template literal that is the
// direct first argument of a `console.*` / `logger.*` / `log.*` sink, and the hole
// holds no call, await, assignment, `++`/`--` or nested template. Any other
// occurrence (a later `return a*b`, an object argument, a second call) keeps the
// error. Bare `log(...)` / `debug(...)` are NOT sinks: a local one can send anywhere.
const LOG_SINK_OPEN_RE = /(?:\bconsole|\blogger|\blog)\s*\.\s*\w+\s*\(\s*`/g;
const IMPURE_HOLE_RE = /[\w$\])]\s*\(|\bawait\b|\+\+|--|`|(?<![=!<>])=(?![=>])/;
function logTemplateHoles(line, from) {
  const holes = [];
  let i = from;
  while (i < line.length && line[i] !== '`') {
    if (line[i] === '$' && line[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < line.length && depth > 0) {
        if (line[j] === '{') depth += 1;
        else if (line[j] === '}') depth -= 1;
        j += 1;
      }
      holes.push([i + 2, depth === 0 ? j - 1 : line.length]);
      i = j;
    } else i += 1;
  }
  return holes;
}
function isLoggedInTemplate(line) {
  const pure = [];
  const re = new RegExp(LOG_SINK_OPEN_RE.source, 'g');
  let m;
  while ((m = re.exec(line)) !== null) {
    for (const [s, e] of logTemplateHoles(line, m.index + m[0].length)) {
      if (!IMPURE_HOLE_RE.test(line.slice(s, e))) pure.push([s, e]);
    }
  }
  let seen = false;
  for (let k = 0; k < line.length; k += 1) {
    if (line[k] !== '*' && line[k] !== '/') continue;
    if (!pure.some(([s, e]) => k >= s && k < e)) return false;
    seen = true;
  }
  return seen;
}

function isMinorUnitsDisplay(line, mArith, opIdx) {
  if (mArith[2] !== '/') return false;
  const rhs0 = line.slice(opIdx + 1).trimStart();
  // The division by 100 is closed and handed to a string formatter in the same
  // expression, `(price.unitAmount / 100).toFixed(2)`: the only thing that
  // survives is text, so no float is stored or summed, whatever the operand is
  // called (leerob/next-saas-starter pricing page, medusa line-item price).
  // The divisor must be exactly 100 and the formatter must follow: `price / 2`
  // and an unformatted `price / 100` assignment still fire.
  if (/^100\s*\)+\s*\.(?:toFixed\s*\(\s*2\s*\)|toLocaleString\s*\()/.test(rhs0)) return true;
  if (!MINOR_UNITS_NAME_RE.test(mArith[1])) return false;
  const rhs = rhs0;
  if (!/^(?:100|1000|10000|1e2|1e3|1e4)\b/.test(rhs)) return false;
  // `(cents / 100).toFixed(2)` — the formatter FOLLOWS the division.
  if (/^(?:100|1000|10000|1e2|1e3|1e4)\s*\)+\s*\.(?:toFixed|toLocaleString)\s*\(/.test(rhs)) return true;
  const before = line.slice(0, mArith.index);
  const inTemplate = /\$\{[^}]*$/.test(before);
  if (DISPLAY_FORMATTER_RE.test(before) || inTemplate) return true;
  const target = assignTarget(before);
  return !!(target && isDisplayTargetName(target[1]));
}

// A division whose result is only SHOWN: it sits in a JSX `${…}` text hole, or inside the argument list of a locale / currency
// formatter call (`convertToLocale({ amount: total / item.quantity })`,
// `formatPrice(price / 100)`, `new Intl.NumberFormat().format(x / 100)`).
// Nothing is stored or summed, so there is no float to lose. The enclosing
// `${` or `(` must still be open at the division — a divide that merely
// follows a formatter on the line does not count, and an assignment, a
// return or a call to any other function still fires.
const FORMATTER_CALL_RE = /(?:\bformat[A-Za-z]*|\b[A-Za-z]*Formatter|\bconvert[A-Za-z]*Locale|\.toLocaleString|\bIntl\.NumberFormat)\s*\(\s*$/;
function isDisplayDivision(line, mArith) {
  if (mArith[2] !== '/') return false;
  const before = line.slice(0, mArith.index);
  // JSX text `<span>${price / 100}</span>`: a literal `$` then a `{…}` hole.
  // A real template literal (an odd number of backticks before) is NOT this:
  // an assigned or sent template string stores the value (log-sink tests).
  if (/>[^<`]*\$\{[^}]*$/.test(before) && (before.match(/`/g) || []).length % 2 === 0) return true;
  const stack = [];
  for (let k = 0; k < before.length; k += 1) {
    const c = before[k];
    if (c === '(' || c === '{' || c === '[') stack.push(k);
    else if (c === ')' || c === '}' || c === ']') stack.pop();
  }
  for (const open of stack) {
    if (before[open] !== '(' && before[open] !== '{') continue;
    if (FORMATTER_CALL_RE.test(before.slice(Math.max(0, open - 80), open + 1))) return true;
    // `fmt({ amount: x / y })`: the brace is the call's single object argument.
    if (before[open] === '{' && /\(\s*$/.test(before.slice(0, open))
      && FORMATTER_CALL_RE.test(before.slice(Math.max(0, before.lastIndexOf('(', open) - 80), before.lastIndexOf('(', open) + 1))) return true;
  }
  return false;
}

// issue #771 (GT-06): JSX prose such as `<p>$19.99/month</p>` or
// `<span>tax/fee included</span>` was read as arithmetic — a money-named
// word ("tax") immediately followed by "/" and a non-space character is
// exactly the shape matchMulDiv looks for, and BaseModule's shared
// masker (_maskedLines) only blanks JS strings/templates/comments, not JSX
// text nodes (which carry no quotes at all). Text nodes and string literals
// are never arithmetic, so a text run of the form `>...<` with no `{`/`}`
// in it — a hole would be a `{expression}`, the only way real code can
// appear between JSX tags — is always literal prose and gets blanked the
// same way a string does, offsets preserved.
const JSX_TEXT_NODE_RE = />([^<>{}]+)</g;
function maskJsxTextNodes(line) {
  return line.replace(JSX_TEXT_NODE_RE, (m, text) => `>${' '.repeat(text.length)}<`);
}

// issue #771 (GT-06): the micros/cents conversion helper itself — the code
// whose entire job is `price * 100` (dollars to cents) or `micros /
// 1_000_000` (micros to a float for display) — was flagged as the float-
// unsafe arithmetic it exists to guard against. A function whose name says
// what it converts (toCents/fromCents/toMicros/fromMicros/toMinorUnits/
// fromMinorUnits) is the fix, not the bug; every rule in this module is
// exempt for the lines inside its body.
const CONVERSION_FN_NAME_RE = /toCents|fromCents|toMicros|fromMicros|toMinorUnits|fromMinorUnits/i;
const CONVERSION_FN_OPEN_RE =
  /\bfunction\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]{0,400}\)\s*=>|[A-Za-z_$][\w$]*\s*=>)|(?<![\w$])\$*([A-Za-z_][\w$]*)\s*\([^()]{0,400}\)\s*\{/;
// ^ the parameter lists are bounded ({0,400}): an unbounded `[^)]*` scanned to
// the end of the line from every `(` (quadratic on a long line).

// Walks the masked lines once and returns a boolean per line: true when that
// line sits inside a conversion helper's body (brace-depth tracked from the
// line that opens it), or IS a single-line arrow conversion with no braces
// at all (`const toCents = (p) => p * 100;`).
function computeConversionExemptLines(maskedLines) {
  const flags = new Array(maskedLines.length).fill(false);
  let depth = 0;
  let activeDepth = null;
  for (let i = 0; i < maskedLines.length; i += 1) {
    const line = maskedLines[i];
    let opensConversion = false;
    if (activeDepth === null) {
      const m = CONVERSION_FN_OPEN_RE.exec(line);
      const name = m && (m[1] || m[2] || m[3]);
      opensConversion = !!(name && CONVERSION_FN_NAME_RE.test(name));
      if (opensConversion) flags[i] = true;
    }
    for (const ch of line) {
      if (ch === '{') {
        depth += 1;
        if (opensConversion && activeDepth === null) activeDepth = depth;
      } else if (ch === '}') {
        if (activeDepth !== null && depth === activeDepth) activeDepth = null;
        depth = Math.max(0, depth - 1);
      }
    }
    if (activeDepth !== null) flags[i] = true;
  }
  return flags;
}

// Library-detection patterns. If any of these appear anywhere in
// the file, we treat the file as safe-harbour for the float-cast
// rules (but .toFixed is still checked, since devs sometimes use
// both incorrectly).
const LIBRARY_PATTERNS = [
  /\brequire\s*\(\s*['"](decimal\.js|big\.js|bignumber\.js|dinero\.js|currency\.js|@decimal|money-math|cashify)['"]/,
  /\bfrom\s+['"](decimal\.js|big\.js|bignumber\.js|dinero\.js|currency\.js|@decimal|money-math|cashify)['"]/,
  /\bimport\s+[\s\S]{0,100}\bfrom\s+['"](decimal\.js|big\.js|bignumber\.js|dinero\.js|currency\.js|@decimal|money-math|cashify)['"]/,
  /\bfrom\s+decimal\s+import\s+Decimal\b/,           // Python stdlib
  /\bimport\s+decimal\b/,                             // Python stdlib
  /\bDinero\s*\(/,                                    // dinero.js constructor
  /\bnew\s+Decimal\s*\(/,                             // decimal.js constructor
  /\bnew\s+BigNumber\s*\(/,                           // bignumber.js constructor
  /\bnew\s+Big\s*\(/,                                 // big.js constructor
];

class MoneyFloatModule extends BaseModule {
  constructor() {
    super('moneyFloat', 'Money / currency float-safety detector — catches IEEE-754 precision loss on currency-named variables');
  }

  async run(result, config) {
    const projectRoot = (config && config.projectRoot) || process.cwd();
    const files = this._collect(projectRoot);

    if (files.length === 0) {
      result.addCheck('money-float:no-files', true, {
        severity: 'info',
        message: 'No source files to scan',
      });
      return;
    }

    result.addCheck('money-float:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} file(s)`,
      fileCount: files.length,
    });

    let issues = 0;
    let filesWithLibrary = 0;

    for (const abs of files) {
      const rel = repoRelative(projectRoot, abs);
      let text;
      try {
        text = fs.readFileSync(abs, 'utf-8');
      } catch {
        continue;
      }
      if (text.length > 5 * 1024 * 1024) continue;

      const hasLibrary = LIBRARY_PATTERNS.some((re) => re.test(text));
      if (hasLibrary) filesWithLibrary += 1;

      const ext = path.extname(abs).toLowerCase();
      if (JS_EXTS.has(ext)) {
        issues += this._scanJs(rel, text, result, hasLibrary);
      } else if (PY_EXTS.has(ext)) {
        issues += this._scanPy(rel, text, result, hasLibrary);
      }
    }

    if (filesWithLibrary > 0) {
      result.addCheck('money-float:decimal-library-ok', true, {
        severity: 'info',
        message: `${filesWithLibrary} file(s) import a decimal-safe library — safe-harbour applied`,
        fileCount: filesWithLibrary,
      });
    }

    result.addCheck('money-float:summary', true, {
      severity: 'info',
      message: `${files.length} file(s) scanned, ${issues} issue(s)`,
      fileCount: files.length,
      issueCount: issues,
    });
  }

  // KI #104: the shared walk replaces a private readdir copy so `--diff` /
  // `--pr` scans only touch changed files. The old walk also skipped every
  // dot-name (`.storybook/`, `.eslintrc.js`) — kept as a filter so the file
  // set is unchanged; `.terraform` is the one exclude not in the defaults.
  _collect(root) {
    return this._collectFiles(root, [...JS_EXTS, ...PY_EXTS], ['.terraform'])
      .filter((abs) => !repoRelative(root, abs).split('/').some((s) => s.startsWith('.')));
  }

  _scanJs(rel, text, result, hasLibrary) {
    const isTest = this._isTestPath(rel);
    const sev = { err: isTest ? 'warning' : 'error', warn: isTest ? 'info' : 'warning' };
    const lines = text.split(/\r?\n/);
    // Every rule matches on the MASKED line (BaseModule._maskedLines): string,
    // template, regex and comment bodies are blanked, offsets preserved. A
    // line of documentation like
    //   moneyFloat: "const total = parseFloat(priceString)",
    // was once reported at ERROR severity — blocking a build over a code
    // sample that never executes (Bible Forbidden #25; caught by
    // tests/heavy/inert-fixture-sweep.test.js). The per-line quote counter
    // that replaced it could not see a template literal or a block comment
    // that started on an earlier line; the whole-file mask can (2026-09-05).
    const masked = this._maskedLines(text).map(maskJsxTextNodes);
    // #666: computed once per file — see `hasMoneyContext` above for the
    // strong/weak signal tiers this corroborates the bare mul/div
    // arithmetic rule below with.
    const fileHasMoneyContext = hasMoneyContext(text);
    const layout = LAYOUT_CONTEXT_RE.test(text);
    const countKeys = sqlCountKeys(text);
    const intNames = integerNames(text);
    const unitNames = unitDerivedNames(masked);
    // issue #771 (GT-06): lines inside a toCents/fromMicros-shaped
    // conversion helper are the fix, not the bug — see computeConversionExemptLines.
    const conversionExempt = computeConversionExemptLines(masked);
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const code = masked[i] || '';
      if (!code.trim() || this._suppressed(lines, i) || conversionExempt[i]) continue;
      const at = { rel, line: i + 1, sev, fileHasMoneyContext, countKeys, intNames, unitNames, layout };
      if (!hasLibrary) {
        issues += this._castRule(code, at, result);
        issues += this._arithmeticRule(code, at, result);
      }
      issues += this._toFixedRule(code, at, result);
    }
    return issues;
  }

  // Rule 1: money-named var assigned from parseFloat / Number
  _castRule(code, at, result) {
    let issues = 0;
    const m1 = matchAssignFloat(code);
    if (m1 && MONEY_NAME_RE.test(m1[1])
      && !(m1[2] === 'Number' && isMinorUnitsIdentifier(m1[1]))
      && !isCountCast(m1[1], code.slice(m1.index + m1[0].length), at.countKeys)) {
      result.addCheck(`money-float:js-parse-float:${at.rel}:${at.line}`, false, {
        severity: at.sev.err,
        message: `Money-named variable "${m1[1]}" assigned from ${m1[2]}(...) — IEEE-754 precision loss. Use Decimal.js / big.js / dinero.js.`,
        file: at.rel,
        line: at.line,
        variable: m1[1],
      });
      issues += 1;
    }
    const m2 = JS_PROP_FLOAT_RE.exec(code);
    if (m2 && MONEY_NAME_RE.test(m2[1]) && !(m2[2] === 'Number' && isMinorUnitsIdentifier(m2[1]))) {
      result.addCheck(`money-float:js-parse-float-prop:${at.rel}:${at.line}`, false, {
        severity: at.sev.err,
        message: `Money-named property ".${m2[1]}" assigned from ${m2[2]}(...) — IEEE-754 precision loss.`,
        file: at.rel,
        line: at.line,
        property: m2[1],
      });
      issues += 1;
    }
    return issues;
  }

  // Rule 2: plain arithmetic directly on a money-named identifier —
  // no parseFloat/Number cast needed to trigger this bug class. JS has
  // one numeric type (float64), so `price * (1 + taxRate)` and
  // `total += item.price * item.qty` accumulate the exact same
  // rounding error as an explicit cast. Compound-assign checked first
  // so a line like `total += item.price * item.qty` reports once
  // (on the accumulator) instead of twice (accumulator + RHS product).
  //
  // Generic accumulator names (total/balance/credit/margin) double as
  // plain counters in real repos (`all.total += 1`, `total += items.length`)
  // — those four names only fire when the SAME statement carries a second,
  // distinct money-named identifier (`total += item.price * item.qty`
  // fires via `price`) and never on a bare integer increment or a
  // `.length` read. Specific names (price, cost, fee, salary, ...) keep
  // firing alone, unchanged.
  _arithmeticRule(code, at, result) {
    const mCompound = JS_COMPOUND_ASSIGN_RE.exec(code);
    if (mCompound && MONEY_NAME_RE.test(mCompound[1])) {
      const rhs = code.slice(mCompound.index + mCompound[0].length);
      const generic = isGenericMoneyName(mCompound[1]);
      // Integer minor units added or subtracted are exact.
      const additive = mCompound[2] === '+=' || mCompound[2] === '-=';
      if (additive && (isMinorUnitsIdentifier(mCompound[1]) || rhsIsAllMinorUnits(rhs))) return 0;
      if (statementIsUnitQuantities(code, at.line - 1, at.unitNames)) return 0;
      const fires = generic
        ? hasCorroboratingMoneyIdentifier(code, mCompound[1]) && !isTrivialIncrementRhs(rhs)
        : true;
      if (!fires) return 0;
      result.addCheck(`money-float:arithmetic:${at.rel}:${at.line}`, false, {
        severity: at.sev.err,
        message: `Money-named variable "${mCompound[1]}" accumulated via \`${mCompound[2]}\` — plain float arithmetic on a JS number, the same precision-loss risk as parseFloat/Number. Use Decimal.js / big.js / dinero.js.`,
        file: at.rel,
        line: at.line,
        variable: mCompound[1],
      });
      return 1;
    }
    const mArith = matchMulDiv(code);
    if (!mArith || !MONEY_NAME_RE.test(mArith[1])) return 0;
    if (isCountLeafOnMoneyParent(mArith[1]) && !hasMoneyShapedOperand(code, mArith)) return 0;
    // #666: bare mul/div (no cast, no compound accumulator) is the shape a
    // unit-conversion helper uses too (`seconds * 60`, `ms / 1000`) — unlike
    // the compound-assign accumulator above, a single arithmetic expression
    // is not on its own strong enough evidence of money without some other
    // money-named identifier, import or type in the file.
    if (!at.fileHasMoneyContext) return 0;
    const opIdx = code.indexOf(mArith[2], mArith.index + mArith[1].length);
    const isRegexLiteralTail = mArith[2] === '/' && REGEX_LITERAL_TAIL_RE.test(code.slice(opIdx + 1));
    const generic = isGenericMoneyName(mArith[1]);
    // Integer minor units rendered for display — `cents / 100` fed
    // straight into Math.round / toFixed / Intl.NumberFormat or a
    // template literal — is the correct way to SHOW money stored as
    // cents; nothing is computed with the float and nothing stores
    // it. Surfaced by the in-string guard learning that `${…}` is
    // code (website/app/checkout/page.tsx:17, 2026-09-05). A value
    // that is assigned, returned bare, or passed to anything else
    // still fires.
    if (isGeometryUse(code, mArith, opIdx, at.layout)) return 0;
    const isDisplayOfMinorUnits = isMinorUnitsDisplay(code, mArith, opIdx);
    const isExactIntegerScale = isIntegerTimesConstant(code, mArith, opIdx, at.intNames);
    const fires = !isRegexLiteralTail && !isDisplayOfMinorUnits && !isDisplayDivision(code, mArith) && !isExactIntegerScale && (generic ? hasCorroboratingMoneyIdentifier(code, mArith[1]) : true);
    if (!fires) return 0;
    result.addCheck(`money-float:arithmetic:${at.rel}:${at.line}`, false, {
      severity: isLoggedInTemplate(code) ? 'info' : at.sev.err,
      message: `Money-named value "${mArith[1]}" used directly in \`${mArith[2]}\` arithmetic — plain float math on a JS number, the same precision-loss risk as parseFloat/Number. Use Decimal.js / big.js / dinero.js.`,
      file: at.rel,
      line: at.line,
      variable: mArith[1],
    });
    return 1;
  }

  // Rule 3: .toFixed(N) with N < 2 on a money-named receiver
  // Skip display-only contexts: inside template literals, JSX, or string concat.
  _toFixedRule(code, at, result) {
    const m3 = matchToFixed(code);
    if (!m3) return 0;
    const receiver = m3[1];
    const precision = parseInt(m3[2], 10);
    if (precision >= 2 || !MONEY_NAME_RE.test(receiver)) return 0;
    // Skip when used inside a template literal (display formatting)
    const beforeMatch = code.slice(0, m3.index);
    const isDisplayContext = /`[^`]*$/.test(beforeMatch)   // inside template literal
      || /['"][^'"]*$/.test(beforeMatch)                   // inside string concat
      || />\s*\{[^}]*$/.test(beforeMatch)                  // inside JSX children
      || /return\s+$/.test(beforeMatch.trim());            // bare return (display fn)
    if (isDisplayContext) return 0;
    result.addCheck(`money-float:insufficient-precision:${at.rel}:${at.line}`, false, {
      severity: at.sev.warn,
      message: `${receiver}.toFixed(${precision}) — sub-cent precision on money variable. Use .toFixed(2) or a decimal library.`,
      file: at.rel,
      line: at.line,
      variable: receiver,
      precision,
    });
    return 1;
  }

  _scanPy(rel, text, result, hasLibrary) {
    if (hasLibrary) return 0;  // file uses `decimal` module — safe
    const isTest = this._isTestPath(rel);
    const errSev = isTest ? 'warning' : 'error';
    const lines = text.split(/\r?\n/);
    let issues = 0;
    let inDocstring = false;
    let docQuote = null;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];

      // Docstring tracking
      if (inDocstring) {
        if (line.includes(docQuote)) {
          inDocstring = false;
          docQuote = null;
        }
        continue;
      }
      const m3 = line.match(/^\s*(["']{3})/);
      if (m3) {
        const rest = line.slice(line.indexOf(m3[1]) + 3);
        if (!rest.includes(m3[1])) {
          inDocstring = true;
          docQuote = m3[1];
          continue;
        }
      }

      // Line comments
      let codeLine = line;
      const hashIdx = this._findUnquotedHash(codeLine);
      if (hashIdx !== -1) codeLine = codeLine.slice(0, hashIdx);

      if (this._suppressed(lines, i)) continue;

      const m = PY_ASSIGN_FLOAT_RE.exec(codeLine);
      if (m && MONEY_NAME_RE.test(m[1])) {
        result.addCheck(`money-float:py-float-cast:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: `Money-named variable "${m[1]}" assigned from float(...) — IEEE-754 precision loss. Use decimal.Decimal.`,
          file: rel,
          line: i + 1,
          variable: m[1],
        });
        issues += 1;
      }
    }
    return issues;
  }

  _suppressed(lines, i) {
    return (lines[i] && SUPPRESS_RE.test(lines[i])) ||
      (i > 0 && lines[i - 1] && SUPPRESS_RE.test(lines[i - 1]));
  }

  _findUnquotedHash(line) {
    let inStr = null;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (inStr) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }
      if (ch === '#') return j;
    }
    return -1;
  }
}

module.exports = MoneyFloatModule;
