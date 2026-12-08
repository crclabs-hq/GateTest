'use strict';

/**
 * Canonical iterative, stack-safe, cycle-safe ESTree AST walker
 * (`src/core/ast-walk.js`).
 *
 * Preserves exact left-to-right DFS pre-order without call-stack recursion so
 * deeply nested ASTs (15k+ levels) never throw RangeError. Defaults to
 * unbounded traversal (`DEFAULT_MAX_NODES = Infinity`) so large valid files
 * are never silently truncated; callers opting into a finite `maxNodes` cap
 * can supply `onTruncate` to handle truncation honestly.
 */

const DEFAULT_MAX_NODES = Infinity;
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const SKIP_KEYS = new Set(['loc', 'range', 'start', 'end', 'parent']);

function normalizeOpts(opts, isRootArg) {
  if (typeof opts === 'boolean') {
    return { skipNestedFns: opts, isRoot: isRootArg !== false, maxNodes: DEFAULT_MAX_NODES, dedupe: true, seen: null, pruneOnFalse: true, onTruncate: null };
  }
  if (opts instanceof WeakSet) {
    return { skipNestedFns: false, isRoot: true, maxNodes: DEFAULT_MAX_NODES, dedupe: true, seen: opts, pruneOnFalse: true, onTruncate: null };
  }
  const o = opts && typeof opts === 'object' ? opts : {};
  const maxNodes = o.maxNodes === Infinity || (Number.isFinite(o.maxNodes) && o.maxNodes >= 0) ? o.maxNodes : DEFAULT_MAX_NODES;
  return {
    skipNestedFns: Boolean(o.skipNestedFns),
    isRoot: o.isRoot !== false,
    maxNodes,
    dedupe: o.dedupe !== false,
    seen: o.seen instanceof WeakSet ? o.seen : null,
    pruneOnFalse: o.pruneOnFalse !== false,
    onTruncate: typeof o.onTruncate === 'function' ? o.onTruncate : null,
  };
}

function traverseAst(root, visitor, opts, isRootArg, stopOnTrue) {
  if (!root || typeof root !== 'object' || typeof visitor !== 'function') return false;
  const { skipNestedFns, isRoot, maxNodes, dedupe, seen: externalSeen, pruneOnFalse, onTruncate } = normalizeOpts(opts, isRootArg);
  const seen = dedupe ? (externalSeen || new WeakSet()) : null;
  const stack = [root];
  let atRoot = isRoot;
  let visited = 0;

  while (stack.length > 0) {
    const node = stack.pop();
    const isAtRoot = atRoot;
    atRoot = false;
    if (!node || typeof node !== 'object') continue;
    if (!isAtRoot && skipNestedFns && FN_TYPES.has(node.type)) continue;
    if (seen && seen.has(node)) continue;
    if (typeof node.type === 'string') {
      if (visited >= maxNodes) {
        if (onTruncate) onTruncate({ visited, maxNodes });
        return false;
      }
      if (seen) seen.add(node);
      visited += 1;
      const res = visitor(node);
      if (stopOnTrue) {
        if (res === true) return true;
      } else if (pruneOnFalse && res === false) {
        continue;
      }
    } else if (seen) {
      seen.add(node);
    }
    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (SKIP_KEYS.has(key)) continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let j = val.length - 1; j >= 0; j -= 1) {
          const item = val[j];
          if (item && typeof item === 'object' && typeof item.type === 'string') stack.push(item);
        }
      } else if (val && typeof val === 'object' && typeof val.type === 'string') {
        stack.push(val);
      }
    }
  }
  return false;
}

function walkAst(root, visitor, opts, isRoot) {
  traverseAst(root, visitor, opts, isRoot, false);
}

function walkAstSome(root, predicate, opts, isRoot) {
  return traverseAst(root, predicate, opts, isRoot, true);
}

module.exports = { DEFAULT_MAX_NODES, FN_TYPES, SKIP_KEYS, walkAst, walkAstSome };
