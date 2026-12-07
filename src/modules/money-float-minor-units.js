'use strict';

const FORMATTED_HUNDREDTH_RE = /^100(?:\.0+)?\s*\)+\s*\.\s*(?:toFixed\s*\(\s*2\s*\)|toLocaleString\s*\(|format\s*\()/;
const JSX_CLOSE_HUNDREDTH_RE = /^(?:100(?:\.0+)?|1000|10000|1e2|1e3|1e4)\s*\)*\s*\}/;
const JSX_OPEN_TAG_RE = /^<[A-Za-z_][\w$.:-]*(?:[\s/>]|$)/;
const CHAIN_CHAR_RE = /[\w$.]/;
const COERCE_FN_TAIL_RE = /(?:^|[^\w$.])(?:(?:Number\s*\.\s*)?(?:parseFloat|parseInt)|Number)$/;
const UNARY_PLUS_CTX_RE = /(?:^|[=(,?:;[{>&|!~]|\breturn|=>)\s*$/;

function isUnaryPlusAt(before, plusIdx) {
  if (plusIdx < 0 || before[plusIdx] !== '+') return false;
  if (plusIdx > 0 && before[plusIdx - 1] === '+') return false;
  let q = plusIdx;
  while (q > 0 && (before[q - 1] === ' ' || before[q - 1] === '\t')) q -= 1;
  if (q === 0) return true;
  return UNARY_PLUS_CTX_RE.test(before.slice(Math.max(0, q - 12), q));
}

// Linear O(n) check: true when formatted output is immediately coerced back into a JS float
// (including outer coercion around formatter chains like `+new Intl.NumberFormat(...).format(...)`
// or `Number(numeral(cents / 100).format(...))`).
function isNumericCoercionWrap(before) {
  if (!before) return false;
  let end = before.length;
  while (end > 0 && (before[end - 1] === ' ' || before[end - 1] === '\t')) end -= 1;
  if (isUnaryPlusAt(before, end - 1)) return true;

  const stack = [];
  const pairOpen = new Map();
  for (let k = 0; k < before.length; k += 1) {
    const ch = before[k];
    if (ch === '(') stack.push(k);
    else if (ch === ')' && stack.length > 0) pairOpen.set(k, stack.pop());
  }

  for (const open of stack) {
    let p = open;
    while (p > 0 && (before[p - 1] === ' ' || before[p - 1] === '\t')) p -= 1;
    const openTrimmed = p;
    if (p > 0 && COERCE_FN_TAIL_RE.test(before.slice(Math.max(0, p - 32), p))) return true;

    let moved = true;
    while (moved && p > 0) {
      moved = false;
      while (p > 0 && (before[p - 1] === ' ' || before[p - 1] === '\t')) p -= 1;
      if (p > 0 && before[p - 1] === ')' && pairOpen.has(p - 1)) {
        p = pairOpen.get(p - 1);
        moved = true;
        continue;
      }
      const start = p;
      while (p > 0) {
        const c = before[p - 1];
        if (CHAIN_CHAR_RE.test(c) || (c === '?' && before[p] === '.')) { p -= 1; continue; }
        break;
      }
      if (p < start) {
        let q = p;
        while (q > 0 && (before[q - 1] === ' ' || before[q - 1] === '\t')) q -= 1;
        const startsWithDot = before[p] === '.' || (before[p] === '?' && before[p + 1] === '.');
        if (startsWithDot && q > 0 && ((before[q - 1] === ')' && pairOpen.has(q - 1)) || (q < p && CHAIN_CHAR_RE.test(before[q - 1])))) {
          p = q;
          moved = true;
        } else if (q > 0 && before[q - 1] === '.') {
          p = q;
          moved = true;
        }
      }
    }

    if (p < openTrimmed) {
      let q = p;
      while (q > 0 && (before[q - 1] === ' ' || before[q - 1] === '\t')) q -= 1;
      if ((q < p || before[p] === '(') && q >= 3 && before.slice(q - 3, q) === 'new' && (q === 3 || !CHAIN_CHAR_RE.test(before[q - 4]))) {
        p = q - 3;
      } else {
        p = q;
      }
    }
    while (p > 0 && (before[p - 1] === ' ' || before[p - 1] === '\t')) p -= 1;
    if (isUnaryPlusAt(before, p - 1)) return true;
  }
  return false;
}

function isFormattedHundredth(rhs, before = '') {
  return !(before && isNumericCoercionWrap(before)) && FORMATTED_HUNDREDTH_RE.test(rhs);
}

// KI 210 (GT-F.272): money-like words that are NOT in MONEY_NAME_RE but must
// never qualify as a "neutral" operand in a generic accumulator's unit-derived
// expression (`let margin = b.hours - payout` is currency, not machine-hours).
const NEUTRAL_MONEY_DENY = new Set([
  'payout', 'payouts', 'vat', 'earning', 'earnings', 'commission', 'commissions',
  'budget', 'budgets', 'spend', 'spends', 'spending', 'deposit', 'deposits',
  'due', 'dues', 'owed', 'gross', 'net', 'income', 'incomes', 'bonus', 'bonuses',
  'fine', 'fines', 'premium', 'premiums', 'royalty', 'royalties', 'allowance',
  'allowances', 'payroll', 'payrolls', 'stipend', 'stipends', 'settlement',
  'settlements', 'withdrawal', 'withdrawals', 'surcharge', 'surcharges',
]);

// Bounded, permutation-free factorization over time/size conversion constants.
// Non-decreasing index order removes k! backtracking; safe-integer guard bounds
// recursion depth (<= 19) and prevents IEEE-754 precision corruption on >15-digit literals.
const CONVERSION_CONSTANTS = [86400, 3600, 1024, 1000, 365, 60, 24, 7];
function isConversionConstant(n, start = 0) {
  if (n === 1) return true;
  if (!Number.isSafeInteger(n) || n < 1) return false;
  for (let i = start; i < CONVERSION_CONSTANTS.length; i += 1) {
    const c = CONVERSION_CONSTANTS[i];
    if (n % c === 0 && isConversionConstant(n / c, i)) return true;
  }
  return false;
}

// Linear O(n) Python float-cast assignment matcher replacing the cubic-backtracking
// regex `(?::\s*[\w[\]., ]+)?\s*=\s*float\s*\(` (where `[\w[\]., ]+` overlapped `\s*`).
const PY_TYPE_CH_RE = /[\w[\]., \t]/;
const PY_IDENT_TAIL_RE = /\b(?:self\.)?([A-Za-z_][\w]*)\s*$/;
const PY_BLOCK_HEAD_RE = /(?:^|;)\s*(?:if|elif|else|for|while|with|try|except|finally|def|class|lambda|case)\b/;
const PY_ANNOT_TARGET_RE = /^\s*(?:self\.)?[A-Za-z_][\w]*\s*$/;
function matchPyAssignFloat(line) {
  if (!line || !line.includes('float')) return null;
  let pos = 0;
  while ((pos = line.indexOf('=', pos)) !== -1) {
    const prev = pos > 0 ? line[pos - 1] : '';
    const next = line[pos + 1] || '';
    if (prev !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && next !== '=') {
      let r = pos + 1;
      while (r < line.length && (line[r] === ' ' || line[r] === '\t')) r += 1;
      if (line.startsWith('float', r)) {
        let p = r + 5;
        while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p += 1;
        if (line[p] === '(') {
          let k = pos;
          while (k > 0 && (line[k - 1] === ' ' || line[k - 1] === '\t')) k -= 1;
          let headEnd = k;
          let scan = k;
          while (scan > 0 && PY_TYPE_CH_RE.test(line[scan - 1])) scan -= 1;
          if (scan > 0 && line[scan - 1] === ':') {
            const beforeColon = line.slice(Math.max(0, scan - 128), scan - 1);
            const lastSep = Math.max(beforeColon.lastIndexOf(':'), beforeColon.lastIndexOf(';'));
            const stmtHead = lastSep >= 0 ? beforeColon.slice(lastSep + 1) : beforeColon;
            if (!PY_BLOCK_HEAD_RE.test(stmtHead) && PY_ANNOT_TARGET_RE.test(stmtHead)) headEnd = scan - 1;
          }
          const hit = PY_IDENT_TAIL_RE.exec(line.slice(Math.max(0, headEnd - 256), headEnd));
          if (hit) return hit;
        }
      }
    }
    pos += 1;
  }
  return null;
}

// Linear O(n) check for a division inside a JSX text hole or formatter call
// (including single-line and multiline `Intl.NumberFormat(...).format(\n cents / 100 \n)`).
const FORMATTER_CALL_RE = /(?:\bformat[A-Za-z]*|\b[A-Za-z]*Formatter|\bconvert[A-Za-z]*Locale|\.toLocaleString|\bIntl\.NumberFormat)\s*\(\s*$/;
function isDisplayDivision(line, mArith, prevLine = '') {
  if (mArith[2] !== '/') return false;
  const before = line.slice(0, mArith.index);
  if (isNumericCoercionWrap(before)) return false;
  const opIdx = line.indexOf('/', mArith.index + mArith[1].length);
  const rhs = opIdx >= 0 ? line.slice(opIdx + 1).trimStart() : '';
  const hole = before.lastIndexOf('${');
  if (hole >= 0 && before.indexOf('}', hole + 2) === -1) {
    const gt = before.lastIndexOf('>', hole);
    if (gt >= 0 && before.lastIndexOf('<', hole) < gt && before.lastIndexOf('`', hole) < gt
      && (before.match(/`/g) || []).length % 2 === 0) return true;
  }
  if (JSX_CLOSE_HUNDREDTH_RE.test(rhs)) {
    const brace = before.lastIndexOf('{');
    if (brace >= 0 && before.indexOf('}', brace + 1) === -1 && /^[(\s]*$/.test(before.slice(brace + 1))) {
      const gt = before.lastIndexOf('>', brace);
      const lt = gt >= 0 ? before.lastIndexOf('<', gt) : -1;
      if (gt >= 0 && before[gt - 1] !== '=' && lt >= 0 && before.lastIndexOf('<', brace) < gt
        && JSX_OPEN_TAG_RE.test(before.slice(lt, gt + 1)) && !/[;(){}=]/.test(before.slice(gt + 1, brace))
        && before.lastIndexOf('`', brace) < gt && (before.match(/`/g) || []).length % 2 === 0) return true;
    }
  }
  const stack = [];
  for (let k = 0; k < before.length; k += 1) {
    const c = before[k];
    if (c === '(' || c === '{' || c === '[') stack.push(k);
    else if (c === ')' || c === '}' || c === ']') stack.pop();
  }
  for (const open of stack) {
    if (before[open] !== '(' && before[open] !== '{') continue;
    if (FORMATTER_CALL_RE.test(before.slice(Math.max(0, open - 80), open + 1))) return true;
    if (before[open] === '{') {
      let p = open - 1;
      while (p >= 0 && /\s/.test(before[p])) p -= 1;
      if (p >= 0 && before[p] === '(' && FORMATTER_CALL_RE.test(before.slice(Math.max(0, p - 80), p + 1))) return true;
    }
  }
  if (prevLine && /^(?:\s|\()*$/.test(before)) {
    const pTrim = prevLine.trimEnd();
    if (pTrim.endsWith('(') && !isNumericCoercionWrap(pTrim) && FORMATTER_CALL_RE.test(pTrim.slice(Math.max(0, pTrim.length - 80)))) return true;
  }
  return false;
}

module.exports = {
  isFormattedHundredth,
  isNumericCoercionWrap,
  NEUTRAL_MONEY_DENY,
  isConversionConstant,
  matchPyAssignFloat,
  isDisplayDivision,
};
