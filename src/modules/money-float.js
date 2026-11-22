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
  /\b(?:this|[A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*=\s*(parseFloat|Number)\s*\(/;

// Python: `price = float(x)` / `self.total = float(x)`.
const PY_ASSIGN_FLOAT_RE =
  /\b(?:self\.)?([A-Za-z_][\w]*)\s*(?::\s*[\w[\]., ]+)?\s*=\s*float\s*\(/;

// `.toFixed(N)`. We capture N so we can check precision.
const TOFIXED_RE = /([A-Za-z_$][\w$]*)\.toFixed\s*\(\s*(\d+)\s*\)/;

// Compound assignment directly on a money-named identifier — e.g.
// `total += item.price * item.qty`. The accumulator itself never goes
// through parseFloat/Number, but every `+=` on a JS number IS float
// arithmetic, so this is the same bug class as the explicit-cast rule.
const JS_COMPOUND_ASSIGN_RE = /\b([A-Za-z_$][\w$]*)\s*(\+=|-=|\*=|\/=)/;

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
  /\b([A-Za-z_$][\w$]*)\s*:\s*(?:sql\s*(?:<[^>]*>)?\s*`[^`]*?(?:\bcount\s*\(|::\s*int\b)[^`]*`|count\s*\(\s*\))/g;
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
// evidence is the declaration itself: every `const|let|var NAME = <init>` in the
// file has an initializer that (a) carries a time/count unit word (`hours`,
// `HOUR_MS`, `durationMs`, `length`, `count`; a Math.ceil alone is not evidence),
// and (b) carries NO currency signal (a money word, `rate`, `fx`, `qty`, or a
// non-integer literal). A name with any declaration that fails
// either test is not exempt, so `const cost = Math.ceil(row.amount)` and
// `cost = hours * rate` keep firing. Names never declared in the file are unknown.
const UNIT_WORDS = new Set([
  'hour', 'hours', 'minute', 'minutes', 'min', 'mins', 'second', 'seconds', 'sec', 'secs',
  'ms', 'millis', 'milliseconds', 'duration', 'elapsed', 'uptime', 'timeout', 'ticks',
  'count', 'counts', 'length', 'size',
]);
const UNIT_DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]{1,80}?)?=(?![=>])\s*([^;]{0,200})/g;
// A non-integer literal (`9.99`, `1.15`, `.0725`) in an initializer is a rate or a
// price, never a count of hours: it disqualifies the declaration.
const FLOAT_LITERAL_RE = /(?<![\w.])\d+\.\d*[1-9]\d*|(?<![\w.])\.\d*[1-9]/;
function initializerIsUnitDerived(init) {
  if (FLOAT_LITERAL_RE.test(init)) return false;
  const ids = String(init).match(/[A-Za-z_$][\w$]*/g) || [];
  let unit = false;
  for (const id of ids) {
    for (const w of nameWords(id)) {
      if (MONEY_NAME_RE.test(w) || w === 'rate' || w === 'fx' || w === 'qty') return false;
      if (UNIT_WORDS.has(w)) unit = true;
    }
  }
  return unit;
}
// Every binding form other than a unit-initialised const/let/var makes the name
// unprovable (a parameter, catch binding, destructured or for-bound name, an
// import): its value comes from somewhere this scan cannot see.
const BINDING_GROUP_RES = [
  /\bfunction\b[^(){};]{0,80}\(([^()]{0,300})\)/g,
  /\(([^()]{0,300})\)\s*(?::[^={;()]{0,80})?=>/g,
  /\b(?!(?:if|for|while|switch|return|await|typeof|new|else|do)\b)[A-Za-z_$][\w$]*\s*\(([^()]{0,300})\)\s*(?::[^={;()]{0,80})?\{/g,
  /\bcatch\s*\(([^()]{0,100})\)/g,
  /\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+([^;()]{0,100}?)\s+(?:of|in)\b/g,
  /\b(?:const|let|var)\s*([{[][^=;]{0,300})=/g,
  /\bimport\b([^;]{0,300})/g,
  /\b([A-Za-z_$][\w$]*)\s*=>/g,
];
function otherBindingNames(joined) {
  const out = new Set();
  for (const src of BINDING_GROUP_RES) {
    const re = new RegExp(src.source, 'g');
    let m;
    while ((m = re.exec(joined)) !== null) {
      if (m[0].length === 0) re.lastIndex += 1;
      for (const id of (m[1] || '').match(/[A-Za-z_$][\w$]*/g) || []) out.add(id);
    }
  }
  return out;
}
// A name assigned after its declaration is only exempt while every assignment is
// itself unit-derived. Bare `name = x`, `name ||= x`, `name ??= x`, `name &&= x`
// and compound arithmetic `name -= x` with a right side that is not unit-derived
// disqualify the name, as does any destructuring assignment (`({ name } = x)`,
// `[name] = x`) or a bare `for (name of xs)` head. Scope is not tracked: the
// name is out for the whole file (a false alarm beats a false quiet). Tokens,
// not substrings: `==`, `===`, `=>`, `<=`, `>=`, `!=`, property writes
// (`a.cost = x`) and object keys (`{ cost: 1 }`) are not assignments to `cost`.
const BARE_ASSIGN_RE = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*(?:\*\*|&&|\|\||\?\?|<<|>>>?|[-+*/%&|^])?=(?![=>])([^;}]{0,200})/g;
const DESTRUCTURE_ASSIGN_RE = /[{[]([^{}[\]=;]{0,300})[}\]]\s*=(?![=>])/g;
const FOR_HEAD_ASSIGN_RE = /\bfor\s*(?:await\s*)?\(\s*([A-Za-z_$][\w$]*)\s+(?:of|in)\b/g;
function collectAssignments(maskedLines) {
  const forced = new Set();
  const writes = [];
  const bare = new RegExp(BARE_ASSIGN_RE.source, 'g');
  const destr = new RegExp(DESTRUCTURE_ASSIGN_RE.source, 'g');
  const forHead = new RegExp(FOR_HEAD_ASSIGN_RE.source, 'g');
  for (const line of maskedLines) {
    if (!line) continue;
    let m;
    while ((m = bare.exec(line)) !== null) writes.push([m[1], m[2]]);
    while ((m = destr.exec(line)) !== null) {
      for (const id of m[1].match(/[A-Za-z_$][\w$]*/g) || []) forced.add(id);
    }
    while ((m = forHead.exec(line)) !== null) forced.add(m[1]);
  }
  return { forced, writes };
}
// An assignment is unit-derived when its right side is, counting a still-exempt
// candidate name on it as a unit word (`margin -= cost` with `cost` exempt). A
// removal can un-prove another assignment, so repeat until nothing changes.
function dropAssignedNames(candidates, maskedLines) {
  const { forced, writes } = collectAssignments(maskedLines);
  for (const id of forced) candidates.delete(id);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, rhs] of writes) {
      if (!candidates.has(name)) continue;
      const seen = rhs.replace(/[A-Za-z_$][\w$]*/g, (id) => (candidates.has(id) ? 'hours' : id));
      if (!initializerIsUnitDerived(seen)) { candidates.delete(name); changed = true; }
    }
  }
}
const UNIT_SCAN_MAX_CHARS = 400000;
function unitDerivedNames(maskedLines) {
  const joined = maskedLines.join(' ');
  if (joined.length > UNIT_SCAN_MAX_CHARS) return new Set();
  const verdict = new Map();
  const decl = new RegExp(UNIT_DECL_RE.source, 'g');
  for (const line of maskedLines) {
    if (!line || line.length > 2000 || !/\b(?:const|let|var)\b/.test(line)) continue;
    decl.lastIndex = 0;
    let m;
    while ((m = decl.exec(line)) !== null) {
      const ok = initializerIsUnitDerived(m[2]);
      verdict.set(m[1], (verdict.has(m[1]) ? verdict.get(m[1]) : true) && ok);
    }
  }
  const other = otherBindingNames(joined);
  const names = new Set();
  for (const [name, ok] of verdict) if (ok && !other.has(name)) names.add(name);
  dropAssignedNames(names, maskedLines);
  return names;
}
// Every money-named identifier on the statement (the target and the right side)
// is a declared time/count quantity: nothing on the line is a currency value.
function statementIsUnitQuantities(code, unitNames) {
  const ids = String(code).match(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g) || [];
  const money = ids.filter((id) => MONEY_NAME_RE.test(id.split('.').pop()));
  return money.length > 0 && money.every((id) => unitNames.has(id));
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
  if (!MINOR_UNITS_NAME_RE.test(mArith[1])) return false;
  const rhs = line.slice(opIdx + 1).trimStart();
  if (!/^(?:100|1000|10000|1e2|1e3|1e4)\b/.test(rhs)) return false;
  // `(cents / 100).toFixed(2)` — the formatter FOLLOWS the division.
  if (/^(?:100|1000|10000|1e2|1e3|1e4)\s*\)+\s*\.(?:toFixed|toLocaleString)\s*\(/.test(rhs)) return true;
  const before = line.slice(0, mArith.index);
  const inTemplate = /\$\{[^}]*$/.test(before);
  if (DISPLAY_FORMATTER_RE.test(before) || inTemplate) return true;
  const target = assignTarget(before);
  return !!(target && isDisplayTargetName(target[1]));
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
  /\bfunction\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]{0,400}\)\s*=>|[A-Za-z_$][\w$]*\s*=>)|\b([A-Za-z_$][\w$]*)\s*\([^()]{0,400}\)\s*\{/;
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
      if (statementIsUnitQuantities(code, at.unitNames)) return 0;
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
    const fires = !isRegexLiteralTail && !isDisplayOfMinorUnits && !isExactIntegerScale && (generic ? hasCorroboratingMoneyIdentifier(code, mArith[1]) : true);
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
    const m3 = TOFIXED_RE.exec(code);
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
