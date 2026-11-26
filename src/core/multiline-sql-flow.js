'use strict';

/**
 * Structured multi-line variable-flow SQL injection analyzers for Python, Java,
 * and Go.
 *
 * Single-line regex rules miss the most common enterprise SQLi pattern:
 *   Python:
 *     q = f"SELECT * FROM users WHERE id = {user_id}"
 *     cursor.execute(q)
 *   Java:
 *     String sql = "SELECT * FROM users WHERE id = " + userId;
 *     stmt.executeQuery(sql);
 *   Go:
 *     q := "SELECT * FROM users WHERE id = " + userId
 *     db.Query(q)
 *
 * Each analyzer walks the enclosing function/method scope (bounded to 120 lines
 * above the sink line), tracks variables assigned dynamically-constructed SQL
 * (f-strings, `+`, `%`, `.format()`, `String.format`, `StringBuilder.append`),
 * respects rebinding to clean literals, parameterized queries, `quote_name(...)`
 * identifier quoters, and SCREAMING_CASE constants — then checks whether a
 * tracked unsafe SQL variable is passed as argument 0 to the SQL sink on `ctx.index`.
 */

const { SQL_SHAPE_RE } = require('./language-rules/shared');
const { pythonSqlIsBoundOrQuoted } = require('./python-sql-safety');

