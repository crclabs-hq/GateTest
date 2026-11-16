'use strict';
/**
 * The caller index behind perf:event-cleanup's export test
 * (src/core/listener-lifetime.js `isExternallyReferenced`): does any other
 * file of the project name this export? It fails closed — see
 * createCallerIndex.
 */
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');
const { maskSource } = require('./source-strip');
const { JS_SOURCE_EXTS } = require('./source-extensions');
const { WALK_EXCLUDES, RUNTIME_OUTPUT_DIRS } = require('./walk-excludes');

// The caller index reads every text file; one larger than this is not
// indexed, and its presence makes every export count as referenced.
const CALLER_INDEX_MAX_BYTES = 16 * 1024 * 1024;
// Directories the caller index does not read: WALK_EXCLUDES minus the ones
// whose code still runs (RUNTIME_OUTPUT_DIRS — vendored, built, generated,
// scratch). One definition: src/core/walk-excludes.js.
const CALLER_INDEX_SKIP_DIRS = new Set(WALK_EXCLUDES.filter((d) => !RUNTIME_OUTPUT_DIRS.includes(d)));

/**
 * A file's text, or null when it is binary. A UTF-8 BOM is dropped; a
 * UTF-16 or UTF-32 byte-order mark is decoded (a UTF-16 Razor layout is all
 * NUL bytes to a binary sniff). Without a BOM, a NUL in the first 8 KB means
 * binary.
 */
function decodeText(buf) {
  const b = buf;
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xfe && b[2] === 0 && b[3] === 0) return decodeUtf32(b.subarray(4), true);
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 0xfe && b[3] === 0xff) return decodeUtf32(b.subarray(4), false);
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le');
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, b.length - (b.length % 2))).swap16().toString('utf16le');
  if (b.subarray(0, 8192).includes(0)) return null;
  return (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? b.subarray(3) : b).toString('utf-8');
}

function decodeUtf32(b, littleEndian) {
  let out = '';
  for (let i = 0; i + 3 < b.length; i += 4) {
    const cp = littleEndian ? b.readUInt32LE(i) : b.readUInt32BE(i);
    out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd';
  }
  return out;
}

/**
 * `createCallerIndex({ projectRoot, isTestPath })` → `(name, fromFile) => boolean`: does any non-test text file other than
 * `fromFile` — a script, a component, a template in any language — name
 * `name`? An export another file calls can run again
 * whenever that file wants (django inlines.js re-runs
 * `DateTimeShortcuts.init()` per added row); one only its own file and the
 * test suite name runs when its own file runs it. Files are read lazily,
 * only for names a listener's lifetime actually depends on.
 */
/**
 * Every text file of the project, read the way the caller index reads them
 * — the one walk for "what in this repo could name X?" (perf:event-cleanup's
 * export test and the Python cross-definition proofs share it). Fail
 * closed (review of #6978, rounds 2-3): no list of extensions — every
 * template language calls functions too. A file is binary when its first
 * 8 KB hold a NUL byte, unless it opens with a UTF-16/UTF-32 byte-order
 * mark, which is decoded. The walk ignores the scan's diff and configured
 * paths: a caller in vendor/, built output or a gitignored generated page
 * still runs. Only version-control metadata, installed dependency trees and
 * tool caches are skipped (CALLER_INDEX_SKIP_DIRS). A directory or file
 * that cannot be read, or a file too large to index, sets `blind`: a caller
 * could be hiding, and every consumer must then answer "referenced".
 *
 * @param {string} projectRoot
 * @param {(rel: string) => boolean} [skipFile]  repo-relative path → skip it
 * @param {{ incomplete?: boolean }} [opts]  `incomplete`: the tree itself was declared partial
 *   (src/core/tree-coverage.js), so a caller may sit in a file never fetched: `blind` from the start
 * @returns {{ sources: Array<{file: string, rel: string, text: string}>, blind: boolean }}
 */
function readProjectTexts(projectRoot, skipFile = () => false, opts = {}) {
  const sources = [];
  let blind = Boolean(opts && opts.incomplete);
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { blind = true; return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!CALLER_INDEX_SKIP_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = repoRelative(projectRoot, full).replace(/\\/g, '/');
      if (skipFile(rel)) continue;
      let buf;
      try { buf = fs.readFileSync(full); } catch { blind = true; continue; }
      if (buf.length > CALLER_INDEX_MAX_BYTES) { blind = true; continue; }
      const text = decodeText(buf);
      if (text == null) continue;
      sources.push({ file: full, rel, text });
    }
  };
  walk(projectRoot);
  return { sources, blind };
}

/**
 * `createCallerIndex({ projectRoot, isTestPath })` → `(name, fromFile) => boolean`: does any non-test text file other than
 * `fromFile` — a script, a component, a template in any language — name
 * `name`? An export another file calls can run again
 * whenever that file wants (django inlines.js re-runs
 * `DateTimeShortcuts.init()` per added row); one only its own file and the
 * test suite name runs when its own file runs it. Files are read lazily,
 * only for names a listener's lifetime actually depends on, by
 * `readProjectTexts`; JavaScript is masked so a name in a string or comment
 * of a script is not a caller.
 */
function createCallerIndex({ projectRoot, isTestPath, incomplete = false }) {
  let sources = null;
  let blind = false;
  const answers = new Map();
  const load = () => {
    const read = readProjectTexts(projectRoot, isTestPath, { incomplete });
    blind = read.blind;
    sources = read.sources.map((s) => ({ file: s.file, text: JS_SOURCE_EXTS.includes(path.extname(s.file)) ? maskSource(s.text, s.rel) : s.text }));
  };
  return (name, fromFile) => {
    const key = `${name}\0${fromFile}`;
    if (answers.has(key)) return answers.get(key);
    if (!sources) load();
    const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
    const hit = blind || sources.some((s) => s.file !== fromFile && re.test(s.text));
    answers.set(key, hit);
    return hit;
  };
}

module.exports = { createCallerIndex, readProjectTexts, decodeText };
