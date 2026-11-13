'use strict';

/**
 * Finds every outbound network call in the server-side code whose URL is not a fixed literal
 * (the SSRF inventory, one definition). Used by tests/ssrf-outbound-inventory.test.js.
 *
 * A call counts as outbound when it is fetch(...), http(s).request/get(...), or page.goto(...).
 * Its first argument is "fixed" when it is a quoted string or a template whose first interpolation
 * comes after a scheme+host (`https://api.github.com/${x}`); anything else (an identifier, a
 * member, a call, a template that begins with `${`) is a variable URL.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage']);
const CALL_RE = /(?<![\w$.])fetch\(|\b(?:https?|node:https?)\.(?:request|get)\(|\.goto\(/g;

function listSourceFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listSourceFiles(full, out);
    else if (/\.(?:js|mjs|cjs|ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(full);
  }
  return out;
}

/** The text of the first argument starting at `start` (just after the opening parenthesis). */
function firstArgument(src, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < src.length; i += 1) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return src.slice(start, i).trim();
      depth -= 1;
    } else if (c === ',' && depth === 0) return src.slice(start, i).trim();
  }
  return src.slice(start).trim();
}

function isFixedUrl(arg) {
  if (/^(['"])https?:\/\/[^'"$]+\1$/.test(arg)) return true;
  if (/^(['"])\/[^'"]*\1$/.test(arg)) return true; // same-origin relative path
  return /^`(?:https?:\/\/[^`$/]+|\/)/.test(arg); // template whose host (or path) is literal
}

/** Client components run in the visitor's browser: their fetches are not server egress. */
function isClientFile(src) {
  return /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*['"]use client['"]/.test(src);
}

function lineOf(src, index) {
  return src.slice(0, index).split('\n').length;
}

function variableCallSites(roots = ['src', 'bin', 'website/app']) {
  const sites = [];
  for (const r of roots) {
    const abs = path.join(ROOT, r);
    if (!fs.existsSync(abs)) continue;
    for (const file of listSourceFiles(abs)) {
      const src = fs.readFileSync(file, 'utf8');
      if (isClientFile(src)) continue;
      CALL_RE.lastIndex = 0;
      let m;
      while ((m = CALL_RE.exec(src))) {
        const lineStart = src.lastIndexOf('\n', m.index) + 1;
        if (/^\s*(?:\/\/|\*|\/\*)/.test(src.slice(lineStart, m.index + 1))) continue; // a comment
        if (/\bfunction\s*\*?\s*$/.test(src.slice(lineStart, m.index))) continue; // a declaration
        const arg = firstArgument(src, m.index + m[0].length);
        if (!arg || isFixedUrl(arg) || arg.startsWith('{')) {
          if (!(arg || '').startsWith('{')) continue; // http.request({ ... }): options object, judged below
        }
        sites.push({ file: path.relative(ROOT, file), line: lineOf(src, m.index), call: m[0], arg });
      }
    }
  }
  return sites;
}

module.exports = { variableCallSites, firstArgument, isFixedUrl, isClientFile };
