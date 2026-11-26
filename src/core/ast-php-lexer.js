'use strict';

/**
 * Zero-Dependency Linear-Time PHP Lexical Tokenizer (`ast-php-lexer.js`).
 *
 * Uses an explicit state machine (html / code / single / double / line-comment /
 * block-comment) to tokenize PHP source files in O(n) time without backtracking
 * regexes. Extracts double-quoted variable interpolations (`"$id"`, `"{$_GET['x']}"`)
 * so downstream AST/dataflow provers catch PHP's #1 SQL injection vector cleanly.
 */

const INTERP_VAR_RE = /\{\s*(\$[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]+\])?)\s*\}|(\$[A-Za-z_][A-Za-z0-9_]*(?:\[['"][^'"]+['"]\])?)/g;

function extractInterpolatedVars(str) {
  const vars = [];
  INTERP_VAR_RE.lastIndex = 0;
  let m;
  while ((m = INTERP_VAR_RE.exec(str)) !== null) {
    const raw = (m[1] || m[2] || '').trim();
    if (!raw) continue;
    const baseMatch = /^(\$[A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
    if (baseMatch) vars.push({ name: baseMatch[1], raw });
  }
  return vars;
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch.charCodeAt(0) >= 0x80;
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

/**
 * Tokenize a PHP source file into a flat token array with 1-based line numbers.
 * @param {string} source
 * @returns {Array<{ type: string, value: string, line: number, interpolatedVars?: Array<{ name: string, raw: string }> }>}
 */
function tokenizePhp(source) {
  const src = String(source || '');
  const len = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let mode = 'html';

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < len; k += 1) {
      if (src[i] === '\n') line += 1;
      i += 1;
    }
  };

  while (i < len) {
    if (mode === 'html') {
      const openIdx = src.indexOf('<?', i);
      if (openIdx < 0) break;
      while (i < openIdx) advance(1);
      if (src.slice(i, i + 5).toLowerCase() === '<?php' && (i + 5 >= len || /\s/.test(src[i + 5]))) {
        advance(5);
        mode = 'code';
      } else if (src.slice(i, i + 3) === '<?=') {
        advance(3);
        tokens.push({ type: 'ident', value: 'echo', line });
        mode = 'code';
      } else {
        advance(2);
      }
      continue;
    }

    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';

    // Close PHP tag
    if (ch === '?' && next === '>') {
      advance(2);
      mode = 'html';
      continue;
    }

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance(1);
      continue;
    }

    // Line comments: // or #
    if ((ch === '/' && next === '/') || (ch === '#' && next !== '[')) {
      while (i < len && src[i] !== '\n') {
        if (src[i] === '?' && src[i + 1] === '>') break;
        advance(1);
      }
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      advance(2);
      while (i < len) {
        if (src[i] === '*' && src[i + 1] === '/') {
          advance(2);
          break;
        }
        advance(1);
      }
      continue;
    }

    // Single-quoted string literal (no variable interpolation)
    if (ch === "'") {
      const startLine = line;
      advance(1);
      let val = '';
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len && (src[i + 1] === "'" || src[i + 1] === '\\')) {
          val += src[i + 1];
          advance(2);
          continue;
        }
        if (src[i] === "'") {
          advance(1);
          break;
        }
        val += src[i];
        advance(1);
      }
      tokens.push({ type: 'string', value: val, line: startLine, interpolatedVars: [] });
      continue;
    }

    // Double-quoted string literal (supports variable interpolation)
    if (ch === '"') {
      const startLine = line;
      advance(1);
      let val = '';
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          val += src[i] + src[i + 1];
          advance(2);
          continue;
        }
        if (src[i] === '"') {
          advance(1);
          break;
        }
        val += src[i];
        advance(1);
      }
      tokens.push({
        type: 'string',
        value: val,
        line: startLine,
        interpolatedVars: extractInterpolatedVars(val),
      });
      continue;
    }

    // PHP variable ($name)
    if (ch === '$' && isIdentStart(next)) {
      const startLine = line;
      let val = '$';
      advance(1);
      while (i < len && isIdentPart(src[i])) {
        val += src[i];
        advance(1);
      }
      tokens.push({ type: 'var', value: val, line: startLine });
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      const startLine = line;
      let val = '';
      while (i < len && (isDigit(src[i]) || src[i] === '.' || src[i] === '_')) {
        val += src[i];
        advance(1);
      }
      tokens.push({ type: 'number', value: val, line: startLine });
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const startLine = line;
      let val = '';
      while (i < len && isIdentPart(src[i])) {
        val += src[i];
        advance(1);
      }
      tokens.push({ type: 'ident', value: val, line: startLine });
      continue;
    }

    // Multi-char operators
    const two = ch + next;
    if (two === '->' || two === '=>' || two === '::' || two === '.=' || two === '??' || two === '==' || two === '!=' || two === '&&' || two === '||') {
      tokens.push({ type: 'op', value: two, line });
      advance(2);
      continue;
    }

    // Single-char punctuation / operators
    tokens.push({ type: 'punct', value: ch, line });
    advance(1);
  }

  return tokens;
}

module.exports = { tokenizePhp, extractInterpolatedVars };
