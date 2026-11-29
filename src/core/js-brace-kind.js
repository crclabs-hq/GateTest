'use strict';

/** What kind of scope the `{` at `pos` opens: a function or class body, a catch block (with its parameter), or a plain block. */
function braceKind(src, pos) {
  const before = src.slice(0, pos).replace(/\s+$/, '');
  if (before.endsWith('=>')) return { kind: 'fn' };
  if (/\bclass\b[^{;()]*$/.test(before)) return { kind: 'fn' };
  if (/\bcatch$/.test(before)) return { kind: 'catch', param: null };
  if (!before.endsWith(')')) return { kind: 'block' };
  let depth = 0;
  let i = before.length - 1;
  for (; i >= 0; i--) {
    if (before[i] === ')') depth++;
    else if (before[i] === '(' && --depth === 0) break;
  }
  const head = before.slice(0, Math.max(i, 0)).replace(/\s+$/, '');
  if (/\bcatch$/.test(head)) {
    const p = /^\(\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(before.slice(i));
    return { kind: 'catch', param: p ? p[1] : null };
  }
  if (/\b(?:if|for|while|switch|with)$/.test(head)) return { kind: 'block' };
  return { kind: 'fn' };
}

module.exports = { braceKind };
