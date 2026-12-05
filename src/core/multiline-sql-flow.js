'use strict';

/**
 * Structured multi-line variable-flow SQL injection analyzers for Python, Java,
 * and Go.
 *
 * Detects SQL queries constructed dynamically on one line (f-string, `+`, `%`,
 * `.format()`, `+=`, `String.format`, `StringBuilder.append`) and passed
 * through a local variable to a SQL sink on a later line within the same
 * enclosing function/method scope (bounded to 60 lines ahead), stopping if the
 * variable is cleanly rebound before the sink.
 *
 * Reports at the construction/append line (matching GateTest's `security.js`
 * and OWASP language-recall convention), while staying strictly quiet on:
 *   - parameterized queries (`%s` / `?` / `$1` with bound args)
 *   - backend identifier quoters (`quote_name`, `quote_ident`, `quote_identifier`)
 *   - compile-time constant / SCREAMING_CASE splices
 */

const { SQL_SHAPE_RE } = require('./language-rules/shared');
const F = require('./const-flow');
const javaFlow = require('./const-flow-java');

const PYTHON_ASSIGN_RE = /^(\s*)([A-Za-z_]\w*)\s*(\+?=)(?!=)\s*(.+)$/;
const PYTHON_FSTRING_SQL_RE = /^[fF][rR]?(?:"""|'''|["'])/;
const PYTHON_PERCENT_FMT_RE = /^(?:[rRbBuU]{0,2})(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"[^"\n]*"|'[^'\n]*')\s*%(?!=)\s*(.+)$/;
const PYTHON_DOT_FORMAT_RE = /^(?:[rRbBuU]{0,2})(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"[^"\n]*"|'[^'\n]*')\s*\.format\s*\(/;
const PYTHON_PLUS_CONCAT_RE = /^(?:[rRbBuU]{0,2})(?:"[^"\n]*"|'[^'\n]*')\s*\+\s*(.+)$/;
const PYTHON_QUOTER_ASSIGN_RE = /^\s*([A-Za-z_]\w*)\s*=\s*(?:[A-Za-z_]\w*\s*\.\s*)*(?:quote_name|quote_ident|quote_identifier)\s*\(/;
const PYTHON_SQL_SINK_CALL_RE = /(?<![.\w])(?:[\w.]+\.)?(?:execute|executemany|query)\s*\(\s*([A-Za-z_]\w*)\s*(?:,|\))/;

function indentOf(line) {
  const m = /^[\t ]*/.exec(line || '');
  return m ? m[0].length : 0;
}

function extractLeadingString(raw) {
  const m = /^\s*[rRbBuUfF]{0,2}(?:"""([\s\S]*?)"""|'''([\s\S]*?)'''|"([^"\n]*)"|'([^'\n]*)')/.exec(raw);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
}

function hasFStringSqlHole(rawRhs) {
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
  return parts.every((p) => quotedVars.has(p)
    || /^(?:[A-Za-z_]\w*\s*\.\s*)*(?:quote_name|quote_ident|quote_identifier)\s*\(/.test(p)
    || /^\d+$/.test(p)
    || /^["'][^"']*["']$/.test(p));
}

function collectPythonQuotedVarsAbove(maskedLines, index) {
  const curIndent = indentOf(maskedLines[index]);
  let start = Math.max(0, index - 80);
  for (let i = index - 1; i >= start; i -= 1) {
    const d = /^(\s*)(?:async\s+)?def\s+\w+/.exec(maskedLines[i] || '');
    if (d && d[1].length < curIndent) { start = i + 1; break; }
  }
  const quoted = new Set();
  for (let i = start; i < index; i += 1) {
    const line = maskedLines[i] || '';
    const qm = PYTHON_QUOTER_ASSIGN_RE.exec(line);
    if (qm) { quoted.add(qm[1]); continue; }
    const am = PYTHON_ASSIGN_RE.exec(line);
    if (am) quoted.delete(am[2]);
  }
  return { start, quoted };
}

function pythonVarIsCleanSqlAbove(maskedLines, rawLines, start, index, varName) {
  let clean = false;
  for (let i = start; i < index; i += 1) {
    const am = PYTHON_ASSIGN_RE.exec(maskedLines[i] || '');
    if (!am || am[2] !== varName) continue;
    if (am[3] === '=') {
      const raw = (rawLines[i] || '').replace(/\r$/, '');
      const eq = raw.indexOf('=');
      const lead = eq >= 0 ? extractLeadingString(raw.slice(eq + 1)) : null;
      clean = lead !== null && SQL_SHAPE_RE.test(lead);
    }
  }
  return clean;
}

function pythonVarFlowsToSink(maskedLines, fromIndex, varName) {
  const baseIndent = indentOf(maskedLines[fromIndex]);
  const tracked = new Set([varName]);
  const limit = Math.min(maskedLines.length, fromIndex + 60);
  for (let j = fromIndex + 1; j < limit; j += 1) {
    const line = maskedLines[j] || '';
    if (!line.trim()) continue;
    if (/^\s*(?:async\s+)?def\s+\w+/.test(line) && indentOf(line) <= baseIndent) break;
    const sm = PYTHON_SQL_SINK_CALL_RE.exec(line);
    if (sm && tracked.has(sm[1])) return true;
    const am = PYTHON_ASSIGN_RE.exec(line);
    if (am) {
      const lhs = am[2];
      const rhsTokens = am[4].match(/[A-Za-z_]\w*/g) || [];
      if (am[3] === '=') {
        if (rhsTokens.some((t) => tracked.has(t))) tracked.add(lhs);
        else tracked.delete(lhs);
      }
    }
  }
  return false;
}

/** Multi-line Python SQL variable flow detector (reports at construction/append line). */
function pythonMultilineSqlFlow(ctx) {
  const am = PYTHON_ASSIGN_RE.exec(ctx.masked);
  if (!am) return false;
  const varName = am[2];
  const op = am[3];
  const maskedRhs = am[4].trim();
  const rawLine = (ctx.raw || '').replace(/\r$/, '');
  const eqIdx = rawLine.indexOf('=');
  const rawRhs = eqIdx >= 0 ? rawLine.slice(eqIdx + 1).trim() : '';

  const { start, quoted } = collectPythonQuotedVarsAbove(ctx.maskedLines, ctx.index);

  if (op === '+=') {
    if (/^["']\s*["']$/.test(maskedRhs)) return false;
    if (!pythonVarIsCleanSqlAbove(ctx.maskedLines, ctx.rawLines, start, ctx.index, varName)) return false;
    return pythonVarFlowsToSink(ctx.maskedLines, ctx.index, varName);
  }

  const lead = extractLeadingString(rawRhs);
  const isSqlLiteral = lead !== null && SQL_SHAPE_RE.test(lead);
  let dynamicSql = false;

  if (PYTHON_FSTRING_SQL_RE.test(rawRhs) && hasFStringSqlHole(rawRhs)) {
    dynamicSql = true;
  } else if (isSqlLiteral && PYTHON_PLUS_CONCAT_RE.test(maskedRhs)) {
    const rest = maskedRhs.replace(/^["']\s*["']\s*\+\s*/, '').trim();
    const parts = rest.split('+').map((s) => s.trim());
    dynamicSql = parts.some((p) => !/^["']\s*["']$/.test(p) && !/^[A-Z][A-Z0-9_]*$/.test(p));
  } else if (isSqlLiteral && PYTHON_PERCENT_FMT_RE.test(maskedRhs)) {
    dynamicSql = !isPureQuotedPercentOperand(maskedRhs, rawRhs, quoted);
  } else if (isSqlLiteral && PYTHON_DOT_FORMAT_RE.test(maskedRhs)) {
    dynamicSql = true;
  }

  return dynamicSql && pythonVarFlowsToSink(ctx.maskedLines, ctx.index, varName);
}

// ---------------------------------------------------------------------------
// Java multi-line SQL flow analyzer (reports at construction/append line)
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

function javaVarFlowsToSink(maskedLines, fromIndex, varName) {
  const tracked = new Set([varName]);
  const limit = Math.min(maskedLines.length, fromIndex + 60);
  for (let j = fromIndex + 1; j < limit; j += 1) {
    const line = maskedLines[j] || '';
    if (JAVA_METHOD_HEAD_RE.test(line)) break;
    const sm = JAVA_SQL_SINK_VAR_RE.exec(line);
    if (sm && tracked.has(sm[1])) return true;
    const am = JAVA_DECL_OR_ASSIGN_RE.exec(line);
    if (am && am[2] === '=') {
      const rhsTokens = am[3].match(/[A-Za-z_$][\w$]*/g) || [];
      if (rhsTokens.some((t) => tracked.has(t))) tracked.add(am[1]);
      else tracked.delete(am[1]);
    }
  }
  return false;
}

function javaVarHoldsSqlAbove(maskedLines, rawLines, index, varName) {
  const floor = Math.max(0, index - 80);
  let holds = false;
  for (let i = index - 1; i >= floor; i -= 1) {
    if (JAVA_METHOD_HEAD_RE.test(maskedLines[i] || '')) break;
    const am = JAVA_DECL_OR_ASSIGN_RE.exec(maskedLines[i] || '');
    if (!am || am[1] !== varName || am[2] !== '=') continue;
    const raw = (rawLines[i] || '').replace(/\r$/, '');
    const eq = raw.indexOf('=');
    const rhs = eq >= 0 ? raw.slice(eq + 1).trim() : '';
    const sbInit = /new\s+String(?:Builder|Buffer)\s*\(\s*"([^"\n]*)"/.exec(rhs);
    const lead = sbInit ? sbInit[1] : extractLeadingString(rhs);
    holds = lead !== null && SQL_SHAPE_RE.test(lead);
    break;
  }
  return holds;
}

/**
 * The statement on this line builds its string from constants only: every
 * name in the concatenation is bound to a constant at that point (a map's
 * safe key, a decidable `if`, a `switch` on a constant, the safe element of a
 * list). Intra-procedural constant flow, src/core/const-flow-java.js; what it
 * cannot read is not proven, and the rule fires.
 */
function javaStatementIsConstant(ctx) {
  try {
    const rhs = javaFlow.statementRhs(ctx.rawLines, ctx.maskedLines, ctx.index);
    const state = rhs ? javaFlow.stateBefore(ctx.rawLines, ctx.maskedLines, ctx.index) : null;
    const v = state ? F.scalar(F.evalNode(rhs, state)) : null;
    return Boolean(v) && v.k === 'c';
  } catch { return false; } // error-ok: a proof that cannot run proves nothing, so the finding stays
}

function javaMultilineSqlFlow(ctx) {
  // Case 1: sb.append(dynamic)
  const sb = JAVA_SB_APPEND_RE.exec(ctx.masked);
  if (sb) {
    const sbName = sb[1];
    const arg = sb[2].trim();
    if (!/^"\s*"$/.test(arg) && !/^(?:[\w$]+\.)*[A-Z][A-Z0-9_]*$/.test(arg)
        && javaVarHoldsSqlAbove(ctx.maskedLines, ctx.rawLines, ctx.index, sbName)) {
      return javaVarFlowsToSink(ctx.maskedLines, ctx.index, sbName);
    }
    return false;
  }

  const am = JAVA_DECL_OR_ASSIGN_RE.exec(ctx.masked);
  if (!am) return false;
  const varName = am[1];
  const op = am[2];
  const maskedRhs = am[3].trim();
  const rawLine = (ctx.raw || '').replace(/\r$/, '');
  const eqIdx = rawLine.indexOf('=');
  const rawRhs = eqIdx >= 0 ? rawLine.slice(eqIdx + 1).trim() : '';

  if (op === '+=') {
    if (/^"\s*"$/.test(maskedRhs) || /^(?:[\w$]+\.)*[A-Z][A-Z0-9_]*$/.test(maskedRhs)) return false;
    return javaVarHoldsSqlAbove(ctx.maskedLines, ctx.rawLines, ctx.index, varName)
      && javaVarFlowsToSink(ctx.maskedLines, ctx.index, varName);
  }

  let dynamicSql = false;
  if (/\bString\.format\s*\(/.test(maskedRhs)) {
    const lit = /String\.format\s*\(\s*"([^"\n]*)"/.exec(rawRhs);
    dynamicSql = Boolean(lit && SQL_SHAPE_RE.test(lit[1]) && /%[-+# 0-9.]*[sqv]/.test(lit[1]));
  } else {
    const lead = extractLeadingString(rawRhs);
    dynamicSql = Boolean(lead !== null && SQL_SHAPE_RE.test(lead) && javaOperandsHaveDynamic(maskedRhs));
  }

  return dynamicSql && !javaStatementIsConstant(ctx) && javaVarFlowsToSink(ctx.maskedLines, ctx.index, varName);
}

// ---------------------------------------------------------------------------
// Go inline & multi-line SQL concatenation flow analyzer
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

function goVarFlowsToSink(maskedLines, fromIndex, varName) {
  const tracked = new Set([varName]);
  const limit = Math.min(maskedLines.length, fromIndex + 60);
  for (let j = fromIndex + 1; j < limit; j += 1) {
    const line = maskedLines[j] || '';
    if (/^func\b/.test(line)) break;
    const sm = GO_SQL_SINK_RE.exec(line);
    if (sm) {
      const vm = /^([A-Za-z_]\w*)\s*(?:,|\))/.exec(line.slice(sm.index + sm[0].length));
      if (vm && tracked.has(vm[1])) return true;
    }
    const am = GO_ASSIGN_RE.exec(line);
    if (am && am[2] !== '+=') {
      const rhsTokens = am[3].match(/[A-Za-z_]\w*/g) || [];
      if (rhsTokens.some((t) => tracked.has(t))) tracked.add(am[1]);
      else tracked.delete(am[1]);
    }
  }
  return false;
}

function goVarHoldsSqlAbove(maskedLines, rawLines, index, varName) {
  const floor = Math.max(0, index - 80);
  for (let i = index - 1; i >= floor; i -= 1) {
    if (/^func\b/.test(maskedLines[i] || '')) break;
    const am = GO_ASSIGN_RE.exec(maskedLines[i] || '');
    if (!am || am[1] !== varName || am[2] === '+=') continue;
    const raw = (rawLines[i] || '').replace(/\r$/, '');
    const opIdx = raw.indexOf(am[2]);
    const lead = opIdx >= 0 ? extractGoLeadingString(raw.slice(opIdx + am[2].length)) : null;
    return lead !== null && SQL_SHAPE_RE.test(lead);
  }
  return false;
}

function goSqlConcatFlow(ctx) {
  // Case 1: Inline concatenation right inside db.Query("SELECT ..." + id)
  const sinkMatch = GO_SQL_SINK_RE.exec(ctx.masked);
  if (sinkMatch) {
    const afterOpen = sinkMatch.index + sinkMatch[0].length;
    const restMasked = ctx.masked.slice(afterOpen);
    const restRaw = ctx.raw.slice(afterOpen);
    const leadInline = extractGoLeadingString(restRaw);
    if (leadInline !== null && SQL_SHAPE_RE.test(leadInline)) {
      let depth = 0;
      let end = restMasked.length;
      for (let k = 0; k < restMasked.length; k += 1) {
        const ch = restMasked[k];
        if (ch === '(' || ch === '[' || ch === '{') depth += 1;
        else if (ch === ')' || ch === ']' || ch === '}') {
          if (depth === 0) { end = k; break; }
          depth -= 1;
        } else if (ch === ',' && depth === 0) { end = k; break; }
      }
      const arg0 = restMasked.slice(0, end).trim();
      return arg0.includes('+') && goConcatExprHasDynamic(arg0);
    }
  }

  // Case 2: Multi-line construction or `+=` flowing to a Go SQL sink below
  const am = GO_ASSIGN_RE.exec(ctx.masked);
  if (!am) return false;
  const varName = am[1];
  const op = am[2];
  const maskedRhs = am[3].trim();
  const rawLine = (ctx.raw || '').replace(/\r$/, '');
  const opIdx = rawLine.indexOf(op);
  const rawRhs = opIdx >= 0 ? rawLine.slice(opIdx + op.length).trim() : '';

  if (op === '+=') {
    if (/^["`]\s*["`]$/.test(maskedRhs)) return false;
    return goVarHoldsSqlAbove(ctx.maskedLines, ctx.rawLines, ctx.index, varName)
      && goVarFlowsToSink(ctx.maskedLines, ctx.index, varName);
  }

  const lead = extractGoLeadingString(rawRhs);
  if (lead === null || !SQL_SHAPE_RE.test(lead)) return false;
  if (!maskedRhs.includes('+') || !goConcatExprHasDynamic(maskedRhs)) return false;
  return goVarFlowsToSink(ctx.maskedLines, ctx.index, varName);
}

module.exports = {
  pythonMultilineSqlFlow,
  javaMultilineSqlFlow,
  goSqlConcatFlow,
};
