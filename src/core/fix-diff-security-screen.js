'use strict';

/**
 * Core multi-module fix-diff security screen (GT-F.290 / GT-F.304).
 *
 * Screens candidate fix diffs with GateTest's own security modules
 * (`injection`, `authBypass`, `ssrf`, `security`) plus a fail-closed ESTree
 * AST sink guard (`acorn`). Pre-existing findings in `originalContent` are
 * baseline-subtracted so only newly introduced risks block; invalid input,
 * parse errors, timeouts, or module failures fail closed as `NOT_CHECKED`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const acorn = require('acorn');
const { TestResult } = require('./runner');
const { ruleIdentity } = require('./rule-identity');
const CrossFileTaintModule = require('../modules/cross-file-taint');
const AuthBypassModule = require('../modules/auth-bypass');
const SsrfModule = require('../modules/ssrf');
const SecurityModule = require('../modules/security');

const SCREEN_MODULE_IDS = Object.freeze(['injection', 'authBypass', 'ssrf', 'security']);
const ENGINE_MODULES = Object.freeze([
  Object.freeze({ id: 'injection', Module: CrossFileTaintModule }),
  Object.freeze({ id: 'authBypass', Module: AuthBypassModule }),
  Object.freeze({ id: 'ssrf', Module: SsrfModule }),
  Object.freeze({ id: 'security', Module: SecurityModule }),
]);

const JS_PARSE_EXTS = new Set(['.js', '.mjs', '.cjs']);
const MAX_CONTENT_CHARS = 2_000_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const REQ_ROOTS = new Set(['req', 'request', 'event']);
const REQ_PROPS = new Set(['body', 'query', 'params', 'headers']);
const EXEC_NAMES = new Set(['exec', 'execSync', 'spawn', 'spawnSync']);
const HTTP_CLIENTS = new Set(['fetch', 'axios', 'got']);
const HTTP_OWNERS = new Set(['axios', 'got', 'http', 'https', 'undici']);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'request', 'fetch']);
const GLOBAL_OWNERS = new Set(['global', 'globalThis', 'window', 'self']);
const ACORN_BASE = Object.freeze({
  ecmaVersion: 'latest', locations: true, allowHashBang: true,
  allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
});

function safeRelativePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const parts = filePath.trim().split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..');
  return parts.length > 0 ? parts.join('/') : null;
}

function parseJsAst(source, ext) {
  if (ext === '.mjs') return acorn.parse(source, { ...ACORN_BASE, sourceType: 'module' });
  if (ext === '.cjs') return acorn.parse(source, { ...ACORN_BASE, sourceType: 'script' });
  try {
    return acorn.parse(source, { ...ACORN_BASE, sourceType: 'module' });
  } catch (moduleErr) {
    try { return acorn.parse(source, { ...ACORN_BASE, sourceType: 'script' }); } catch (_e) { throw moduleErr; }
  }
}

function walkAst(root, visitor) {
  if (!root || typeof root !== 'object') return false;
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (visitor(cur) === true) return true;
    for (const key of Object.keys(cur)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
      const val = cur[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i += 1) stack.push(val[i]);
      } else if (val && typeof val === 'object' && val.type) stack.push(val);
    }
  }
  return false;
}

function memberPropName(node) {
  if (!node || node.type !== 'MemberExpression' || !node.property) return null;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') return node.property.value;
  return null;
}

function isRequestMember(node) {
  const prop = memberPropName(node);
  if (!prop || !REQ_PROPS.has(prop)) return false;
  const obj = node.object;
  if (obj && obj.type === 'Identifier' && REQ_ROOTS.has(obj.name)) return true;
  return Boolean(obj && memberPropName(obj) === 'request' && obj.object && obj.object.type === 'Identifier' && obj.object.name === 'ctx');
}

const containsRequestInput = (node) => walkAst(node, isRequestMember);
const isStaticStringLiteral = (node) => Boolean(node && node.type === 'Literal' && typeof node.value === 'string');
const makeFinding = (mod, rule, line, message) => ({ module: mod, rule, severity: 'error', line, message });

function resolveCallee(callee) {
  if (!callee) return { owner: null, name: null };
  if (callee.type === 'Identifier') return { owner: null, name: callee.name };
  if (callee.type === 'MemberExpression') {
    const owner = callee.object && callee.object.type === 'Identifier' ? callee.object.name : null;
    return { owner, name: memberPropName(callee) };
  }
  return { owner: null, name: null };
}

function classifyCallSink(node) {
  const { owner, name } = resolveCallee(node.callee);
  const args = Array.isArray(node.arguments) ? node.arguments : [];
  const line = node.loc && node.loc.start ? node.loc.start.line : null;
  if (!name || args.length === 0) return null;

  if (name === 'eval' && (!owner || GLOBAL_OWNERS.has(owner)) && !isStaticStringLiteral(args[0])) {
    const tainted = containsRequestInput(args[0]);
    return makeFinding('injection', tainted ? 'ast-screen:eval-request' : 'ast-screen:eval', line,
      tainted ? 'eval() called with request input' : 'dynamic eval() call introduced');
  }
  if (name === 'Function' && (!owner || GLOBAL_OWNERS.has(owner)) && args.some((a) => !isStaticStringLiteral(a))) {
    const tainted = args.some(containsRequestInput);
    return makeFinding('injection', tainted ? 'ast-screen:new-function-request' : 'ast-screen:new-function', line,
      tainted ? 'new Function() called with request input' : 'dynamic Function() constructor introduced');
  }
  if (EXEC_NAMES.has(name) && args.some(containsRequestInput)) {
    return makeFinding('injection', 'ast-screen:dynamic-exec', line, `${name}() called with request input`);
  }
  const isHttp = (!owner && HTTP_CLIENTS.has(name)) || (owner && HTTP_OWNERS.has(owner) && HTTP_METHODS.has(name));
  if (isHttp && containsRequestInput(args[0])) {
    return makeFinding('ssrf', 'ast-screen:ssrf-fetch', line, 'HTTP client called with request-controlled URL');
  }
  return null;
}

function collectAstFindings(ast) {
  const findings = [];
  walkAst(ast, (cur) => {
    if (cur.type === 'CallExpression' || cur.type === 'NewExpression') {
      const hit = classifyCallSink(cur);
      if (hit) findings.push(hit);
    }
    return false;
  });
  return findings;
}

async function runEngineOnContent(relPath, content, timeoutMs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-fixdiff-'));
  try {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    const findings = [];
    const perModuleMs = Math.max(1000, Math.floor(timeoutMs / (ENGINE_MODULES.length * 2)));
    for (const { id, Module } of ENGINE_MODULES) {
      const result = new TestResult(id, { projectRoot: root });
      await new Module().run(result, { projectRoot: root, _moduleTimeoutMs: perModuleMs });
      if (result.status === 'failed' && result.error) throw new Error(`${id} module failed: ${result.error}`);
      for (const c of result.checks) {
        if (c.passed || (c.severity !== 'error' && c.severity !== 'warning')) continue;
        findings.push({
          module: id, rule: ruleIdentity({ ...c, file: c.file || relPath }),
          severity: c.severity, line: c.line || null, message: c.message || c.name || id,
        });
      }
    }
    return findings;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function withTimeout(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`fix diff security screen timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function diffFindings(before, after) {
  const baseline = new Map();
  for (const f of before) {
    const key = `${f.module}|${f.rule}`;
    baseline.set(key, (baseline.get(key) || 0) + 1);
  }
  const added = [];
  for (const f of after) {
    const key = `${f.module}|${f.rule}`;
    const remaining = baseline.get(key) || 0;
    if (remaining > 0) baseline.set(key, remaining - 1);
    else added.push(f);
  }
  return added;
}

const notChecked = (reason) => ({
  allowed: false, withheld: true, status: 'NOT_CHECKED', modulesRun: [], newFindings: [], reason,
});

function parseAstPair(ext, originalContent, proposedContent) {
  if (!JS_PARSE_EXTS.has(ext)) return { ok: true, astBefore: [], astAfter: [] };
  let astAfter;
  try {
    astAfter = collectAstFindings(parseJsAst(proposedContent, ext));
  } catch (err) {
    return { ok: false, reason: `proposed JavaScript failed to parse: ${err && err.message ? err.message : String(err)}` };
  }
  let astBefore = [];
  try {
    astBefore = collectAstFindings(parseJsAst(originalContent, ext));
  } catch (_origErr) { // error-ok: original file may have a syntax error that the fix repairs
    astBefore = [];
  }
  return { ok: true, astBefore, astAfter };
}

async function screenFixDiffWithEngine(options) {
  if (!options || typeof options !== 'object') return notChecked('missing screen options');
  const { filePath, originalContent = '', proposedContent, timeoutMs = DEFAULT_TIMEOUT_MS, _engineRunner } = options;
  const relPath = safeRelativePath(filePath);
  if (!relPath) return notChecked('missing or invalid filePath');
  if (typeof originalContent !== 'string' || typeof proposedContent !== 'string') {
    return notChecked('originalContent and proposedContent must be strings');
  }
  if (originalContent.length > MAX_CONTENT_CHARS || proposedContent.length > MAX_CONTENT_CHARS) {
    return notChecked('content exceeds maximum screening size');
  }
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const astCheck = parseAstPair(path.extname(relPath).toLowerCase(), originalContent, proposedContent);
  if (!astCheck.ok) return notChecked(astCheck.reason);

  const runEngine = typeof _engineRunner === 'function' ? _engineRunner : runEngineOnContent;
  let engineBefore;
  let engineAfter;
  try {
    [engineBefore, engineAfter] = await withTimeout(
      Promise.all([runEngine(relPath, originalContent, budgetMs), runEngine(relPath, proposedContent, budgetMs)]),
      budgetMs,
    );
  } catch (err) {
    return notChecked(`security screen engine unavailable: ${err && err.message ? err.message : String(err)}`);
  }

  const newFindings = diffFindings([...engineBefore, ...astCheck.astBefore], [...engineAfter, ...astCheck.astAfter]);
  const modulesRun = [...SCREEN_MODULE_IDS];
  if (newFindings.length > 0) {
    return { allowed: false, withheld: true, status: 'BLOCKED', modulesRun, newFindings };
  }
  return { allowed: true, withheld: false, status: 'PASSED', modulesRun, newFindings: [] };
}

module.exports = { SCREEN_MODULE_IDS, screenFixDiffWithEngine, diffFindings };
