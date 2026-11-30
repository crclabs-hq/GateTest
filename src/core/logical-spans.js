'use strict';
/**
 * The logical line a physical line belongs to. A reporter that parses a
 * container (a Dockerfile instruction, a YAML node, a Terraform block, a shell
 * command) puts its finding on the container's first line; what it found can
 * sit on any line of it. Every answer is precomputed in one pass: O(1) a lookup.
 */

const DATA_FILE_RE = /\.(?:ya?ml|json[c5]?|tf|tfvars|hcl|tpl|gotmpl|toml|ini|cfg|conf|properties|xml)$|(?:^|\/)\.env[^/]*$/i;
const DOCKERFILE_RE = /(?:^|\/)[^/]*(?:dockerfile|containerfile)[^/]*$/i;
const HEREDOC_RE = /<<[-~]?\s*\\?(["']?)([A-Za-z_]\w*)\1/g;
const OPEN_ENDED_RE = /[=([+?|&`]$/; // a code line whose statement goes on below
const TEMPLATE_ONLY_RE = /^\s*\{\{.*\}\}\s*$/; // a Helm directive: no node of its own

function indentOf(line) {
  return line.length - line.trimStart().length;
}

/** groupEnd[i] for intervals [i, end[i]] that chain: [1,3] and [3,5] are one group. */
function chain(end) {
  const first = [];
  const last = new Array(end.length);
  let start = 0;
  let reach = 0;
  for (let i = 0; i < end.length; i += 1) {
    if (i > reach) { start = i; reach = i; }
    first[i] = start;
    if (end[i] > reach) reach = end[i];
    last[start] = reach;
  }
  return { first, last: first.map((s) => last[s]) };
}

/** Continuations, here-documents and triple-quoted strings: whoever is inside shares the whole of it. */
function groupEnds(lines, docker) {
  const end = lines.map((_, i) => i);
  const where = new Map(); // trimmed text -> its line numbers, ascending
  lines.forEach((l, i) => { const t = l.trim(); if (/^[A-Za-z_]\w*$/.test(t)) { if (!where.has(t)) where.set(t, []); where.get(t).push(i); } });
  let quoted = null; // { mark, at }
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trimEnd();
    const goesOn = t.endsWith('\\') || (docker && t.endsWith('`'));
    if (goesOn) {
      let n = i + 1;
      while (n < lines.length - 1 && /^\s*(?:#.*)?$/.test(lines[n])) n += 1; // comments and blanks inside a continuation
      end[i] = Math.min(n, lines.length - 1);
    }
    for (const m of t.matchAll(HEREDOC_RE)) {
      const at = where.get(m[2]);
      const next = at && at[lowerBound(at, i + 1)];
      if (next !== undefined) end[i] = Math.max(end[i], next);
    }
    for (const mark of t.match(/"""|'''/g) || []) {
      if (!quoted) quoted = { mark, at: i };
      else if (quoted.mark === mark) { end[quoted.at] = Math.max(end[quoted.at], i); quoted = null; }
    }
  }
  return chain(end);
}

function lowerBound(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < value) lo = mid + 1; else hi = mid; }
  return lo;
}

/** Last line of the more-indented block below each line (and a YAML key's list at its own indent). */
function indentEnds(lines) {
  const end = lines.map((_, i) => i);
  const open = []; // { indent, at, key }
  let lastText = -1;
  const closeDownTo = (indent, dash) => {
    while (open.length) {
      const top = open[open.length - 1];
      if (top.indent < indent || (dash && top.key && top.indent === indent)) break;
      end[top.at] = lastText;
      open.pop();
    }
  };
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim() || TEMPLATE_ONLY_RE.test(lines[i])) continue;
    const indent = indentOf(lines[i]);
    closeDownTo(indent, /^\s*-(?:\s|$)/.test(lines[i]));
    open.push({ indent, at: i, key: /:\s*$/.test(lines[i]) });
    lastText = i;
  }
  closeDownTo(-1, false);
  return end;
}

/** Last line of the bracket each line leaves open. Quotes are closed at the line end. */
function bracketEnds(lines) {
  const end = lines.map((_, i) => i);
  const open = [];
  lines.forEach((line, i) => {
    let quote = '';
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (quote) { if (ch === '\\') c += 1; else if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{' || ch === '[' || ch === '(') open.push(i);
      else if ((ch === '}' || ch === ']' || ch === ')') && open.length) { const at = open.pop(); end[at] = Math.max(end[at], i); }
    }
  });
  return end;
}

/**
 * @param {string[]} lines @param {string} rel - the file, `/`-separated
 * @returns {(i: number) => [number, number]} first and last 0-based line of the logical line at 0-based `i`
 */
function logicalSpans(lines, rel) {
  const data = DATA_FILE_RE.test(rel);
  const groups = groupEnds(lines, DOCKERFILE_RE.test(rel));
  const indents = indentEnds(lines);
  const brackets = data ? bracketEnds(lines) : null;
  return (i) => {
    let end = groups.last[i];
    if (data || OPEN_ENDED_RE.test(lines[i].trimEnd().slice(-1))) end = Math.max(end, indents[i]);
    if (brackets) end = Math.max(end, brackets[i]);
    return [groups.first[i], groups.last[end]];
  };
}

module.exports = { logicalSpans };
