'use strict';
/**
 * ONE pass over a file's masked lines builds an index of every name it declares
 * or assigns (and where each `const X = ...` initialiser starts). Everything that
 * asks "is X declared exactly once / never reassigned?" (the Node `path` binding,
 * the proven-constant prefix rule) answers from this index, so a file with N
 * sinks costs one scan, not N. Cached per masked-lines array (so per file and per
 * scan run, never process-global); every RegExp is built once at module load.
 *
 * A name counts once per LINE that declares or assigns it: `const`, `let`, `var`,
 * `function`, `class`, destructuring (object and array, declaration or
 * assignment), function / arrow / method parameters, imports, plain and compound
 * assignment (`=`, `+=`, `||=`, `&&=`, `??=`, ...), and a member patch of the
 * Node module surface (`path.basename = fake`, `os.tmpdir = fake`).
 */

const stats = { builds: 0, lineVisits: 0 };
const cache = new WeakMap();

const DECL_KEYWORD_RE = /\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g;
const DESTRUCTURE_RE = /[{[]([^}\]]*)[}\]]\s*=(?![=>])/g;
const ASSIGN_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\|\||&&|\?\?|\*\*|[-+*/%|&^])?=(?![=>])/g;
const MEMBER_PATCH_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(?:basename|join|resolve|posix|win32|tmpdir|cwd|dirname)\s*=(?![=>])/g;
const FUNCTION_PARAMS_RE = /\bfunction\b[^(]*\(([^)]*)\)/g;
const ARROW_PARAMS_RE = /\(([^()]*)\)\s*=>/g;
const ARROW_SINGLE_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g;
const METHOD_PARAMS_RE = /^\s*(?:(?:async|static|get|set)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|function\b|return\b)[A-Za-z_$][\w$]*\s*\(([^()]*)\)\s*\{/;
const IMPORT_DEFAULT_RE = /\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)/g;
const IMPORT_NAMED_RE = /\bimport\s*\{([^}]*)\}/g;
const CONST_INIT_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
const IDENTIFIER_RE = /[A-Za-z_$][\w$]*/g;

/** Identifiers bound by a parameter / destructuring list: `a, { b: c, d = 1 }, ...rest`. */
function namesIn(list) {
  const out = [];
  for (const part of list.split(',')) {
    const bound = part.replace(/=[\s\S]*$/, '').split(':').pop();
    for (const id of bound.match(IDENTIFIER_RE) || []) out.push(id);
  }
  return out;
}

function addAll(re, text, into, group = 1, list = false) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (list) for (const n of namesIn(m[group])) into.add(n);
    else into.add(m[group]);
  }
}

function build(masked) {
  stats.builds++;
  const count = new Map();
  const constInit = new Map();
  for (let j = 0; j < masked.length; j++) {
    const line = masked[j] || '';
    stats.lineVisits++;
    if (!line) continue;
    const names = new Set();
    addAll(DECL_KEYWORD_RE, line, names);
    addAll(DESTRUCTURE_RE, line, names, 1, true);
    addAll(ASSIGN_RE, line, names);
    addAll(MEMBER_PATCH_RE, line, names);
    addAll(FUNCTION_PARAMS_RE, line, names, 1, true);
    addAll(ARROW_PARAMS_RE, line, names, 1, true);
    addAll(ARROW_SINGLE_RE, line, names);
    addAll(IMPORT_DEFAULT_RE, line, names);
    addAll(IMPORT_NAMED_RE, line, names, 1, true);
    const method = METHOD_PARAMS_RE.exec(line);
    if (method) for (const n of namesIn(method[1])) names.add(n);
    for (const n of names) count.set(n, (count.get(n) || 0) + 1);
    CONST_INIT_RE.lastIndex = 0;
    let c;
    while ((c = CONST_INIT_RE.exec(line)) !== null) if (!constInit.has(c[1])) constInit.set(c[1], { line: j, offset: c.index + c[0].length });
  }
  return { count, constInit };
}

/** The per-file index (built once per masked-lines array). */
function fileIndex(masked) {
  let index = cache.get(masked);
  if (!index) { index = build(masked); cache.set(masked, index); }
  return index;
}

/** How many lines declare or assign `name`. */
function declarationCount(masked, name) {
  return fileIndex(masked).count.get(name) || 0;
}

module.exports = { fileIndex, declarationCount, indexStats: stats };
