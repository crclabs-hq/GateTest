'use strict';

/**
 * SQL reading, step one: comments and tokens (iterative and linear, with a step budget). The one tokenizer for
 * `sqlMigrations` and `dataIntegrity` (src/core/migration-analysis.js reads what it produces).
 *
 * Reading SQL by token (Doctrine 5): comments and string literals are never code, dollar-quoted bodies
 * (DO blocks, function bodies) ARE code, and what the tokenizer cannot place is re-read as code so it fires.
 */

// ---------------------------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------------------------

const MAX_STEPS_PER_CHAR = 40;

class BudgetExceeded extends Error {}

/** Comments blanked, newlines kept (line numbers hold), in one linear pass: the line-oriented rules read this. */
function blankComments(text) {
  const n = text.length;
  const lastClose = text.lastIndexOf('*/');
  let out = '';
  let i = 0;
  let from = 0;
  const blank = (a, b) => { out += text.slice(from, a) + text.slice(a, b).replace(/[^\n]/g, ' '); from = b; };
  while (i < n) {
    const c = text[i];
    if (c === '-' && text[i + 1] === '-') {
      let e = text.indexOf('\n', i);
      if (e === -1) e = n;
      blank(i, e);
      i = e;
    } else if (c === '/' && text[i + 1] === '*' && i + 2 <= lastClose) {
      const e = text.indexOf('*/', i + 2) + 2;
      blank(i, e);
      i = e;
    } else i += 1;
  }
  return out + text.slice(from);
}

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------

