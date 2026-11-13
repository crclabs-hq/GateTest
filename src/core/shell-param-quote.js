'use strict';

/**
 * Finds an apostrophe inside a double-quoted parameter expansion:
 *
 *   : "${ACME_EMAIL:?set it (where Let's Encrypt sends notices)}"
 *
 * Measured 2026-11-03 (docker ubuntu:24.04 bash 5.2.21, ubuntu:22.04 bash
 * 5.1.16, dash 0.5.11): bash opens a single-quoted string at that `'` even
 * though the expansion sits inside double quotes, and the string runs to the
 * NEXT `'` anywhere later in the file, swallowing every line between. When
 * the swallowed text happens to balance, `bash -n` accepts the file and the
 * lines silently never run; otherwise bash stops with "unexpected EOF".
 * dash and POSIX keep the `'` literal inside double quotes. Unquoted
 * `${A:-it's}` also opens a quote in every shell (dash reports it), so it is
 * not this rule's shape. `\'` and a nested `"it's"` keep the `'` literal in
 * bash and are not reported.
 */

// `${name<operator>` — the operators whose word is quote-processed.
const PARAM_OP_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?(?::?[-=+?]|##?|%%?|\/\/?|\^\^?|,,?)/;
const HEREDOC_RE = /<<(-?)\s*(?:\\?([A-Za-z_][A-Za-z0-9_]*)|(['"])([^'"\n]+)\3)/g;

function lineOf(text, index) {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

// Offset just past the `}` closing the expansion body that starts at `from`
// (after `${`). Returns the apostrophe offset found on the way, or -1.
function scanExpansion(text, from) {
  let depth = 1;
  let inner = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '"') { inner = !inner; continue; }
    if (inner) continue;
    if (c === "'") {
      // A pair closed before the expansion ends (`${A:-'x'}`) is skipped as
      // text by bash (measured: it prints 'x'); only an unpaired `'` runs on.
      const close = text.indexOf("'", i + 1);
      if (close !== -1 && !/[\n}]/.test(text.slice(i + 1, close))) { i = close; continue; }
      return { apostrophe: i, end: i };
    }
    if (c === '$' && text[i + 1] === '{') { depth++; i++; continue; }
    if (c === '}' && --depth === 0) return { apostrophe: -1, end: i };
  }
  return { apostrophe: -1, end: text.length };
}

function heredocDelimiters(line) {
  const out = [];
  HEREDOC_RE.lastIndex = 0;
  for (let m = HEREDOC_RE.exec(line); m; m = HEREDOC_RE.exec(line)) {
    out.push({ word: m[2] || m[4], tabs: m[1] === '-' });
  }
  return out;
}

function findApostropheInParamExpansion(text) {
  const found = [];
  let state = 'normal'; // normal | single | double
  let pending = [];     // here-doc delimiters awaiting their bodies
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\n' && pending.length) {
      i = skipHeredocBodies(text, i + 1, pending);
      pending = [];
      continue;
    }
    if (state === 'single') { if (c === "'") state = 'normal'; i++; continue; }
    if (c === '\\') { i += 2; continue; }
    if (state === 'double') {
      if (c === '"') state = 'normal';
      else if (c === '$' && text[i + 1] === '{' && PARAM_OP_RE.test(text.slice(i + 2, i + 80))) {
        const hit = scanExpansion(text, i + 2);
        if (hit.apostrophe !== -1) {
          found.push(describe(text, hit.apostrophe, i));
          // bash now sits in a single-quoted string: resume after its end.
          const close = text.indexOf("'", hit.apostrophe + 1);
          i = close === -1 ? text.length : close + 1;
          state = 'normal';
          continue;
        }
        i = hit.end;
      }
      i++;
      continue;
    }
    if (c === "'") state = 'single';
    else if (c === '"') state = 'double';
    else if (c === '#' && (i === 0 || /[\s;&|(]/.test(text[i - 1]))) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    } else if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const eol = text.indexOf('\n', i);
      pending = heredocDelimiters(text.slice(i, eol === -1 ? text.length : eol));
    }
    i++;
  }
  return found;
}

function skipHeredocBodies(text, from, delimiters) {
  let i = from;
  for (const d of delimiters) {
    while (i < text.length) {
      const eol = text.indexOf('\n', i);
      const line = text.slice(i, eol === -1 ? text.length : eol);
      i = eol === -1 ? text.length : eol + 1;
      if ((d.tabs ? line.replace(/^\t+/, '') : line) === d.word) break;
    }
  }
  return i;
}

function describe(text, apostrophe, expansionStart) {
  const close = text.indexOf("'", apostrophe + 1);
  return {
    line: lineOf(text, apostrophe),
    expansion: text.slice(expansionStart, Math.min(text.length, expansionStart + 60)).split('\n')[0],
    swallowedTo: close === -1 ? null : lineOf(text, close),
  };
}

module.exports = { findApostropheInParamExpansion };