const PYTHON_SQL_SINK_RE = /(?<![.\w])(?:[\w.]+\.)?(?:execute|executemany|query)\s*\(\s*([A-Za-z_]\w*)\s*(?:,|\))/;
const PYTHON_ASSIGN_RE = /^(\s*)([A-Za-z_]\w*)\s*(\+?=)(?!=)\s*(.+)$/;
const PYTHON_FSTRING_SQL_RE = /^[fF][rR]?(?:"""|'''|["'])/;
const PYTHON_PERCENT_FMT_RE = /^(?:[rRbBuU]{0,2})(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"[^"\n]*"|'[^'\n]*')\s*%(?!=)\s*(.+)$/;
const PYTHON_DOT_FORMAT_RE = /^(?:[rRbBuU]{0,2})(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"[^"\n]*"|'[^'\n]*')\s*\.format\s*\(/;
const PYTHON_PLUS_CONCAT_RE = /^(?:[rRbBuU]{0,2})(?:"[^"\n]*"|'[^'\n]*')\s*\+\s*(.+)$/;
const PYTHON_QUOTER_ASSIGN_RE = /^\s*([A-Za-z_]\w*)\s*=\s*(?:[A-Za-z_]\w*\s*\.\s*)*(?:quote_name|quote_ident|quote_identifier)\s*\(/;

function indentOf(line) {
  const m = /^[\t ]*/.exec(line || '');
  return m ? m[0].length : 0;
}

function enclosingPythonScopeStart(maskedLines, index) {
  const curIndent = indentOf(maskedLines[index]);
  const floor = Math.max(0, index - 120);
  for (let i = index - 1; i >= floor; i -= 1) {
    const line = maskedLines[i] || '';
    const d = /^(\s*)(?:async\s+)?def\s+\w+/.exec(line);
    if (d && d[1].length < curIndent) return i + 1;
  }
  return floor;
}

function hasFStringHole(rawRhs) {
  const trimmed = rawRhs.trim();
  const m = /^[fF][rR]?("""|'''|["'])/.exec(trimmed);
  if (!m) return false;
  const q = m[1];
  const rest = trimmed.slice(m[0].length);
  const end = rest.indexOf(q);
  const body = end >= 0 ? rest.slice(0, end) : rest;
  return SQL_SHAPE_RE.test(body) && /\{[^{}]+\}/.test(body.replace(/\{\{|\}\}/g, ''));
}

function isPureQuotedPercentOperand(maskedRhs, rawRhs, quotedVars) {
  const pctIdx = maskedRhs.indexOf('%');
  if (pctIdx < 0) return false;
  let operand = rawRhs.slice(pctIdx + 1).trim();
  if (operand.startsWith('(') && operand.endsWith(')')) operand = operand.slice(1, -1);
  const parts = operand.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((p) => quotedVars.has(p) || /^(?:[A-Za-z_]\w*\s*\.\s*)*(?:quote_name|quote_ident|quote_identifier)\s*\(/.test(p) || /^\d+$/.test(p) || /^["'][^"']*["']$/.test(p));
}

function extractLeadingString(raw) {
  const m = /^\s*[rRbBuUfF]{0,2}(?:"""([\s\S]*?)"""|'''([\s\S]*?)'''|"([^"\n]*)"|'([^'\n]*)')/.exec(raw);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
}

/**
 * Multi-line Python SQL variable flow detector.
 * Returns true if `ctx.index` passes a local variable containing dynamically
 * formatted/concatenated SQL to `execute(q)` / `executemany(q)` / `query(q)`.
 */
function pythonMultilineSqlFlow(ctx) {
  const sinkMatch = PYTHON_SQL_SINK_RE.exec(ctx.masked);
  if (!sinkMatch) return false;
  const targetVar = sinkMatch[1];
  // If the line itself is already cleared by pythonSqlIsBoundOrQuoted (e.g. inline literal), skip
  if (pythonSqlIsBoundOrQuoted(ctx.rawLines, ctx.index)) return false;

  const start = enclosingPythonScopeStart(ctx.maskedLines, ctx.index);
  const unsafeSqlVars = new Set();
  const cleanSqlVars = new Set();
  const quotedVars = new Set();

  for (let i = start; i < ctx.index; i += 1) {
    const maskedLine = ctx.maskedLines[i] || '';
    const rawLine = (ctx.rawLines[i] || '').replace(/\r$/, '');

    // Track `table = connection.ops.quote_name(...)`
    const qm = PYTHON_QUOTER_ASSIGN_RE.exec(maskedLine);
    if (qm) {
      quotedVars.add(qm[1]);
      continue;
    }

    const am = PYTHON_ASSIGN_RE.exec(maskedLine);
    if (!am) continue;
    const varName = am[2];
    const op = am[3];
    const maskedRhs = am[4].trim();
    const rawEqIdx = rawLine.indexOf('=');
    const rawRhs = rawEqIdx >= 0 ? rawLine.slice(rawEqIdx + 1).trim() : '';

    if (op === '+=') {
      // Appending dynamic non-literal expression to an existing SQL string makes it unsafe
      if ((unsafeSqlVars.has(varName) || cleanSqlVars.has(varName)) && !/^["']\s*["']$/.test(maskedRhs)) {
        unsafeSqlVars.add(varName);
        cleanSqlVars.delete(varName);
      }
      continue;
    }

    // Plain reassignment clears previous quoted/unsafe state for this variable
    quotedVars.delete(varName);
    unsafeSqlVars.delete(varName);
    cleanSqlVars.delete(varName);

    const lead = extractLeadingString(rawRhs);
    const isSqlLiteral = lead !== null && SQL_SHAPE_RE.test(lead);

    if (PYTHON_FSTRING_SQL_RE.test(rawRhs) && hasFStringHole(rawRhs)) {
      unsafeSqlVars.add(varName);
    } else if (isSqlLiteral && PYTHON_PLUS_CONCAT_RE.test(maskedRhs)) {
      const rest = maskedRhs.replace(/^["']\s*["']\s*\+\s*/, '').trim();
      // Only constant string + constant string is safe; any identifier makes it unsafe
      const parts = rest.split('+').map((s) => s.trim());
      if (parts.some((p) => !/^["']\s*["']$/.test(p) && !/^[A-Z][A-Z0-9_]*$/.test(p))) {
        unsafeSqlVars.add(varName);
      } else {
        cleanSqlVars.add(varName);
      }
    } else if (isSqlLiteral && PYTHON_PERCENT_FMT_RE.test(maskedRhs)) {
      if (!isPureQuotedPercentOperand(maskedRhs, rawRhs, quotedVars)) {
        unsafeSqlVars.add(varName);
      }
    } else if (isSqlLiteral && PYTHON_DOT_FORMAT_RE.test(maskedRhs)) {
      unsafeSqlVars.add(varName);
    } else if (isSqlLiteral && /^["']\s*["']$/.test(maskedRhs)) {
      cleanSqlVars.add(varName);
    } else {
      // Propagation: `q2 = q1` or `q2 = q1 + " ORDER BY " + col`
      const tokens = maskedRhs.match(/[A-Za-z_]\w*/g) || [];
      if (tokens.some((t) => unsafeSqlVars.has(t))) {
        unsafeSqlVars.add(varName);
      }
    }
  }

  return unsafeSqlVars.has(targetVar);
}

// ---------------------------------------------------------------------------
// Java multi-line SQL flow analyzer
// ---------------------------------------------------------------------------

const JAVA_SQL_SINK_VAR_RE = /\.(?:executeQuery|executeUpdate|executeLargeUpdate|execute|prepareStatement|prepareCall|addBatch|createQuery|createNativeQuery)\s*\(\s*([A-Za-z_$][\w$]*)(?:\.toString\s*\(\s*\))?\s*(?:,|\))/;
const JAVA_METHOD_HEAD_RE = /^\s*(?:public|private|protected|static|final|synchronized|abstract|\s)*[\w<>[\],\s]+\s+\w+\s*\([^)]*\)\s*(?:throws\s+[\w,\s]+)?\{/;
const JAVA_DECL_OR_ASSIGN_RE = /^\s*(?:(?:final\s+)?(?:String|var|StringBuilder|StringBuffer)\s+)?([A-Za-z_$][\w$]*)\s*(\+?=)(?!=)\s*(.+?)\s*;?\s*$/;
const JAVA_SB_APPEND_RE = /^\s*([A-Za-z_$][\w$]*)\s*\.append\s*\((.+)\)\s*;?\s*$/;

function javaOperandsHaveDynamic(maskedExpr) {
  const parts = maskedExpr.split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  return parts.some((p) => !/^"\s*"$/.test(p) && !/^(?:[\w$]+\.)*[A-Z][A-Z0-9_]*$/.test(p) && !/^\d+$/.test(p));
}

function enclosingBraceScopeStart(maskedLines, index, headRe) {
  const floor = Math.max(0, index - 120);
  for (let i = index - 1; i >= floor; i -= 1) {
    if (headRe.test(maskedLines[i] || '')) return i + 1;
  }
  return floor;
}

/**
 * Multi-line Java SQL variable flow detector.
 * Catches:
 *   String sql = "SELECT * FROM users WHERE id = " + userId;
 *   stmt.executeQuery(sql);
 *   String sql = String.format("SELECT * FROM users WHERE name = '%s'", name);
 *   stmt.executeQuery(sql);
 *   StringBuilder sb = new StringBuilder("SELECT * FROM users WHERE id = ");
 *   sb.append(userId);
 *   stmt.executeQuery(sb.toString());
 */
function javaMultilineSqlFlow(ctx) {
  const sinkMatch = JAVA_SQL_SINK_VAR_RE.exec(ctx.masked);
  if (!sinkMatch) return false;
  const targetVar = sinkMatch[1];

  const start = enclosingBraceScopeStart(ctx.maskedLines, ctx.index, JAVA_METHOD_HEAD_RE);
  const unsafeSqlVars = new Set();
  const cleanSqlVars = new Set();

  for (let i = start; i < ctx.index; i += 1) {
    const maskedLine = ctx.maskedLines[i] || '';
    const rawLine = (ctx.rawLines[i] || '').replace(/\r$/, '');

    // StringBuilder.append(nonConst)
    const sb = JAVA_SB_APPEND_RE.exec(maskedLine);
    if (sb) {
      const sbName = sb[1];
      const arg = sb[2].trim();
      if ((cleanSqlVars.has(sbName) || unsafeSqlVars.has(sbName)) && !/^"\s*"$/.test(arg) && !/^(?:[\w$]+\.)*[A-Z][A-Z0-9_]*$/.test(arg)) {
        unsafeSqlVars.add(sbName);
        cleanSqlVars.delete(sbName);
      }
      continue;
    }

    const am = JAVA_DECL_OR_ASSIGN_RE.exec(maskedLine);
    if (!am) continue;
    const varName = am[1];
    const op = am[2];
    const maskedRhs = am[3].trim();
    const rawEqIdx = rawLine.indexOf('=');
    const rawRhs = rawEqIdx >= 0 ? rawLine.slice(rawEqIdx + 1).trim() : '';

    if (op === '+=') {
      if ((unsafeSqlVars.has(varName) || cleanSqlVars.has(varName)) && !/^"\s*"$/.test(maskedRhs) && !/^(?:[\w$]+\.)*[A-Z][A-Z0-9_]*$/.test(maskedRhs)) {
        unsafeSqlVars.add(varName);
        cleanSqlVars.delete(varName);
      }
      continue;
    }

    unsafeSqlVars.delete(varName);
    cleanSqlVars.delete(varName);

    // String.format("SELECT ... %s", userId)
    if (/\bString\.format\s*\(/.test(maskedRhs)) {
      const lit = /String\.format\s*\(\s*"([^"\n]*)"/.exec(rawRhs);
      if (lit && SQL_SHAPE_RE.test(lit[1]) && /%[-+# 0-9.]*[sqv]/.test(lit[1])) {
        unsafeSqlVars.add(varName);
        continue;
      }
    }

    // new StringBuilder("SELECT ...")
    const sbInit = /new\s+String(?:Builder|Buffer)\s*\(\s*"([^"\n]*)"/.exec(rawRhs);
    if (sbInit && SQL_SHAPE_RE.test(sbInit[1])) {
      if (javaOperandsHaveDynamic(maskedRhs.replace(/^new\s+String(?:Builder|Buffer)\s*\(/, '').replace(/\)$/, ''))) {
        unsafeSqlVars.add(varName);
      } else {
        cleanSqlVars.add(varName);
      }
      continue;
    }

    const lead = extractLeadingString(rawRhs);
    if (lead !== null && SQL_SHAPE_RE.test(lead)) {
      if (javaOperandsHaveDynamic(maskedRhs)) {
        unsafeSqlVars.add(varName);
      } else {
        cleanSqlVars.add(varName);
      }
      continue;
    }

    // Propagation: `String q2 = q1;`
    const tokens = maskedRhs.match(/[A-Za-z_$][\w$]*/g) || [];
    if (tokens.some((t) => unsafeSqlVars.has(t))) {
      unsafeSqlVars.add(varName);
    }
  }

  return unsafeSqlVars.has(targetVar);
}

// ---------------------------------------------------------------------------
// Go multi-line & inline SQL concatenation flow analyzer
// ---------------------------------------------------------------------------

const GO_SQL_SINK_RE = /\.(?:Query|QueryRow|QueryContext|QueryRowContext|Exec|ExecContext)\s*\(\s*(?:(?:ctx|context\.Background\(\)|context\.TODO\(\))\s*,\s*)?/;
const GO_ASSIGN_RE = /^\s*(?:var\s+)?([A-Za-z_]\w*)\s*(:?=|\+=)\s*(.+)$/;

function goConcatExprHasDynamic(maskedExpr) {
  const parts = maskedExpr.split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  return parts.some((p) => !/^["`]\s*["`]$/.test(p) && !/^(?:[\w]+\.)*[A-Z][A-Z0-9_]*$/.test(p));
}

function extractGoLeadingString(raw) {
  const m = /^\s*(?:"([^"\n]*)"|`([^`]*)`)/.exec(raw);
  if (!m) return null;
  return m[1] ?? m[2] ?? '';
}

/**
 * Go SQL string concatenation detector (both inline and multi-line variable flow).
 * Catches:
 *   db.Query("SELECT * FROM users WHERE id = " + userId)
 *   q := "SELECT * FROM users WHERE id = " + userId; db.Query(q)
 *   q := "SELECT * FROM users WHERE id = "; q += userId; db.Query(q)
 * Quiet on parameterized `db.Query("SELECT * FROM users WHERE id = $1", userId)`
 * and constant-only `"SELECT * FROM " + "users"`.
 */
function goSqlConcatFlow(ctx) {
  const sinkMatch = GO_SQL_SINK_RE.exec(ctx.masked);
  if (!sinkMatch) return false;

  const afterOpen = sinkMatch.index + sinkMatch[0].length;
  const restMasked = ctx.masked.slice(afterOpen);
  const restRaw = ctx.raw.slice(afterOpen);

  // Case 1: Inline concatenation right inside db.Query("SELECT ..." + id)
  const leadInline = extractGoLeadingString(restRaw);
  if (leadInline !== null && SQL_SHAPE_RE.test(leadInline)) {
    // Take first argument (up to top-level `,` or `)`)
    let depth = 0;
    let end = restMasked.length;
    for (let k = 0; k < restMasked.length; k += 1) {
      const ch = restMasked[k];
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) { end = k; break; }
        depth -= 1;
      } else if (ch === ',' && depth === 0) {
        end = k;
        break;
      }
    }
    const arg0 = restMasked.slice(0, end).trim();
    if (arg0.includes('+') && goConcatExprHasDynamic(arg0)) return true;
    return false;
  }

  // Case 2: Multi-line variable passed as query arg: `db.Query(q)` or `db.QueryContext(ctx, q)`
  const varMatch = /^([A-Za-z_]\w*)\s*(?:,|\))/.exec(restMasked);
  if (!varMatch) return false;
  const targetVar = varMatch[1];

  let start = ctx.index;
  const floor = Math.max(0, ctx.index - 120);
  while (start > floor && !/^func\b/.test(ctx.maskedLines[start] || '')) start -= 1;

  const unsafeSqlVars = new Set();
  const cleanSqlVars = new Set();

  for (let i = start; i < ctx.index; i += 1) {
    const maskedLine = ctx.maskedLines[i] || '';
    const rawLine = (ctx.rawLines[i] || '').replace(/\r$/, '');
    const am = GO_ASSIGN_RE.exec(maskedLine);
    if (!am) continue;
    const varName = am[1];
    const op = am[2];
    const maskedRhs = am[3].trim();
    const rawOpIdx = rawLine.indexOf(op);
    const rawRhs = rawOpIdx >= 0 ? rawLine.slice(rawOpIdx + op.length).trim() : '';

    if (op === '+=') {
      if ((unsafeSqlVars.has(varName) || cleanSqlVars.has(varName)) && !/^["`]\s*["`]$/.test(maskedRhs)) {
        unsafeSqlVars.add(varName);
        cleanSqlVars.delete(varName);
      }
      continue;
    }

    unsafeSqlVars.delete(varName);
    cleanSqlVars.delete(varName);

    const lead = extractGoLeadingString(rawRhs);
    if (lead !== null && SQL_SHAPE_RE.test(lead)) {
      if (maskedRhs.includes('+') && goConcatExprHasDynamic(maskedRhs)) {
        unsafeSqlVars.add(varName);
      } else {
        cleanSqlVars.add(varName);
      }
      continue;
    }

    const tokens = maskedRhs.match(/[A-Za-z_]\w*/g) || [];
    if (tokens.some((t) => unsafeSqlVars.has(t))) {
      unsafeSqlVars.add(varName);
    }
  }

  return unsafeSqlVars.has(targetVar);
}

module.exports = {
  pythonMultilineSqlFlow,
  javaMultilineSqlFlow,
  goSqlConcatFlow,
};
