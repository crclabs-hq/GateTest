'use strict';
// GT-F.263 / KI 200: detect unterminated string literals in .ts/.tsx/.jsx without tsc/node_modules.
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');

let cachedTs;
function loadTs() {
  if (cachedTs !== undefined) return cachedTs;
  for (const m of ['typescript', path.join(__dirname, '..', '..', 'website', 'node_modules', 'typescript')]) {
    try { return (cachedTs = require(m)); } catch { /* next */ }
  }
  return (cachedTs = null);
}

const STRING_DIAGS = new Set([1002, 1160]);
function scanTsStringsFallback(s) {
  let line = 1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\n') { line += 1; continue; }
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i += 1; line += 1; continue; }
    if (ch === '/' && s[i + 1] === '*') { for (i += 2; i < s.length && !(s[i] === '*' && s[i + 1] === '/'); i += 1) if (s[i] === '\n') line += 1; i += 1; continue; }
    if (ch === '`' || ch === "'" || ch === '"') {
      const start = line; let ok = false;
      for (i += 1; i < s.length && (ch === '`' || (s[i] !== '\n' && s[i] !== '\r')); i += 1) {
        if (s[i] === '\\') { if (s[i + 1] === '\n') line += 1; i += 1; } else if (s[i] === '\n') line += 1; else if (s[i] === ch) { ok = true; break; }
      }
      if (!ok) return { line: start, message: ch === '`' ? 'Unterminated template literal.' : 'Unterminated string literal.' };
    }
  }
  return null;
}

function findUnterminatedStringLiteral(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  const ts = loadTs();
  if (!ts) return ext === '.ts' ? scanTsStringsFallback(content) : null;
  const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false, kind);
  const hit = (sf?.parseDiagnostics || []).find((d) => STRING_DIAGS.has(d.code));
  if (!hit) return null;
  const line = typeof hit.start === 'number' ? sf.getLineAndCharacterOfPosition(hit.start).line + 1 : 1;
  return { line, message: ts.flattenDiagnosticMessageText(hit.messageText, ' ') };
}

function checkTsJsxStringLiterals(files, result, projectRoot) {
  for (const file of files) {
    let content; try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }
    const hit = findUnterminatedStringLiteral(file, content);
    if (!hit) continue;
    const relPath = repoRelative(projectRoot, file);
    result.addCheck(`syntax:${relPath}`, false, { file: relPath, line: hit.line, message: `${hit.message} (line ${hit.line})`, suggestion: 'Escape the apostrophe or quote inside the string literal, or switch quote delimiters' });
  }
}

module.exports = { findUnterminatedStringLiteral, checkTsJsxStringLiterals };
