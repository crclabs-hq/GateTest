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
 * Node module surface (`path.basename = fake`, `os.tmpdir = fake`), a `for (x of ...)` /
 * `for (x in ...)` head that re-binds an existing variable, `Object.assign(x, ...)` /
 * `Object.defineProperty(x, ...)` / `defineProperties` / `setPrototypeOf` with x as the TARGET
 * (first argument), and `++x` / `x++` / `--x` / `x--`. Keyword declarations count once per
 * OCCURRENCE (`let p = a; for (let p of b)` on one line is two); the rest once per line.
 */

const stats = { builds: 0, lineVisits: 0 };
const cache = new WeakMap();

const DECL_KEYWORD_RE = /\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g;
const DESTRUCTURE_RE = /[{[]([^}\]]*)[}\]]\s*=(?![=>])/g;
const ASSIGN_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\|\||&&|\?\?|\*\*|[-+*/%|&^])?=(?![=>])/g;
const FOR_HEAD_RE = /\bfor\s*(?:await\s*)?\(\s*([A-Za-z_$][\w$]*)\s+(?:of|in)\b/g;
const OBJECT_PATCH_RE = /\bObject\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
const UPDATE_RE = /(?:\+\+|--)\s*([A-Za-z_$][\w$]*)|(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\+\+|--)/g;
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
    // Keyword declarations count once per occurrence; an assignment that IS a declaration's own `=` is not a second one.
    const declared = new Set();
    DECL_KEYWORD_RE.lastIndex = 0;
    let d;
    while ((d = DECL_KEYWORD_RE.exec(line)) !== null) {
      count.set(d[1], (count.get(d[1]) || 0) + 1);
      declared.add(d.index + d[0].length - d[1].length);
    }
    ASSIGN_RE.lastIndex = 0;
    let a;
    while ((a = ASSIGN_RE.exec(line)) !== null) if (!declared.has(a.index)) names.add(a[1]);
    addAll(DESTRUCTURE_RE, line, names, 1, true);
    addAll(MEMBER_PATCH_RE, line, names);
    addAll(FOR_HEAD_RE, line, names);
    addAll(OBJECT_PATCH_RE, line, names);
    UPDATE_RE.lastIndex = 0;
    let u;
    while ((u = UPDATE_RE.exec(line)) !== null) names.add(u[1] || u[2]);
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
