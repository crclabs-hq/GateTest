/**
 * Duplicate Code Detector — finds copy-pasted blocks that should be extracted.
 *
 * Copy-pasted code is a debt multiplier: every bug must be fixed N times,
 * every security patch applied N times. This module finds blocks of 6+
 * identical (or near-identical) lines appearing in two or more files.
 *
 * Algorithm:
 *   1. Normalise each line (strip leading whitespace, collapse strings to
 *      placeholders) to reduce noise from variable renames.
 *   2. Use a rolling hash (Rabin-Karp style) over windows of 6+ lines.
 *   3. Pass 1: keep a hash and line per window (typed arrays) and note which
 *      hashes appear in a second file. Pass 2: build locations for those only.
 *   4. Flag any hash appearing in 2+ distinct files.
 *
 * Exclusions: test files, generated files (*.gen.*, *.d.ts), lock files,
 * build output, vendored code.
 *
 * Fix: AI extracts the duplicated block into a shared utility.
 */

'use strict';

const fs   = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { makeAutoFix } = require('../core/ai-fix-engine');

const WINDOW_SIZE    = 6;    // minimum duplicate block lines
const MAX_DUPES_REPORT = 10; // cap reported duplicates to avoid noise

// ─── normalisation ─────────────────────────────────────────────────────────

