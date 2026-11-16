'use strict';
/**
 * Rule 8, multiple-h1. One page has one heading, but a FILE holds many
 * components and a component holds branches that never render together. So the
 * h1s are counted per top-level statement (a component, a route handler), and
 * two of them are one heading when something between them proves they are
 * exclusive: the arms of one ternary, separate returns, or sibling
 * `<Show>` / `<Match>` branches.
 */

const H1_RE = /<h1(?=[\s>/])/g;
const BRANCH_TAG_RE = /<(\/?)(Show|Match)(?=[\s>/])([^<>]*(?:=>[^<>]*)?)/g;
const STATEMENT_START_RE = /^[^\s})\].,?:]/;

/** Offsets at which a top-level statement starts: column 0 of a line, brackets all closed. */
function statementStarts(masked) {
  const starts = [0];
  let depth = 0;
  let lineStart = true;
  for (let i = 0; i < masked.length; i += 1) {
    const c = masked[i];
    if (lineStart && depth === 0 && i > 0 && STATEMENT_START_RE.test(masked.slice(i, i + 2)) && !/^else\b/.test(masked.slice(i, i + 5))) starts.push(i);
    lineStart = c === '\n';
    if ('({['.includes(c)) depth += 1;
    else if (')}]'.includes(c)) depth = Math.max(0, depth - 1);
  }
  return starts;
}

/** The chain of enclosing `<Show>` / `<Match>` opens at `offset`, outermost first: their offsets. */
function branchChain(masked, from, offset) {
  const chain = [];
  BRANCH_TAG_RE.lastIndex = from;
  for (let m = BRANCH_TAG_RE.exec(masked); m && m.index < offset; m = BRANCH_TAG_RE.exec(masked)) {
    if (m[1] === '/') chain.pop();
    else if (!m[0].trimEnd().endsWith('/')) chain.push(m.index);
  }
  return chain;
}

// The first place two chains differ is two branch elements under one parent: siblings, only one is shown.
function siblingBranches(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) return true;
  return false;
}

function exclusive(masked, prev, next, chains) {
  const between = masked.slice(prev, next);
  // `cond ? <h1>..</h1> : <h1>..</h1>` is one heading at a time.
  if (/<\/h1\s*>\s*\)?\s*:\s*\(?\s*$/.test(between) && /\?\s*\(?\s*$/.test(masked.slice(0, prev))) return true;
  // `if (x) return <h1/>; return <h1/>` renders one heading at a time too.
  return /\breturn\b/.test(between) || siblingBranches(chains.get(prev), chains.get(next));
}

/** `segmented`: the file is script with components (.jsx/.tsx); markup files are one page. */
function scanMultipleH1(masked, segmented = false) {
  const at = [...masked.matchAll(H1_RE)].map((m) => m.index);
  if (at.length < 2) return [];
  const starts = segmented ? statementStarts(masked) : [0];
  const chains = new Map();
  const segment = (offset) => { let s = 0; for (const st of starts) { if (st > offset) break; s = st; } return s; };
  for (const offset of at) chains.set(offset, branchChain(masked, segment(offset), offset));
  for (let i = 1; i < at.length; i += 1) {
    const earlier = at.slice(0, i).filter((p) => segment(p) === segment(at[i]));
    if (earlier.every((p) => exclusive(masked, p, at[i], chains))) continue;
    return [{
      rule: 'multiple-h1',
      offset: at[i],
      severity: 'warning',
      message: 'More than one <h1> in this component; if the two are mutually exclusive branches, mark the second {/* no-slop-ok */}',
      fix: 'Keep one <h1> per page and demote the others to <h2>.',
    }];
  }
  return [];
}

module.exports = { scanMultipleH1 };
