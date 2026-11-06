'use strict';
/**
 * Where is a character: inside a string or template-literal text, or not?
 * Reads the MASKED text (src/core/source-strip.js), where every string keeps
 * its delimiters and loses its interior, a template keeps its `${ ... }` code,
 * and a comment is blank. Walking the delimiters once for the whole file gives
 * the answer that the line-local parity guess in `literalKindAt` cannot: a
 * template spanning many lines with `${x}` on some of them.
 */

const fs = require('fs');

/** `Uint8Array` with 1 at every offset that lies inside a string or template text. */
function stringMap(masked) {
  const map = new Uint8Array(masked.length);
  const frames = []; // the { mode, depth } to restore when a string or an interpolation ends
  let mode = 'code';
  let depth = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const c = masked[i];
    if (mode === 'code') {
      if (c === '"' || c === "'" || c === '`') { frames.push({ mode, depth }); mode = c; depth = 0; }
      else if (c === '{') depth += 1;
      else if (c === '}' && depth > 0) depth -= 1;
      else if (c === '}' && frames.length && frames[frames.length - 1].mode === '`') ({ mode, depth } = frames.pop());
    } else if (c === mode) {
      ({ mode, depth } = frames.pop());
    } else if (mode === '`' && c === '$' && masked[i + 1] === '{') {
      frames.push({ mode, depth });
      mode = 'code';
      depth = 0;
      i += 1;
    } else {
      map[i] = 1;
    }
  }
  return map;
}


function lineStarts(content) {
  const starts = [0];
  for (let i = 0; i < content.length; i += 1) if (content[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

const readText = (file) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };

module.exports = { stringMap, lineStarts, lineOf, readText };
