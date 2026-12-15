'use strict';

/**
 * Bounded O(N) ESTree parser and source-offset helpers for `auth-guard-replacement.js`.
 *
 * Uses a per-instance `WeakMap` over `loadAcorn()` (respecting hook resets in tests)
 * with O(1) `declareName` override to avoid Acorn's O(N^2) `scope.lexical.indexOf`
 * on large declaration blocks, executes inside `runBounded` with wall-clock timeout,
 * catches `RangeError` and all parse errors cleanly, and falls back to `parseEnvSource`
 * for TypeScript/JSX.
 */

const { walkAst } = require('./ast-walk');
const { loadAcorn } = require('./js-parser-loader');
const { parseEnvSource, runBounded, PARSE_BUDGET_MS } = require('./env-exfil-parse');

const BASE_ACORN_OPTS = {
  ecmaVersion: 'latest',
  allowHashBang: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
};

const linearParserCache = new WeakMap();

function getLinearAcorn() {
  const acorn = loadAcorn();
  if (!acorn) return null;
  if (!acorn.Parser || typeof acorn.Parser.extend !== 'function') return acorn;
  let cached = linearParserCache.get(acorn);
  if (!cached) {
    // Acorn's default declareName scans scope.lexical via Array.indexOf (O(N^2) on
    // large blocks of let/const bindings); static guard analysis counts declarations
    // in an O(1) Map instead, so override it to keep parsing strictly O(N).
    cached = acorn.Parser.extend((Parser) => class extends Parser {
      declareName() { /* O(1) bypass for Acorn's O(N) lexical Array.indexOf */ }
      checkLocalExport() { /* local export resolution is not needed for guard analysis */ }
    });
    linearParserCache.set(acorn, cached);
  }
  return cached;
}

/**
 * Parse JS/TS source under a strict wall-clock budget, catching SyntaxError,
 * RangeError, and parser errors without throwing. Returns
 * `{ ok: true, program, transpiled }` or `{ ok: false, reason }`.
 */
function parseGuardAst(text, opts = {}) {
  if (typeof text !== 'string') return { ok: false, reason: 'invalid_source' };
  const budgetMs = opts.budgetMs !== undefined ? opts.budgetMs : PARSE_BUDGET_MS;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return { ok: false, reason: 'parse_timeout' };
  const deadline = Date.now() + budgetMs;
  const parser = getLinearAcorn();
  if (parser) {
    const parseOpts = { ...BASE_ACORN_OPTS, locations: Boolean(opts.needLocations) };
    for (const sourceType of ['module', 'script']) {
      try {
        const res = runBounded(() => parser.parse(text, { ...parseOpts, sourceType }), deadline - Date.now());
        if (res.timedOut) return { ok: false, reason: 'parse_timeout' };
        if (res.value) return { ok: true, program: res.value, transpiled: false };
      } catch (err) {
        if (err instanceof SyntaxError) continue;
        if (err instanceof RangeError) return { ok: false, reason: 'too_deep' };
        return { ok: false, reason: 'parse_error' };
      }
    }
  }
  try {
    const fallback = parseEnvSource(text, { budgetMs: Math.max(1, deadline - Date.now()) });
    if (fallback.ok) return { ok: true, program: fallback.program, transpiled: true };
    return { ok: false, reason: fallback.reason || 'parse_error' };
  } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'too_deep' };
    return { ok: false, reason: 'parse_error' };
  }
}

function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function nodeRangeInSource(node, source, transpiled, lineStarts) {
  if (!node || !node.consequent) return null;
  if (!transpiled && typeof node.start === 'number' && typeof node.consequent.end === 'number') {
    return [node.start, node.consequent.end];
  }
  const sLoc = node.loc && node.loc.start;
  const eLoc = node.consequent.loc && node.consequent.loc.end;
  if (!sLoc || !eLoc) return null;
  const sBase = lineStarts[sLoc.line - 1];
  const eBase = lineStarts[eLoc.line - 1];
  if (sBase === undefined || eBase === undefined) return null;
  const start = Math.max(0, Math.min(source.length, sBase + sLoc.column));
  const end = Math.max(start, Math.min(source.length, eBase + eLoc.column));
  return end > start ? [start, end] : null;
}

/**
 * Blank every statically dead `if (...) <consequent>` in `source` (including nested
 * dead `else if` alternates and TypeScript remapped locations), preserving newlines.
 */
function blankDeadIfsInSource(source, parsed, deadSet, isDeadExprAst) {
  const nodes = [];
  const collect = (root) => {
    walkAst(root, (node) => {
      if (node.type === 'IfStatement' && isDeadExprAst(node.test, deadSet)) {
        nodes.push(node);
        if (node.alternate) collect(node.alternate);
        return false;
      }
      return true;
    }, { dedupe: false });
  };
  collect(parsed.program);
  if (nodes.length === 0) return source;
  const lineStarts = parsed.transpiled ? buildLineStarts(source) : null;
  const ranges = [];
  for (const node of nodes) {
    const r = nodeRangeInSource(node, source, parsed.transpiled, lineStarts);
    if (r) ranges.push(r);
  }
  if (ranges.length === 0) return source;
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  let pos = 0;
  for (const [start, end] of ranges) {
    if (start < pos) continue;
    out.push(source.slice(pos, start), source.slice(start, end).replace(/[^\n\r]/g, ' '));
    pos = end;
  }
  out.push(source.slice(pos));
  return out.join('');
}

module.exports = { parseGuardAst, blankDeadIfsInSource };
