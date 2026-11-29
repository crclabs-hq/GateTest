'use strict';

/**
 * Zero-Dependency Linear-Time PHP Lexical Tokenizer (`ast-php-lexer.js`).
 *
 * Explicit state machine (html / code / single / double / heredoc / nowdoc /
 * line-comment / block-comment) running in O(n) time without backtracking
 * regexes. Extracts double-quoted and heredoc interpolations while keeping
 * single-quoted strings and nowdocs (`<<<'EOD'`) strictly verbatim.
 */

function isIdentStart(ch) {
  return Boolean(ch) && (
    (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch.charCodeAt(0) >= 0x80
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isDocCloseTerminator(ch) {
  return ch === '' || ch === ';' || ch === ',' || ch === ')' || ch === ']'
    || ch === '.' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function scanBalancedBraceEnd(str, startIdx) {
  const len = str.length;
  let end = startIdx;
  let depth = 1;
  while (end < len && depth > 0) {
    if (str[end] === '\\') { end += 2; continue; }
    if (str[end] === '{') depth += 1;
    else if (str[end] === '}') depth -= 1;
    if (depth > 0) end += 1;
  }
  return depth === 0 ? end : -1;
}

/**
 * Linear-time extractor for interpolated PHP variables inside double-quoted
 * strings and heredocs. Respects backslash escapes (`\$var`) and supports
 * `$var`, `$var['k']`, `{$var['k']}`, `{$obj->prop}`, and `${var}`.
 */
function extractInterpolatedVars(str) {
  const vars = [];
  const len = str.length;
  let i = 0;

  while (i < len) {
    const ch = str[i];
    if (ch === '\\') { i += 2; continue; }

    // Curly interpolations: {$var...} or ${var...}
    const isBraceDollar = ch === '{' && i + 2 < len && str[i + 1] === '$' && isIdentStart(str[i + 2]);
    const isDollarBrace = ch === '$' && i + 2 < len && str[i + 1] === '{' && isIdentStart(str[i + 2]);
    if (isBraceDollar || isDollarBrace) {
      let nameEnd = i + 2;
      while (nameEnd < len && isIdentPart(str[nameEnd])) nameEnd += 1;
      const name = isBraceDollar ? str.slice(i + 1, nameEnd) : '$' + str.slice(i + 2, nameEnd);
      const closeIdx = scanBalancedBraceEnd(str, nameEnd);
      if (closeIdx >= 0) {
        const inner = isBraceDollar ? str.slice(i + 1, closeIdx).trim() : '$' + str.slice(i + 2, closeIdx).trim();
        vars.push({ name, raw: inner });
        i = closeIdx + 1;
      } else {
        vars.push({ name, raw: name });
        i = nameEnd;
      }
      continue;
    }

    // Simple interpolation: $var, $var['key'], $var["key"], $var[key]
    if (ch === '$' && i + 1 < len && isIdentStart(str[i + 1])) {
      let p = i + 1;
      while (p < len && isIdentPart(str[p])) p += 1;
      const name = str.slice(i, p);
      let rawEnd = p;
      if (p < len && str[p] === '[') {
        let q = p + 1;
        while (q < len && str[q] !== ']' && str[q] !== '\n' && str[q] !== '\r') q += 1;
        if (q < len && str[q] === ']') rawEnd = q + 1;
      }
      vars.push({ name, raw: str.slice(i, rawEnd) });
      i = rawEnd;
      continue;
    }

    i += 1;
  }

  return vars;
}

/**
 * Scan PHP heredoc (`<<<EOT` / `<<<"EOT"`) or nowdoc (`<<<'EOD'`) starting at `<<<`.
 * Supports PHP 7.3+ indented closing identifiers and leaves trailing delimiters intact.
 */
function scanDocString(src, startIdx, startLine) {
  const len = src.length;
  let p = startIdx + 3;
  while (p < len && (src[p] === ' ' || src[p] === '\t')) p += 1;
  if (p >= len) return null;

  let isNowdoc = false;
  let labelDelim = '';
  if (src[p] === "'") { isNowdoc = true; labelDelim = "'"; p += 1; }
  else if (src[p] === '"') { labelDelim = '"'; p += 1; }

  if (p >= len || !isIdentStart(src[p])) return null;
  const labelStart = p;
  while (p < len && isIdentPart(src[p])) p += 1;
  const label = src.slice(labelStart, p);

  if (labelDelim !== '') {
    if (p >= len || src[p] !== labelDelim) return null;
    p += 1;
  }

  if (p >= len) return null;
  if (src[p] === '\r' && src[p + 1] === '\n') p += 2;
  else if (src[p] === '\n' || src[p] === '\r') p += 1;
  else return null;

  let cur = p;
  let curLine = startLine + 1;
  const bodyStart = cur;
  let bodyEnd = len;

  while (cur < len) {
    const lineStart = cur;
    let ws = lineStart;
    while (ws < len && (src[ws] === ' ' || src[ws] === '\t')) ws += 1;
    if (src.startsWith(label, ws) && isDocCloseTerminator(ws + label.length < len ? src[ws + label.length] : '')) {
      if (lineStart > bodyStart && src[lineStart - 1] === '\n') {
        bodyEnd = lineStart - 2 >= bodyStart && src[lineStart - 2] === '\r' ? lineStart - 2 : lineStart - 1;
      } else {
        bodyEnd = lineStart;
      }
      cur = ws + label.length;
      break;
    }
    const nl = src.indexOf('\n', cur);
    if (nl < 0) { cur = len; bodyEnd = len; break; }
    cur = nl + 1;
    curLine += 1;
  }

  const value = src.slice(bodyStart, bodyEnd);
  return {
    token: { type: 'string', value, line: startLine, interpolatedVars: isNowdoc ? [] : extractInterpolatedVars(value) },
    nextIndex: cur,
    nextLine: curLine,
  };
}

function stripEmbeddedPhpTags(str) {
  let out = '';
  let idx = 0;
  while (idx < str.length) {
    const open = str.indexOf('<?', idx);
    if (open < 0) { out += str.slice(idx); break; }
    out += str.slice(idx, open);
    const close = str.indexOf('?>', open + 2);
    if (close < 0) break;
    idx = close + 2;
  }
  return out;
}

function detectHtmlSinkContext(src, openIdx) {
  const start = Math.max(0, openIdx - 600);
  const clean = stripEmbeddedPhpTags(src.slice(start, openIdx)).trimEnd();
  if (/<[a-z][a-z0-9:-]*(?:\s[^>]*)?\s+[a-z][a-z0-9_:-]*\s*=\s*(?:["'][^"']*)?$/i.test(clean)) {
    return 'attr';
  }
  if (/(?:value|href|action|placeholder|title|src|id|name|class|for|style|data-[a-z0-9_-]+|on[a-z]+)\s*=\s*(?:["'][^"']*)?$/i.test(clean)) {
    return 'attr';
  }
  if (/<(?:textarea|code|script|option)(?:\s[^>]*)?>$/i.test(clean)) return 'textarea';
  const lower = clean.toLowerCase();
  for (const tag of ['textarea', 'script']) {
    const lastOpen = lower.lastIndexOf(`<${tag}`);
    const lastClose = lower.lastIndexOf(`</${tag}`);
    if (lastOpen > lastClose) {
      const tagEnd = lower.indexOf('>', lastOpen);
      if (tagEnd >= 0) return 'textarea';
    }
  }
  return null;
}

/**
 * Tokenize a PHP source file into a flat token array with 1-based line numbers.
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
      let nl = src.indexOf('\n', i);
      while (nl >= 0 && nl < openIdx) { line += 1; nl = src.indexOf('\n', nl + 1); }
      i = openIdx;
      const afterPhp = i + 5 < len ? src[i + 5] : '';
      const htmlCtx = detectHtmlSinkContext(src, i);
      if (
        src.slice(i, i + 5).toLowerCase() === '<?php'
        && (i + 5 >= len || afterPhp === ' ' || afterPhp === '\t' || afterPhp === '\r' || afterPhp === '\n')
      ) {
        advance(5);
        // Recovery for HTML template fragments with a synthetic leading `<?php`:
        // valid PHP can never begin a statement with an HTML tag (`<tag`, `</tag`, `<!--`).
        let peek = i;
        while (peek < len && (src[peek] === ' ' || src[peek] === '\t' || src[peek] === '\r' || src[peek] === '\n')) peek += 1;
        const startsWithHtmlTag = src[peek] === '<' && peek + 1 < len
          && (isIdentStart(src[peek + 1]) || src[peek + 1] === '/' || src[peek + 1] === '!');
        if (!startsWithHtmlTag) {
          if (htmlCtx) tokens.push({ type: 'html_ctx', value: htmlCtx, line });
          mode = 'code';
        }
      } else if (src.slice(i, i + 3) === '<?=') {
        if (htmlCtx) tokens.push({ type: 'html_ctx', value: htmlCtx, line });
        advance(3);
        tokens.push({ type: 'ident', value: 'echo', line });
        mode = 'code';
      } else if (
        src.slice(i, i + 5).toLowerCase() !== '<?xml'
        && (src[i + 2] === ' ' || src[i + 2] === '\t' || src[i + 2] === '\r' || src[i + 2] === '\n')
      ) {
        if (htmlCtx) tokens.push({ type: 'html_ctx', value: htmlCtx, line });
        advance(2);
        mode = 'code';
      } else {
        advance(2);
      }
      continue;
    }

    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';

    if (ch === '?' && next === '>') {
      // `end` is the source offset just past the tag, so a caller can read the markup that follows it.
      tokens.push({ type: 'close_tag', value: '?>', line, end: i + 2 });
      advance(2);
      mode = 'html';
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { advance(1); continue; }

    // Line comments: // or # (preserve PHP 8 #[Attribute] syntax)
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
        if (src[i] === '*' && src[i + 1] === '/') { advance(2); break; }
        advance(1);
      }
      continue;
    }

    // Heredoc (<<<EOT / <<<"EOT") and Nowdoc (<<<'EOD')
    if (ch === '<' && next === '<' && src[i + 2] === '<') {
      const doc = scanDocString(src, i, line);
      if (doc) { tokens.push(doc.token); i = doc.nextIndex; line = doc.nextLine; continue; }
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
        if (src[i] === "'") { advance(1); break; }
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
      const strStart = i;
      let strEnd = len;
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) { advance(2); continue; }
        if (src[i] === '"') { strEnd = i; advance(1); break; }
        advance(1);
      }
      const val = src.slice(strStart, strEnd);
      tokens.push({ type: 'string', value: val, line: startLine, interpolatedVars: extractInterpolatedVars(val) });
      continue;
    }

    if (ch === '$' && isIdentStart(next)) {
      const startLine = line;
      const varStart = i;
      advance(1);
      while (i < len && isIdentPart(src[i])) advance(1);
      tokens.push({ type: 'var', value: src.slice(varStart, i), line: startLine });
      continue;
    }

    if (isDigit(ch)) {
      const startLine = line;
      const numStart = i;
      while (i < len && (isDigit(src[i]) || src[i] === '.' || src[i] === '_')) advance(1);
      tokens.push({ type: 'number', value: src.slice(numStart, i), line: startLine });
      continue;
    }

    if (isIdentStart(ch)) {
      const startLine = line;
      const idStart = i;
      while (i < len && isIdentPart(src[i])) advance(1);
      tokens.push({ type: 'ident', value: src.slice(idStart, i), line: startLine });
      continue;
    }

    const three = ch + next + (i + 2 < len ? src[i + 2] : '');
    if (three === '===' || three === '!==' || three === '<=>' || three === '??=' || three === '?->') {
      tokens.push({ type: 'op', value: three, line });
      advance(3);
      continue;
    }

    const two = ch + next;
    if (two === '->' || two === '=>' || two === '::' || two === '.=' || two === '??' || two === '==' || two === '!=' || two === '&&' || two === '||') {
      tokens.push({ type: 'op', value: two, line });
      advance(2);
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line });
    advance(1);
  }

  return tokens;
}

module.exports = { tokenizePhp, extractInterpolatedVars };