// A string literal or quoted "identifier" that BEGINS with a destructive statement is that statement
// (an `EXECUTE '...'` body, a migration language's `execute("...")` in a .sql file), not data or a name.
// A TRUNCATE statement names a table, so the bare word (`'TRUNCATE'`, `IF TG_OP = 'TRUNCATE'`) is a value, not a statement.
// A string that ends right after the keyword and a space (`'TRUNCATE ' || tbl`) is a concatenated prefix: a statement.
const EMBEDDED_STATEMENT_RE = /^(?:drop\s+table\b|truncate\s+(?:(?:table|only)\s+)*(?:[A-Za-z_"`[%]|$))/i; // anchored, whitespace runs of any length: no character cap

/** Is the string about to be read a message or a compared value (`RAISE ... '...'`, `x = '...'`, `USING MESSAGE = '...'`), never executed? */
function stringIsData(out) {
  const prev = out[out.length - 1];
  const before = out[out.length - 2];
  // `:=` assigns (the string is then run by EXECUTE) and `=>` names an argument; neither compares.
  const assigns = before && before.t === 'p' && ((prev.v === '=' && before.v === ':') || (prev.v === '>' && before.v === '='));
  if (prev && prev.t === 'p' && !assigns && (prev.v === '=' || prev.v === '<' || prev.v === '>' || prev.v === '!')) return true;
  for (let k = out.length - 1; k >= 0 && !(out[k].t === 'p' && out[k].v === ';'); k -= 1) {
    if (out[k].t === 'w' && out[k].u === 'RAISE') return true; // the format string of a RAISE is text for a person
  }
  return false;
}

// The dialect of a file is unknown, so it is read under every reading that matters and the destructive
// statements found are UNIONED: a false alarm is better than a false quiet.
//   standard  backslash is an ordinary character in a string; `--` always opens a comment.
//   mysql     backslash escapes the next character; `--` opens a comment only before whitespace / EOL.
const READINGS = [{ backslash: false, dashStrict: false }, { backslash: true, dashStrict: true }];

/**
 * SQL tokens (iterative, linear): { t: 'w' word | 'i' quoted identifier | 's' string | 'p' punctuation, v, u (upper), line, e }.
 * Comments are dropped and a string literal is one token, EXCEPT where the text would otherwise swallow code:
 * an unterminated quote, dollar quote or block comment is re-read from its opener as code, `/*! ... *\/` and
 * `/*M! ... *\/` (MySQL conditional comments) are code, and a string that begins with DROP TABLE / TRUNCATE
 * is a statement (`e: true`). Dollar-quoted bodies (DO blocks, function bodies) are code between `$$` marks.
 */
function tokenize(text, reading = READINGS[0]) {
  const out = [];
  const n = text.length;
  const lastClose = text.lastIndexOf('*/');
  const lastQuote = { "'": text.lastIndexOf("'"), '"': text.lastIndexOf('"'), '`': text.lastIndexOf('`') };
  const maxSteps = MAX_STEPS_PER_CHAR * n + 1000000;
  let steps = 0;
  let i = 0;
  let line = 1;
  let atLineStart = true;
  let inCond = false;
  let embedEnd = -1; // end of an embedded statement string being read as code
  const spend = (k) => { steps += k; if (steps > maxSteps) throw new BudgetExceeded('tokenizer budget exceeded'); };
  const nl = (a, b) => { for (let k = a; k < b; k += 1) if (text.charCodeAt(k) === 10) line += 1; spend(b - a); };
  const push = (t, v, extra) => { atLineStart = false; out.push({ t, v, line, ...(embedEnd >= 0 ? { e: true } : {}), ...extra }); };
  while (i < n) {
    if (embedEnd >= 0 && i >= embedEnd) { push('p', ';'); embedEnd = -1; }
    spend(1);
    const limit = embedEnd >= 0 ? embedEnd : n;
    const ch = text[i];
    if (ch === '\n') { line += 1; atLineStart = true; i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') { i += 1; continue; }
    if (ch === '-' && text[i + 1] === '-') {
      const c2 = i + 2 < n ? text.charCodeAt(i + 2) : 32;
      if (atLineStart && (c2 === 35 || c2 === 62 || c2 <= 32 || c2 === 43)) {
        let e = text.indexOf('\n', i);
        if (e === -1) e = n;
        if (e - i <= 200 && STATEMENT_BREAKPOINT_RE.test(text.slice(i, e))) {
          push('p', ';');
          spend(e - i);
          i = e;
          continue;
        }
        if (!reading.dashStrict || c2 <= 32) {
          spend(e - i);
          i = e;
          continue;
        }
      } else if (!reading.dashStrict || c2 <= 32) {
        let e = text.indexOf('\n', i);
        if (e === -1) e = n;
        spend(e - i);
        i = e;
        continue;
      }
    }
    if (ch === '/' && text[i + 1] === '*') {
      const cond = /^\/\*(?:M)?!\d*/i.exec(text.slice(i, i + 16));
      if (cond) { atLineStart = false; inCond = true; i += cond[0].length; continue; } // executable comment: its body is code
      if (i + 2 <= lastClose) {
        const e = text.indexOf('*/', i + 2) + 2;
        nl(i, e);
        atLineStart = false;
        i = e;
        continue;
      }
      push('p', '/'); // unterminated: read from the opener as code
      i += 1;
      continue;
    }
    if (inCond && ch === '*' && text[i + 1] === '/') { atLineStart = false; inCond = false; i += 2; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = closeQuote(text, i, ch, limit, reading.backslash, lastQuote[ch], spend);
      if (end === -1) { push('p', ch); i += 1; continue; } // unterminated: re-read as code
      const body = text.slice(i + 1, end);
      // A Python """...""" reads as doubled quotes: skip any run of leading quotes and spaces (no length cap: a statement
      // behind 100 spaces is still a statement, never data).
      const lead = /^[\s"'`]*/.exec(body)[0].length;
      if (ch !== '`' && EMBEDDED_STATEMENT_RE.test(body.slice(lead)) && (ch === "'" || /\s/.test(body))
          && !stringIsData(out)) {
        push('p', ';');
        embedEnd = end;
        i += 1;
        continue;
      }
      push(ch === "'" ? 's' : 'i', ch === "'" ? text.slice(i, end + 1) : body);
      nl(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '[') {
      const m = /^\[([A-Za-z_][\w ]*)\]/.exec(text.slice(i, i + 130));
      if (m) { push('i', m[1]); i += m[0].length; continue; }
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 80));
      if (m) { push('p', '$$', { tag: m[1] || '' }); i += m[0].length; continue; }
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      let j = i + 1;
      while (j < n) {
        const c = text[j];
        if (c === '$' && /^\$(?:[A-Za-z_]\w*)?\$/.test(text.slice(j, j + 80))) break; // `ATTACH$$` is a word then a dollar-quote mark
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '_' || c === '$') j += 1;
        else break;
      }
      const v = text.slice(i, j);
      spend(j - i);
      if (v.length === 2 && (v === 'GO' || v === 'go' || v === 'Go' || v === 'gO') && isBatchSeparator(text, i, j)) {
        push('p', ';'); // a T-SQL batch separator ends the statement before it
        i = j;
        continue;
      }
      push('w', v, { u: v.toUpperCase() });
      i = j;
      continue;
    }
    push('p', ch);
    i += 1;
  }
  if (embedEnd >= 0) push('p', ';');
  return out;
}

// Migration-runner statement-breakpoint comments on their own line (`--#`, `--# no-transaction`,
// Drizzle's `--> statement-breakpoint`, Goose/sql-migrate's `-- +goose StatementEnd` / `-- +migrate StatementEnd`).
const STATEMENT_BREAKPOINT_RE = /^(?:--#(?:[ \t]+no-transaction)?|-->[ \t]*statement-breakpoint|--[ \t]*\+(?:goose|migrate)[ \t]+statement(?:begin|end)\b[^\n]*)[ \t]*\r?$/i;

/** A line that is exactly `GO` (any case), optionally with a repeat count and a comment: the T-SQL batch separator. */
function isBatchSeparator(text, i, j) {
  const lineStart = text.lastIndexOf('\n', i - 1) + 1;
  if (!/^[ \t]*$/.test(text.slice(lineStart, i))) return false;
  let e = text.indexOf('\n', j);
  if (e === -1) e = text.length;
  return /^[ \t]*\d{0,9}[ \t]*(?:--.*)?\r?$/.test(text.slice(j, e));
}

/** A shared step budget for the readers' lookahead: past it the analysis gives up (the line-anchored fallback still blocks). */
function spendBudget(ctx, k) {
  ctx.steps += k;
  if (ctx.steps > ctx.max) throw new BudgetExceeded('reader budget exceeded');
}

/** Index of the quote that closes the one at `i` (doubled quotes and, if asked, backslash escapes), or -1. */
function closeQuote(text, i, q, limit, backslash, lastIdx, spend) {
  if (lastIdx <= i) return -1;
  let j = i + 1;
  while (j < limit) {
    const c = text[j];
    if (backslash && c === '\\') { j += 2; continue; }
    if (c === q) {
      if (text[j + 1] === q && j + 1 < limit) { j += 2; continue; }
      spend(j - i);
      return j;
    }
    j += 1;
  }
  spend(limit - i);
  return -1;
}

const isWord = (tok, ...names) => tok && tok.t === 'w' && (names.length === 0 || names.includes(tok.u));
const isPunct = (tok, v) => tok && tok.t === 'p' && tok.v === v;

/** A (possibly schema-qualified) name at `i`: { parts, key, last, next } or null. Unquoted parts fold to lower case, quoted ones are exact; no default-schema folding. */
function qname(toks, i) {
  const parts = [];
  let j = i;
  for (;;) {
    const t = toks[j];
    if (!t || (t.t !== 'w' && t.t !== 'i')) break;
    parts.push(t.t === 'w' ? t.v.toLowerCase() : t.v); // SQL case rules: an unquoted name folds, a quoted one is exact
    j += 1;
    if (isPunct(toks[j], '.')) { j += 1; continue; }
    break;
  }
  return parts.length ? { parts, key: parts.join('.'), last: parts[parts.length - 1], next: j } : null;
}

module.exports = { tokenize, blankComments, qname, isWord, isPunct, BudgetExceeded, READINGS, spendBudget };
