'use strict';
/**
 * Does a file open with the `'use client'` directive? ONE definition (Doctrine §4).
 *
 * Two modules each held the regex
 *   /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*['"]use client['"]/
 * which backtracks without bound: after a leading block comment, the lazy `[\s\S]*?` may end at
 * ANY later `*\/` in the file, and each choice is retried when the directive is not found. On
 * apollo-server's generated protobuf.js (369 KB, opens with a block comment, no directive) one
 * `.test()` did not return in 150 s and the corpus run was killed (2026-11-19).
 *
 * This is a single forward walk over the file's head: whitespace, block comments and line
 * comments are skipped, then the next token is compared. It reads at most the head of the file.
 */
const DIRECTIVE = 'use client';

/** Index of the first character after leading whitespace and comments, or -1 for an unclosed block comment. */
function headEnd(src) {
  let i = 0;
  for (;;) {
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (src[i] !== '/') return i;
    if (src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      if (close === -1) return -1;
      i = close + 2;
    } else if (src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      if (nl === -1) return src.length;
      i = nl + 1;
    } else return i;
  }
}

/** True when the first thing in the file after whitespace and comments is 'use client' in quotes. */
function hasUseClientDirective(content) {
  if (typeof content !== 'string' || content.length === 0) return false;
  const src = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const i = headEnd(src);
  if (i < 0) return false;
  const open = src[i];
  if (open !== '"' && open !== "'") return false;
  if (src.substr(i + 1, DIRECTIVE.length) !== DIRECTIVE) return false;
  const close = src[i + 1 + DIRECTIVE.length];
  return close === '"' || close === "'";
}

module.exports = { hasUseClientDirective };
