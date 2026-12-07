'use strict';
// GT-F.263 / KI 200: detect unterminated string literals in .ts/.tsx/.jsx without tsc/node_modules.
const path = require('path');
const { repoRelative } = require('./repo-path');
const { safeReadTextFile } = require('./module-file-guard');

let cachedTs;
function loadTs() {
  if (cachedTs !== undefined) return cachedTs;
  try {
    return (cachedTs = require('typescript'));
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') return (cachedTs = null);
    return (cachedTs = null);
  }
}

const STRING_DIAGS = new Set([1002, 1160]);
const REGEX_PRE_CH = /[=(,;:!&|?{}[\n+\-*<>%^~]/;
const REGEX_PRE_KW = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'new', 'else', 'do']);
const JSX_TAG_OPEN_RE = /^<(?:>|([A-Za-z_$][\w$.:-]*)(?=[\s/>]))/;

// Linear O(n) fallback scanner when optional `typescript` peer is absent.
// Handles comments, regex literals ([...] char classes & escapes), nested `${...}` template holes,
// and (when `isJsx` is true) JSX tags/attributes/children without false positives on JSX prose apostrophes.
function scanTsStringsFallback(s, isJsx = false) {
  let line = 1;
  let lastSig = '\n';
  let lastWord = '';
  const holeDepths = [];
  const frames = []; // nested stack of 'jsx' | { kind: 'expr', depth: number }
  const topFrame = () => (frames.length > 0 ? frames[frames.length - 1] : null);
  const popJsx = () => { if (topFrame() === 'jsx') frames.pop(); };

  const scanTplBody = (from) => {
    for (let j = from; j < s.length; j += 1) {
      if (s[j] === '\\') { if (s[j + 1] === '\n') line += 1; j += 1; continue; }
      if (s[j] === '\n') { line += 1; continue; }
      if (s[j] === '`') return { kind: 'end', at: j };
      if (s[j] === '$' && s[j + 1] === '{') return { kind: 'hole', at: j + 1 };
    }
    return { kind: 'eof', at: s.length };
  };
  const tryRegexEnd = (from) => {
    let inClass = false;
    for (let j = from; j < s.length; j += 1) {
      const d = s[j];
      if (d === '\\') { if (s[j + 1] === '\n' || s[j + 1] === '\r') return -1; j += 1; continue; }
      if (d === '\n' || d === '\r') return -1;
      if (inClass) { if (d === ']') inClass = false; continue; }
      if (d === '[') { inClass = true; continue; }
      if (d === '/') return j;
    }
    return -1;
  };
  const scanJsxOpenTagEnd = (from) => {
    let depth = 0;
    for (let j = from; j < s.length; j += 1) {
      const d = s[j];
      if (d === '\n') { line += 1; continue; }
      if (d === '/' && s[j + 1] === '/') { while (j < s.length && s[j] !== '\n') j += 1; if (j < s.length) line += 1; continue; }
      if (d === '/' && s[j + 1] === '*') { for (j += 2; j < s.length && !(s[j] === '*' && s[j + 1] === '/'); j += 1) if (s[j] === '\n') line += 1; j += 1; continue; }
      if (d === '{') { depth += 1; continue; }
      if (d === '}') { if (depth > 0) depth -= 1; continue; }
      if (d === '`') {
        const start = line;
        for (j += 1; j < s.length; j += 1) {
          if (s[j] === '\\') { if (s[j + 1] === '\n') line += 1; j += 1; continue; }
          if (s[j] === '\n') line += 1;
          else if (s[j] === '`') break;
        }
        if (j >= s.length) return { err: { line: start, message: 'Unterminated template literal.' } };
        continue;
      }
      if (d === "'" || d === '"') {
        const q = d; const qLine = line; let closed = false;
        for (j += 1; j < s.length && s[j] !== '\n' && s[j] !== '\r'; j += 1) {
          if (s[j] === '\\') { j += 1; continue; }
          if (s[j] === q) { closed = true; break; }
        }
        if (!closed) return { err: { line: qLine, message: 'Unterminated string literal.' } };
        continue;
      }
      if (depth === 0 && d === '>') return { end: j, selfClose: s[j - 1] === '/' };
    }
    return { end: s.length - 1, selfClose: true };
  };

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\n') { line += 1; continue; }

    // Inside JSX children text (not inside a `{...}` JS expression): skip prose until `<` or `{`.
    if (isJsx && topFrame() === 'jsx') {
      if (ch === '{') { frames.push({ kind: 'expr', depth: 1 }); lastSig = '{'; lastWord = ''; continue; }
      if (ch === '<') {
        if (s[i + 1] === '/') {
          const closeGt = s.indexOf('>', i + 2);
          if (closeGt >= 0) {
            for (let k = i; k < closeGt; k += 1) if (s[k] === '\n') line += 1;
            i = closeGt; popJsx(); lastSig = '>'; lastWord = ''; continue;
          }
        }
        if (JSX_TAG_OPEN_RE.test(s.slice(i, i + 64))) {
          const r = scanJsxOpenTagEnd(i + 1);
          if (r.err) return r.err;
          i = r.end; if (!r.selfClose) frames.push('jsx'); lastSig = '>'; lastWord = ''; continue;
        }
      }
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') continue;
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i += 1; if (i < s.length) line += 1; continue; }
    if (ch === '/' && s[i + 1] === '*') { for (i += 2; i < s.length && !(s[i] === '*' && s[i + 1] === '/'); i += 1) if (s[i] === '\n') line += 1; i += 1; continue; }
    if (ch === '/' && (REGEX_PRE_CH.test(lastSig) || REGEX_PRE_KW.has(lastWord))) {
      const end = tryRegexEnd(i + 1);
      if (end > i) {
        i = end;
        while (i + 1 < s.length && /[dgimsuvy]/.test(s[i + 1])) i += 1;
        lastSig = '/'; lastWord = ''; continue;
      }
    }
    if (isJsx && ch === '<' && (REGEX_PRE_CH.test(lastSig) || REGEX_PRE_KW.has(lastWord) || lastSig === '>')) {
      if (s[i + 1] === '/') {
        const closeGt = s.indexOf('>', i + 2);
        if (closeGt >= 0) {
          for (let k = i; k < closeGt; k += 1) if (s[k] === '\n') line += 1;
          i = closeGt; popJsx(); lastSig = '>'; lastWord = ''; continue;
        }
      }
      if (JSX_TAG_OPEN_RE.test(s.slice(i, i + 64))) {
        const r = scanJsxOpenTagEnd(i + 1);
        if (r.err) return r.err;
        i = r.end; if (!r.selfClose) frames.push('jsx'); lastSig = '>'; lastWord = ''; continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const start = line; let ok = false;
      for (i += 1; i < s.length && s[i] !== '\n' && s[i] !== '\r'; i += 1) {
        if (s[i] === '\\') { if (s[i + 1] === '\r' && s[i + 2] === '\n') { line += 1; i += 2; } else if (s[i + 1] === '\n') { line += 1; i += 1; } else i += 1; continue; }
        if (s[i] === ch) { ok = true; break; }
      }
      if (!ok) return { line: start, message: 'Unterminated string literal.' };
      lastSig = ch; lastWord = ''; continue;
    }
    if (ch === '`') {
      const start = line;
      const r = scanTplBody(i + 1);
      if (r.kind === 'eof') return { line: start, message: 'Unterminated template literal.' };
      if (r.kind === 'hole') { holeDepths.push({ depth: 1, start }); i = r.at; lastSig = '{'; lastWord = ''; continue; }
      i = r.at; lastSig = '`'; lastWord = ''; continue;
    }
    if (holeDepths.length > 0) {
      if (ch === '{') holeDepths[holeDepths.length - 1].depth += 1;
      else if (ch === '}') {
        holeDepths[holeDepths.length - 1].depth -= 1;
        if (holeDepths[holeDepths.length - 1].depth === 0) {
          const top = holeDepths.pop();
          const r = scanTplBody(i + 1);
          if (r.kind === 'eof') return { line: top.start, message: 'Unterminated template literal.' };
          if (r.kind === 'hole') { holeDepths.push({ depth: 1, start: top.start }); i = r.at; lastSig = '{'; lastWord = ''; continue; }
          i = r.at; lastSig = '`'; lastWord = ''; continue;
        }
      }
    } else if (topFrame() && topFrame().kind === 'expr') {
      if (ch === '{') topFrame().depth += 1;
      else if (ch === '}') {
        topFrame().depth -= 1;
        if (topFrame().depth === 0) { frames.pop(); lastSig = '}'; lastWord = ''; continue; }
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const wStart = i;
      while (i + 1 < s.length && /[\w$]/.test(s[i + 1])) i += 1;
      lastWord = s.slice(wStart, i + 1); lastSig = s[i];
    } else { lastSig = ch; lastWord = ''; }
  }
  return holeDepths.length > 0 ? { line: holeDepths[0].start, message: 'Unterminated template literal.' } : null;
}

function findUnterminatedStringLiteral(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  const ts = loadTs();
  if (!ts) return scanTsStringsFallback(content, ext === '.tsx' || ext === '.jsx');
  const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false, kind);
  const hit = (sf?.parseDiagnostics || []).find((d) => STRING_DIAGS.has(d.code));
  if (!hit) return null;
  const line = typeof hit.start === 'number' ? sf.getLineAndCharacterOfPosition(hit.start).line + 1 : 1;
  return { line, message: ts.flattenDiagnosticMessageText(hit.messageText, ' ') };
}

function checkTsJsxStringLiterals(files, result, projectRoot) {
  for (const file of files) {
    const read = safeReadTextFile(file);
    if (!read.ok) continue;
    const hit = findUnterminatedStringLiteral(file, read.content);
    if (!hit) continue;
    const relPath = repoRelative(projectRoot, file);
    result.addCheck(`syntax:${relPath}`, false, { file: relPath, line: hit.line, message: `${hit.message} (line ${hit.line})`, suggestion: 'Escape the apostrophe or quote inside the string literal, or switch quote delimiters' });
  }
}

module.exports = { findUnterminatedStringLiteral, checkTsJsxStringLiterals, scanTsStringsFallback };
