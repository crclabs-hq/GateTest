'use strict';
/**
 * syntax:conflict-marker — an unresolved git merge-conflict marker left in a
 * tracked text file (issue 21430, item 6: a union-merged status document kept
 * both sides of five conflicts and a gate read only the first).
 *
 * A marker line starts at column 0: `<<<<<<< label`, `||||||| label` (diff3
 * base) and `=======` (separator, only between an opener and a closer) and
 * `>>>>>>> label`. A lone `=======` is a Markdown setext underline / RST
 * rule and is never a finding. Quiet by evidence on the line itself: inside a
 * Markdown fence, inside a string/template/comment of a source file (the mask
 * blanked the character), a .diff/.patch file, a file made of diff lines, and
 * an unlabelled `<<<<<<<` (ruler art). Indented or quoted text never starts
 * at column 0, so it never matches.
 */
const { maskSource } = require('../core/source-strip');

const OPEN = /^<{7} \S/;
const BASE = /^\|{7}(?: \S.*)?$/;
const SEP = /^={7}$/;
const CLOSE = /^>{7} \S/;
const MASKED_EXT = /\.(?:[cm]?[jt]sx?|py)$/i;
const MD_EXT = /\.(?:md|mdx|markdown)$/i;
const DIFF_EXT = /\.(?:diff|patch)$/i;
const DIFF_LINE = /^(?:[+\- @\\]|diff |index |--- |\+\+\+ )/;
const MAX_BYTES = 2 * 1024 * 1024;

/** Lines that are inside a ``` / ~~~ fence (the fence lines included). */
function fencedLines(lines) {
  const inside = new Array(lines.length).fill(false);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      inside[i] = true;
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && /^\s*$/.test(lines[i].slice(m[0].length))) fence = null;
    } else if (m) {
      fence = m[1];
      inside[i] = true;
    }
  }
  return inside;
}

function looksLikeDiff(lines) {
  const body = lines.filter((l) => l.length > 0);
  return body.length > 0 && body.every((l) => DIFF_LINE.test(l));
}

/** True for a file we cannot read as text (NUL byte early on). */
function isBinary(content) {
  return content.slice(0, 8192).includes('\u0000');
}

/**
 * @param {string} content
 * @param {string} rel repo-relative path (extension decides the quiet rules)
 * @returns {{line:number, kind:string, text:string}[]} 1-based marker lines
 */
function findConflictMarkers(content, rel) {
  if (typeof content !== 'string' || content.length > MAX_BYTES || isBinary(content)) return [];
  if (DIFF_EXT.test(rel) || !content.includes('<<<<<<<')) return [];
  const lines = content.split(/\r?\n/);
  if (looksLikeDiff(lines)) return [];
  const skip = MD_EXT.test(rel) ? fencedLines(lines) : null;
  const masked = MASKED_EXT.test(rel) ? maskSource(content, rel).split(/\r?\n/) : null;
  const live = (i) => !(skip && skip[i]) && !(masked && masked[i] !== undefined && masked[i][0] !== lines[i][0]);
  const found = [];
  let open = -1;
  let pending = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!live(i)) continue;
    if (OPEN.test(l)) {
      if (open >= 0) found.push(...pending);
      open = i;
      pending = [{ line: i + 1, kind: 'open', text: l }];
    } else if (open >= 0 && (BASE.test(l) || SEP.test(l))) {
      pending.push({ line: i + 1, kind: BASE.test(l) ? 'base' : 'separator', text: l });
    } else if (CLOSE.test(l)) {
      if (open >= 0) found.push(...pending);
      found.push({ line: i + 1, kind: 'close', text: l });
      open = -1;
      pending = [];
    }
  }
  found.push(...pending);
  return found.sort((a, b) => a.line - b.line);
}

/**
 * Walk the tracked text files and raise one error per marker line.
 * `mod` is the SyntaxModule (its walker and ignore rules decide the file set).
 */
function checkConflictMarkers(mod, projectRoot, result) {
  const fs = require('fs');
  const { repoRelative } = require('../core/repo-path');
  for (const file of mod._collectFiles(projectRoot, ['*'])) {
    let content;
    try {
      if (fs.statSync(file).size > MAX_BYTES) continue;
      content = fs.readFileSync(file, 'utf-8');
    } catch { continue; }
    const rel = repoRelative(projectRoot, file);
    for (const m of findConflictMarkers(content, rel)) {
      result.addCheck(`syntax:conflict-marker:${rel}:${m.line}`, false, {
        file: rel,
        line: m.line,
        severity: 'error',
        message: `Unresolved merge-conflict marker (${m.kind}): ${m.text.slice(0, 60)}`,
        suggestion: 'Resolve the conflict: keep the intended side and delete every marker line',
      });
    }
  }
}

module.exports = { findConflictMarkers, checkConflictMarkers };
