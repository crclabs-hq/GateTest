'use strict';

/**
 * Run dynamic or multi-statement SQL through the Neon driver.
 *
 * `sql.unsafe(text)` is NOT an executor: it builds a raw fragment to embed in
 * a tagged template, and awaiting it sends nothing (the audit log's table was
 * never created because of it). The executor for dynamic text is
 * `sql.query(text, params)`, which takes ONE statement (the extended protocol
 * refuses several), so a schema script is split and run in order.
 *
 * The splitter understands what a `;` can hide inside: single-quoted strings
 * (with '' escapes), double-quoted identifiers, dollar-quoted bodies ($$ or
 * $tag$), `--` line comments and (nested) block comments. Comments are dropped.
 * An unterminated quote, dollar-quote or block comment throws: a clear error
 * beats silently mis-splitting a script.
 */

function skipQuoted(src, i, q) {
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === q) {
      if (src[j + 1] === q) { j += 2; continue; }
      return j + 1;
    }
    j += 1;
  }
  throw new Error(`splitStatements: unterminated ${q} quote at offset ${i}`);
}

function skipBlockComment(src, i) {
  let depth = 0;
  let j = i;
  while (j < src.length) {
    if (src[j] === '/' && src[j + 1] === '*') { depth += 1; j += 2; }
    else if (src[j] === '*' && src[j + 1] === '/') { depth -= 1; j += 2; if (depth === 0) return j; }
    else j += 1;
  }
  throw new Error(`splitStatements: unterminated block comment at offset ${i}`);
}

function dollarTagAt(src, i) {
  const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 64));
  return m ? m[0] : null;
}

function splitStatements(script) {
  const src = String(script);
  const out = [];
  let cur = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (c === "'" || c === '"') {
      const end = skipQuoted(src, i, c);
      cur += src.slice(i, end); i = end;
    } else if (two === '--') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl; cur += ' ';
    } else if (two === '/*') {
      i = skipBlockComment(src, i); cur += ' ';
    } else if (c === '$' && dollarTagAt(src, i)) {
      const tag = dollarTagAt(src, i);
      const close = src.indexOf(tag, i + tag.length);
      if (close === -1) throw new Error(`splitStatements: unterminated ${tag} body at offset ${i}`);
      cur += src.slice(i, close + tag.length); i = close + tag.length;
    } else if (c === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = ''; i += 1;
    } else {
      cur += c; i += 1;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function runStatements(sql, script) {
  for (const statement of splitStatements(script)) {
    await sql.query(statement);
  }
}

module.exports = { splitStatements, runStatements };
