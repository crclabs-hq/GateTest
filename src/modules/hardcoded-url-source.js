'use strict';
/**
 * Source-reading helpers hardcoded-url judges a loopback literal by: comment stripping, a function's own
 * body, and the ternary-chain else arm.
 */

/** Source with // and /* *\/ comments blanked (strings respected), so a comment never declares a fallback. */
function stripComments(src) {
  let out = '';
  let q = null;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const d = src[i + 1];
    if (q) {
      out += c;
      if (c === '\\') { out += d || ''; i += 1; } else if (c === q) q = null;
    } else if (c === '"' || c === "'" || c === '`') { q = c; out += c; }
    else if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i += 1; out += '\n'; }
    else if (c === '/' && d === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') out += '\n'; i += 1; }
      i += 1;
    } else out += c;
  }
  return out;
}

/** The function's OWN body: the brace block after its declaration, or an arrow expression. Never a look-ahead window. */
function functionBody(source, from) {
  const rest = source.slice(from);
  const arrow = /=>\s*/.exec(rest);
  const brace = rest.indexOf('{');
  if (arrow && (brace < 0 || arrow.index < brace) && rest[arrow.index + arrow[0].length] !== '{') {
    const exprStart = arrow.index + arrow[0].length;
    const end = rest.slice(exprStart).search(/;|\n/);
    return rest.slice(exprStart, end < 0 ? undefined : exprStart + end);
  }
  if (brace < 0) return '';
  let depth = 0;
  for (let k = brace; k < rest.length; k += 1) {
    if (rest[k] === '{') depth += 1;
    else if (rest[k] === '}' && (depth -= 1) === 0) return rest.slice(brace, k + 1);
  }
  return rest.slice(brace);
}

// A CHAIN of ternaries ending in the loopback: `env.VERCEL_ENV === "production" ? A : env.VERCEL_ENV === "preview" ? B : "http://localhost:3000"`.
// The last arm runs only when EVERY compare failed, so one `=== 'production'` compare in the chain
// makes it the non-production arm (t3-oss/create-t3-turbo apps/nextjs/src/auth/server.ts). The chain must
// be unbroken (`?`/`:` alternating, no `;`); a `!==` compare or any other value does not qualify.
const CHAIN_PROD_COMPARE_RE = /\b(?:process\.)?env\.[A-Z_][A-Z0-9_]*\s*(?:===|==)\s*['"`](?:production|prod)['"`]\s*\?/;
const CHAIN_FIRST_ARM_RE = /^[^;?]*?:\s*/;
const CHAIN_NEXT_ARM_RE = /^[^;?]*?\?[^;?]*?:\s*/;
/** Does `window` end in the loopback arm of a ternary chain that opened on `env.X === 'production' ?` (one compare per arm, no `;`)? */
function isNonProdChainElse(window) {
  const hit = CHAIN_PROD_COMPARE_RE.exec(window);
  if (!hit) return false;
  let rest = window.slice(hit.index + hit[0].length);
  const first = CHAIN_FIRST_ARM_RE.exec(rest);
  if (!first) return false;
  rest = rest.slice(first[0].length);
  for (let m = CHAIN_NEXT_ARM_RE.exec(rest); m; m = CHAIN_NEXT_ARM_RE.exec(rest)) rest = rest.slice(m[0].length);
  return !/[;?]/.test(rest) && /['"`]$/.test(rest);
}
module.exports = { stripComments, functionBody, isNonProdChainElse };
