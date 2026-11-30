'use strict';
// Local reusable-workflow calls (`uses: ./.github/workflows/x.yml`) and the
// `with:` values each caller passes, read without guessing.

const LOCAL_WORKFLOW_USES_RE = /^\s*(?:-\s*)?uses\s*:\s*(['"]?)\.\/(\.(?:github|gluecron|merjax)\/workflows\/[\w.-]+?\.ya?ml)\1\s*(?:#.*)?$/; // retired-ok: the compatibility workflow directory names
const indentOf = (l) => l.match(/^(\s*)/)[1].length;
// A `with:` entry the strict reader accepts: bare key, value on the same line,
// no anchor, alias, tag, flow collection or block scalar.
const WITH_ENTRY_RE = /^([\w-]+)\s*:\s+(?!["'|>&*!{[])(\S.*?)\s*$|^([\w-]+)\s*:\s+(?:"([^"\\]*)"|'([^'\\]*)')\s*$/;

/**
 * Every local `uses: ./.github/workflows/<name>` in a file with the `with:`
 * values it passes. A caller whose `with:` this reader cannot take key by key
 * (flow mapping, quoted key, block scalar, anchor, nested line) is `opaque`:
 * every input of its callee is then untrusted. It never guesses.
 */
function localCallsIn(lines) {
  const calls = [];
  lines.forEach((line, idx) => {
    const m = LOCAL_WORKFLOW_USES_RE.exec(line);
    if (!m) return;
    const base = indentOf(line);
    let start = idx;
    while (start > 0 && (!lines[start - 1].trim() || indentOf(lines[start - 1]) >= base)) start -= 1;
    let end = idx;
    while (end + 1 < lines.length && (!lines[end + 1].trim() || indentOf(lines[end + 1]) >= base)) end += 1;
    const withValues = new Map();
    let opaque = false;
    let inWith = false;
    let entryIndent = -1;
    for (let j = start; j <= end && !opaque; j += 1) {
      const l = lines[j].replace(/(^|\s)#.*$/, '');
      if (!l.trim()) continue;
      const ind = indentOf(l);
      const t = l.trim();
      if (ind === base) {
        inWith = false;
        if (/^["']?with["']?\s*:/.test(t)) {
          if (/^with\s*:\s*$/.test(t)) { inWith = true; entryIndent = -1; } else opaque = true;
        } else if (/^<<\s*:/.test(t)) opaque = true;
        continue;
      }
      if (!inWith) continue;
      if (entryIndent < 0) entryIndent = ind;
      const e = ind === entryIndent ? WITH_ENTRY_RE.exec(t) : null;
      if (!e) { opaque = true; break; }
      withValues.set(e[1] || e[3], e[2] !== undefined ? e[2] : (e[4] !== undefined ? e[4] : e[5]));
    }
    calls.push({ target: m[2], withValues, opaque });
  });
  return calls;
}

module.exports = { LOCAL_WORKFLOW_USES_RE, localCallsIn };
