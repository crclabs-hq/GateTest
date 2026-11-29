'use strict';
/**
 * Source-reading helpers hardcoded-url judges a loopback literal by: comment stripping, a function's own
 * body, the ternary-chain else arm, and a constant that only feeds a `.env` writer.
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
/** `const BASE_URL = 'http://localhost:3000'` whose every other use is a value in the object passed to a function that writes a `.env` file. */
function isDeclaredForEnvWriter(before, source) {
  const d = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*['"`]$/.exec(before);
  if (!d) return false;
  const n = d[1].replace(/\$/g, '\\$');
  const stripped = stripComments(source);
  const use = new RegExp(String.raw`(?<![\w$.])${n}(?![\w$])`, 'g');
  let m;
  let fed = 0;
  while ((m = use.exec(stripped)) !== null) {
    const head = stripped.slice(Math.max(0, m.index - 300), m.index);
    if (/\b(?:const|let|var)\s+$/.test(head)) continue; // the declaration
    const call = /([A-Za-z_$][\w$]*)\s*\(\s*\{[^{}()]*$/.exec(head);
    if (!call || !writesEnvFile(call[1], stripped)) return false;
    fed += 1;
  }
  return fed > 0;
}
// A write call whose arguments name a `.env*` file as a string (`fs.writeFile(path.join(cwd, '.env'), …)`):
// ENV_WRITE_CALL_RE stops at the first `,` or `)`, which a `path.join(…)` first argument contains.
const ENV_WRITE_BODY_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|outputFile|outputFileSync)\s*\([^;]*?['"`][^'"`\n]*\.env[\w.]*['"`]/;
function writesEnvFile(name, source) {
  const n = name.replace(/\$/g, '\\$');
  const decl = new RegExp(String.raw`(?:function\s+${n}\b|(?:const|let|var)\s+${n}\s*=)`).exec(source);
  return !!decl && ENV_WRITE_BODY_RE.test(functionBody(source, decl.index + decl[0].length));
}

module.exports = { stripComments, functionBody, isNonProdChainElse, isDeclaredForEnvWriter };
