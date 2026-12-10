'use strict';

/**
 * A statement/block tree over MASKED source lines (strings, comments and regex
 * contents blanked, offsets kept: BaseModule._maskedLines). Built for rules
 * that reason about ORDER inside a function: what runs after what, what sits
 * between two statements, which block a statement lives in.
 *
 * Unlike the brace helpers in guarded-catch.js (one try, one catch), this
 * understands callbacks and multi-line calls:
 *   - a `{` after `)`, `=>`, `try`, `else`, `finally`, `catch (e)` or a class
 *     head opens a BLOCK (a child list); any other `{` is an object literal
 *     and stays inside its statement;
 *   - a statement ends at `;`, at a block brace, or at a newline outside
 *     parentheses unless the line obviously continues;
 *   - a block opened inside a call's parentheses (a callback) is a child of
 *     the call's statement head, and the parenthesis depth is restored when
 *     it closes.
 *
 * Nodes: { kind: 'stmt'|'block', m, r, line, endLine, parent, idx, last, items }.
 * `m`/`r` are the masked / raw text of the statement (for a block: its head).
 * `idx` is the preorder position; a block's `last` is its final descendant's.
 */

const CONTINUES_RE = /(?:[=,(+\-*/%&|?:<>.[]|=>)\s*$/;
const LEADING_RE = /^\s*(?:\.|\?\.|\|\||&&|\?|:|\+|-|\*|\/|,|\)|\]|=)/;
const TYPE_ANNOTATION_RE = /\)\s*:\s*[\w$.<>[\]| ,]+$/;

const SPECIAL_RE = /[{}()[\];]/;

function isBlockOpen(buf) {
  const t = buf.trimEnd();
  if (t === '') return true;
  if (/(?:^|[\s;}])(?:try|else|finally|do|catch)$/.test(t)) return true;
  if (/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|namespace)\b/.test(t)) return true;
  if (/\)\s*$/.test(t) || /=>\s*$/.test(t) || TYPE_ANNOTATION_RE.test(t)) return true;
  return false;
}

function nearestBlock(frames) {
  for (let i = frames.length - 1; i >= 0; i -= 1) if (frames[i].node) return frames[i].node;
  return frames[0].node;
}

function buildTree(masked, raw) {
  const root = { kind: 'block', m: '', r: '', line: 0, endLine: masked.length - 1, parent: null, items: [] };
  const frames = [{ node: root, paren: 0, obj: false }];
  let cur = root;
  let paren = 0;
  let buf = { m: '', r: '', start: -1 };
  const flush = (endLine) => {
    if (/[A-Za-z0-9_$]/.test(buf.m)) cur.items.push({ kind: 'stmt', m: buf.m.trim(), r: buf.r.trim(), line: buf.start, endLine, parent: cur });
    buf = { m: '', r: '', start: -1 };
  };
  const add = (ch, rch, ln) => {
    // Leading blanks are dropped: a comment above a statement masks to blanks
    // but its raw text (backticked `CREATE DATABASE` in prose) must not leak in.
    if (buf.start < 0) { if (/\S/.test(ch)) buf.start = ln; else return; }
    buf.m += ch;
    buf.r += rch;
  };
  const addRun = (run, rawRun, ln) => {
    let skip = 0;
    if (buf.start < 0) {
      while (skip < run.length && !/\S/.test(run[skip])) skip += 1;
      if (skip === run.length) return;
      buf.start = ln;
    }
    buf.m += run.slice(skip);
    buf.r += rawRun.slice(skip);
  };
  for (let ln = 0; ln < masked.length; ln += 1) {
    const text = masked[ln] || '';
    const rawLine = raw[ln] || '';
    for (let c = 0; c < text.length; c += 1) {
      const ch = text[c];
      if (ch === '(' || ch === '[') paren += 1;
      else if (ch === ')' || ch === ']') paren = Math.max(0, paren - 1);
      if (ch === '{') {
        if (isBlockOpen(buf.m)) {
          const node = { kind: 'block', m: buf.m.trim(), r: buf.r.trim(), line: buf.start < 0 ? ln : buf.start, parent: cur, items: [] };
          buf = { m: '', r: '', start: -1 };
          cur.items.push(node);
          frames.push({ node, paren, obj: false });
          cur = node;
          paren = 0;
        } else {
          frames.push({ obj: true });
          add(ch, rawLine[c], ln);
        }
        continue;
      }
      if (ch === '}') {
        const top = frames[frames.length - 1];
        if (top.obj) { frames.pop(); add(ch, rawLine[c], ln); continue; }
        if (frames.length > 1) {
          flush(ln);
          cur.endLine = ln;
          paren = frames.pop().paren;
          cur = nearestBlock(frames);
        }
        continue;
      }
      if (ch === ';' && paren === 0) { flush(ln); continue; }
      if (!SPECIAL_RE.test(ch)) {
        // An ordinary run is appended in one piece: a per-character `+=` builds one rope node per
        // char, and the garbage collector's cost on a 800 KB line grew faster than the line (x24 for x8).
        let end = c + 1;
        while (end < text.length && !SPECIAL_RE.test(text[end])) end += 1;
        addRun(text.slice(c, end), rawLine.slice(c, end).padEnd(end - c, ' '), ln);
        c = end - 1;
        continue;
      }
      add(ch, rawLine[c] === undefined ? ' ' : rawLine[c], ln);
    }
    add('\n', '\n', ln);
    const next = (masked[ln + 1] || '').trim();
    const open = frames[frames.length - 1].obj;
    if (paren === 0 && !open && buf.m.trim() && !CONTINUES_RE.test(buf.m.trimEnd()) && !LEADING_RE.test(next) && !/^(?:catch|finally|else)\b/.test(next)) flush(ln);
  }
  flush(masked.length - 1);
  return root;
}

/** Preorder list of every node; assigns `idx` and each block's `last`. */
function flatten(root) {
  // Iterative: a file with thousands of nested braces must not overflow the call stack.
  const flat = [];
  const stack = [{ node: root, next: 0 }];
  root.idx = 0;
  flat.push(root);
  while (stack.length) {
    const top = stack[stack.length - 1];
    const items = top.node.items || [];
    if (top.next < items.length) {
      const child = items[top.next];
      top.next += 1;
      child.idx = flat.length;
      flat.push(child);
      stack.push({ node: child, next: 0 });
    } else {
      top.node.last = flat.length - 1;
      stack.pop();
    }
  }
  return flat;
}

const isAncestor = (anc, node) => { for (let n = node.parent; n; n = n.parent) if (n === anc) return true; return false; };

module.exports = { buildTree, flatten, isAncestor };