function normaliseLine(line) {
  return line
    .trim()
    // Collapse string literals
    .replace(/'[^']*'/g, "'__STR__'")
    .replace(/"[^"]*"/g, '"__STR__"')
    .replace(/`[^`]*`/g, '`__STR__`')
    // Collapse numbers
    .replace(/\b\d+(\.\d+)?\b/g, '__NUM__')
    // Remove comments
    .replace(/\/\/.*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim();
}

// Directories by SEGMENT and test trees by base-module's TEST_PATH_RE —
// `lower.includes('test')` skipped src/latest/ and attestation.js from
// duplicate detection, and `'dist/'` matched mydist/ (Move 10, 2026-09-05).
const SKIP_DIR_RE = /(?:^|\/)(?:node_modules|\.next|dist|build|vendor|coverage|migrations)(?:\/|$)/;
const GENERATED_RE = /\.d\.ts$|\.(?:gen|generated|min)\.|\.lock$/;

function shouldSkipFile(rel) {
  const lower = rel.toLowerCase();
  return SKIP_DIR_RE.test(lower) || GENERATED_RE.test(lower) || BaseModule.TEST_PATH_RE.test(lower);
}

// Simple rolling hash: FNV-1a over the normalised window
function hashWindow(lines) {
  let hash = 0x811c9dc5;
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) {
      hash ^= line.charCodeAt(i);
      hash = (hash * 0x01000193) >>> 0;
    }
    hash ^= 0x0a; // newline separator
  }
  return hash >>> 0;
}

// ─── module ────────────────────────────────────────────────────────────────

class DuplicateCode extends BaseModule {
  constructor() {
    super('duplicateCode', 'Duplicate Code Detector — finds copy-pasted blocks that should be extracted into utilities');
    // Opt out of incremental: compares blocks ACROSS files, so scanning
    // only the changed file would miss duplicates in unchanged ones.
    // Cross-file invariant — always full set.
    this._respectsIncremental = false;
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const extensions  = ['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.py', '.rb', '.go'];
    const files       = this._collectFiles(projectRoot, extensions);

    // Pass 1 keeps two numbers per qualifying window (its hash and line, typed arrays per file) and, per
    // hash, only the first file it was seen in: a location object is built only for a hash that is seen
    // in a second file (about 1% of windows on a 3,800-file repository; the rest held 270 MB).
    const perFile = [];            // [{ file, rel, hashes: Uint32Array, lines: Uint32Array }]
    const firstFile = new Map();   // hash -> index in perFile of the first file it appeared in
    const cross = new Set();       // hashes seen in two or more distinct files
    const CODE_LINE_RE = /\b(?:if|else|for|while|switch|return|function|def|class|import|export|const|let|var|await|async|try|catch|throw|new)\b|=>|(?<![\w$])[A-Za-z_$][\w$]*\s*\(/;

    for (const file of files) {
      const rel = repoRelative(projectRoot, file);
      if (shouldSkipFile(rel)) continue;

      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }

      const normLines = content.split(/\r?\n/).map(normaliseLine);
      if (normLines.length < WINDOW_SIZE) continue;

      const hs = []; const ls = [];
      const idx = perFile.length;
      for (let i = 0; i <= normLines.length - WINDOW_SIZE; i++) {
        const window = normLines.slice(i, i + WINDOW_SIZE);
        const meaningful = window.filter(l => l.length > 3).length;
        if (meaningful < WINDOW_SIZE * 0.6) continue;
        if (new Set(window).size < 3) continue;
        if (window.filter(l => CODE_LINE_RE.test(l)).length < 2) continue;
        const hash = hashWindow(window);
        hs.push(hash); ls.push(i + 1);
        const first = firstFile.get(hash);
        if (first === undefined) firstFile.set(hash, idx);
        else if (first !== idx) cross.add(hash);
      }
      if (hs.length) perFile.push({ file, rel, hashes: Uint32Array.from(hs), lines: Uint32Array.from(ls) });
    }
    firstFile.clear();

    // Pass 2: the location lists, in file then line order, for cross-file hashes only (same overlap rule).
    const hashMap = new Map();
    for (const { file, rel, hashes, lines } of perFile) {
      for (let k = 0; k < hashes.length; k++) {
        const hash = hashes[k];
        if (!cross.has(hash)) continue;
        const startLine = lines[k];
        if (!hashMap.has(hash)) hashMap.set(hash, []);
        const locs = hashMap.get(hash);
        // Known quirk kept for byte-identical output: `l.file` is absolute and `rel` relative, so this
        // is never true (follow-up: compare l.relFile, which changes what is reported).
        const alreadyHere = locs.some(l => l.file === rel && Math.abs(l.startLine - startLine) < WINDOW_SIZE);
        if (!alreadyHere) locs.push({ file, relFile: rel, startLine, endLine: startLine + WINDOW_SIZE - 1 });
      }
    }

    // Collect cross-file duplicates
    const crossFileDupes = [];
    for (const [, locs] of hashMap) {
      const distinctFiles = new Set(locs.map(l => l.relFile));
      if (distinctFiles.size >= 2) {
        crossFileDupes.push(locs);
      }
    }

    // Coalesce overlapping groups. A 20-line duplicated region matches at
    // every window offset, so it used to surface as ~14 separate findings —
    // one per offset (2026-08-18 audit residue). Groups over the same file
    // set whose ranges overlap are ONE duplicated region: keep the first,
    // extend its endLine.
    crossFileDupes.sort((a, b) =>
      a[0].relFile.localeCompare(b[0].relFile) || (a[0].startLine - b[0].startLine));
    const coalesced = [];
    for (const locs of crossFileDupes) {
      const sig = [...new Set(locs.map(l => l.relFile))].sort().join('|');
      const prev = coalesced.find(g =>
        g.sig === sig &&
        locs.every(l => g.locs.some(gl =>
          gl.relFile === l.relFile &&
          l.startLine <= gl.endLine + 1 &&
          l.endLine >= gl.startLine - 1)));
      if (prev) {
        for (const l of locs) {
          const gl = prev.locs.find(x =>
            x.relFile === l.relFile &&
            l.startLine <= x.endLine + 1 && l.endLine >= x.startLine - 1);
          if (gl) gl.endLine = Math.max(gl.endLine, l.endLine);
        }
        continue;
      }
      coalesced.push({ sig, locs });
    }
    crossFileDupes.length = 0;
    crossFileDupes.push(...coalesced.map(g => g.locs));

    if (crossFileDupes.length === 0) {
      result.addCheck('duplicate-code:clean', true, {
        severity: 'info',
        message: `No duplicate code blocks (${WINDOW_SIZE}+ lines) found across source files`,
      });
      return;
    }

    const reported = crossFileDupes.slice(0, MAX_DUPES_REPORT);
    for (const locs of reported) {
      const fileList = [...new Set(locs.map(l => `${l.relFile}:${l.startLine}`))].join(', ');
      const primaryLoc = locs[0];

      result.addCheck(`duplicate-code:${primaryLoc.relFile}:${primaryLoc.startLine}`, false, {
        severity: 'warning',
        message: `${WINDOW_SIZE}+ line block duplicated in ${new Set(locs.map(l => l.relFile)).size} files: ${fileList}`,
        file: primaryLoc.relFile,
        line: primaryLoc.startLine,
        fix: `Extract this block into a shared utility function. Locations: ${fileList}`,
        autoFix: makeAutoFix(
          primaryLoc.file,
          'duplicate-code',
          `This block is duplicated in ${new Set(locs.map(l => l.relFile)).size} files: ${fileList}`,
          primaryLoc.startLine,
          `Extract lines ${primaryLoc.startLine}-${primaryLoc.endLine} into a shared utility function and update all ${locs.length} call sites`
        ),
      });
    }

    if (crossFileDupes.length > MAX_DUPES_REPORT) {
      result.addCheck('duplicate-code:truncated', true, {
        severity: 'info',
        message: `${crossFileDupes.length - MAX_DUPES_REPORT} more duplicate blocks found — showing first ${MAX_DUPES_REPORT}`,
      });
    }
  }
}

module.exports = DuplicateCode;
