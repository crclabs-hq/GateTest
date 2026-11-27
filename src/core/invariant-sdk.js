'use strict';

/**
 * Custom AST/CFG Invariant SDK for Sovereign Enterprise Deployments.
 *
 * Enables authoring client-specific architectural security invariants (banned
 * internal APIs, mandatory authz/tenancy middleware, multi-tenant query
 * isolation, module boundary imports, and custom AST/CFG visitors) as
 * declarative policy packs on top of GateTest's shared `ParseIndex` and
 * `cfg-taint` engines — zero core forks required.
 *
 * Standing honesty: `verifyInvariantPack()` executes every rule's embedded
 * positive/negative control pair before granting `blocking` authority. Any rule
 * without a passing control pair is downgraded to `warning` (never silently
 * blocking on unproven logic).
 */

const fs = require('fs');
const path = require('path');
const { ParseIndex } = require('./parse-index');
const { analyzeJsTaint } = require('./cfg-taint');
const { WALK_EXCLUDES } = require('./walk-excludes');

const JS_TS_EXTS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx']);
const SKIP_DIRS = new Set(WALK_EXCLUDES);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'use']);
const NEXT_HANDLERS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

function walkAst(node, visitor, seen = new WeakSet()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'parent') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          walkAst(item, visitor, seen);
        }
      }
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      walkAst(val, visitor, seen);
    }
  }
}

function memberChain(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression') {
    const obj = memberChain(node.object);
    const prop = node.computed
      ? (node.property && node.property.type === 'Literal' ? String(node.property.value) : '')
      : (node.property && node.property.type === 'Identifier' ? node.property.name : '');
    return obj && prop ? `${obj}.${prop}` : (obj || prop);
  }
  return '';
}

function lineOf(node) {
  return (node && node.loc && node.loc.start && node.loc.start.line) || 1;
}

function extractImportsAndAliases(ast) {
  const imports = [];
  const aliases = new Map(); // localName -> { source, imported }

  walkAst(ast, (node) => {
    if (node.type === 'ImportDeclaration' && node.source && typeof node.source.value === 'string') {
      const source = node.source.value;
      imports.push({ source, line: lineOf(node) });
      for (const spec of node.specifiers || []) {
        const local = spec.local && spec.local.name;
        if (!local) continue;
        const imported = spec.type === 'ImportSpecifier' && spec.imported
          ? spec.imported.name
          : (spec.type === 'ImportDefaultSpecifier' ? 'default' : '*');
        aliases.set(local, { source, imported });
      }
    } else if (node.type === 'VariableDeclarator' && node.init && node.init.type === 'CallExpression'
      && node.init.callee && node.init.callee.type === 'Identifier' && node.init.callee.name === 'require'
      && node.init.arguments && node.init.arguments[0] && node.init.arguments[0].type === 'Literal'
      && typeof node.init.arguments[0].value === 'string') {
      const source = node.init.arguments[0].value;
      imports.push({ source, line: lineOf(node) });
      if (node.id.type === 'Identifier') {
        aliases.set(node.id.name, { source, imported: '*' });
      } else if (node.id.type === 'ObjectPattern') {
        for (const prop of node.id.properties || []) {
          if (prop.type === 'Property' && prop.key && prop.value && prop.value.type === 'Identifier') {
            const orig = prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
            aliases.set(prop.value.name, { source, imported: orig });
          }
        }
      }
    }
  });
  return { imports, aliases };
}

function fileMatchesRule(relFile, rule) {
  if (!rule.fileMatch) return true;
  const re = rule.fileMatch instanceof RegExp ? rule.fileMatch : new RegExp(rule.fileMatch);
  return re.test(relFile);
}

function hasObjectProperty(node, propNames) {
  const targets = new Set(propNames);
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (n.type === 'Property' && n.key) {
      const k = n.key.type === 'Identifier' ? n.key.name : (n.key.type === 'Literal' ? String(n.key.value) : '');
      if (targets.has(k)) found = true;
    }
  });
  return found;
}

function subtreeReferencesAny(node, names) {
  const targets = new Set(names);
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (n.type === 'Identifier' && targets.has(n.name)) found = true;
    if (n.type === 'MemberExpression') {
      const chain = memberChain(n);
      if (targets.has(chain) || (n.property && n.property.type === 'Identifier' && targets.has(n.property.name))) {
        found = true;
      }
    }
  });
  return found;
}

function evalForbidImport(rule, relFile, imports) {
  const findings = [];
  const banned = Array.isArray(rule.modules) ? rule.modules : [rule.module].filter(Boolean);
  for (const imp of imports) {
    const hit = banned.some((pat) => (pat instanceof RegExp ? pat.test(imp.source) : imp.source === pat || imp.source.startsWith(`${pat}/`)));
    if (hit) {
      findings.push({
        ruleId: rule.id,
        file: relFile,
        line: imp.line,
        severity: rule.severity || 'error',
        message: rule.message || `Forbidden import "${imp.source}" violates invariant "${rule.id}"`,
        suggestion: rule.suggestion || 'Use the approved internal abstraction instead.',
      });
    }
  }
  return findings;
}

function evalForbidCall(rule, relFile, ast, aliases) {
  const findings = [];
  const targets = new Set(Array.isArray(rule.callees) ? rule.callees : [rule.callee].filter(Boolean));
  const fromModules = Array.isArray(rule.fromModules) ? new Set(rule.fromModules) : null;

  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return;
    const chain = memberChain(node.callee);
    if (!chain) return;

    let matched = targets.has(chain);
    if (!matched && node.callee.type === 'Identifier' && aliases.has(node.callee.name)) {
      const info = aliases.get(node.callee.name);
      if ((!fromModules || fromModules.has(info.source)) && targets.has(info.imported)) {
        matched = true;
      }
    }
    if (!matched && chain.includes('.')) {
      const [root, ...rest] = chain.split('.');
      if (aliases.has(root)) {
        const info = aliases.get(root);
        if (fromModules && fromModules.has(info.source) && targets.has(rest.join('.'))) {
          matched = true;
        }
      }
    }
    if (matched) {
      findings.push({
        ruleId: rule.id,
        file: relFile,
        line: lineOf(node),
        severity: rule.severity || 'error',
        message: rule.message || `Forbidden call "${chain}()" violates invariant "${rule.id}"`,
        suggestion: rule.suggestion || 'Replace with the approved safe internal API.',
      });
    }
  });
  return findings;
}

function evalRequireMiddleware(rule, relFile, ast) {
  const findings = [];
  const guards = Array.isArray(rule.guards) ? rule.guards : [];
  const pathPrefix = rule.pathPrefix || null;
  if (guards.length === 0) return findings;

  walkAst(ast, (node) => {
    // Express/Fastify route: router.post('/admin/...', handler)
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
      && node.callee.property && node.callee.property.type === 'Identifier'
      && HTTP_METHODS.has(node.callee.property.name)
      && node.arguments && node.arguments.length >= 2) {
      const first = node.arguments[0];
      if (first.type !== 'Literal' || typeof first.value !== 'string') return;
      if (pathPrefix && !first.value.startsWith(pathPrefix)) return;
      const args = node.arguments.slice(1);
      const protectedByGuard = args.some((arg) => subtreeReferencesAny(arg, guards));
      if (!protectedByGuard) {
        findings.push({
          ruleId: rule.id,
          file: relFile,
          line: lineOf(node),
          severity: rule.severity || 'error',
          message: rule.message || `Route "${first.value}" is missing required guard (${guards.join(' | ')})`,
          suggestion: rule.suggestion || `Add ${guards[0]} middleware or call it inside the handler.`,
        });
      }
    }

    // Next.js App Router exported handler: export async function POST(req) { ... }
    if (node.type === 'ExportNamedDeclaration' && node.declaration
      && node.declaration.type === 'FunctionDeclaration'
      && node.declaration.id && NEXT_HANDLERS.has(node.declaration.id.name)) {
      const protectedByGuard = subtreeReferencesAny(node.declaration.body, guards);
      if (!protectedByGuard) {
        findings.push({
          ruleId: rule.id,
          file: relFile,
          line: lineOf(node.declaration),
          severity: rule.severity || 'error',
          message: rule.message || `Exported route handler "${node.declaration.id.name}" is missing required guard (${guards.join(' | ')})`,
          suggestion: rule.suggestion || `Enforce ${guards[0]} before performing privileged operations.`,
        });
      }
    }
  });
  return findings;
}

function evalRequireTenantFilter(rule, relFile, ast) {
  const findings = [];
  const methods = new Set(rule.methods || ['findMany', 'findFirst', 'findUnique', 'update', 'updateMany', 'delete', 'deleteMany']);
  const tenantKeys = rule.tenantKeys || ['tenantId', 'organizationId', 'orgId', 'tenant_id'];
  const receivers = rule.receivers ? new Set(rule.receivers) : null;

  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression' || !node.callee || node.callee.type !== 'MemberExpression') return;
    const prop = node.callee.property && node.callee.property.type === 'Identifier' ? node.callee.property.name : '';
    if (!methods.has(prop)) return;
    const chain = memberChain(node.callee);
    const rootObj = chain.split('.')[0];
    if (receivers && !receivers.has(rootObj)) return;
    const hasFilter = (node.arguments || []).some((arg) => hasObjectProperty(arg, tenantKeys));
    if (!hasFilter) {
      findings.push({
        ruleId: rule.id,
        file: relFile,
        line: lineOf(node),
        severity: rule.severity || 'error',
        message: rule.message || `Data query "${chain}()" lacks a tenant isolation key (${tenantKeys.join(' | ')})`,
        suggestion: rule.suggestion || `Scope the query with \`${tenantKeys[0]}\` to prevent cross-tenant data leakage.`,
      });
    }
  });
  return findings;
}

/**
 * Evaluate a single rule against parsed JS/TS source text.
 */
function evaluateRuleOnSource(rule, source, relFile, parseIndex = new ParseIndex()) {
  if (!fileMatchesRule(relFile, rule)) return { findings: [], notChecked: null };
  const parsed = parseIndex.parse(relFile, source);
  if (!parsed || !parsed.ok || !parsed.ast) {
    return { findings: [], notChecked: { file: relFile, reason: (parsed && parsed.reason) || 'parse failed' } };
  }
  const { ast } = parsed;
  const { imports, aliases } = extractImportsAndAliases(ast);

  let findings = [];
  if (rule.kind === 'forbid-import') findings = evalForbidImport(rule, relFile, imports);
  else if (rule.kind === 'forbid-call') findings = evalForbidCall(rule, relFile, ast, aliases);
  else if (rule.kind === 'require-middleware') findings = evalRequireMiddleware(rule, relFile, ast);
  else if (rule.kind === 'require-tenant-filter') findings = evalRequireTenantFilter(rule, relFile, ast);
  else if (rule.kind === 'custom-ast' && typeof rule.check === 'function') {
    findings = rule.check({
      ast,
      dialect: parsed.dialect,
      file: relFile,
      source,
      imports,
      aliases,
      walkAst,
      memberChain,
      lineOf,
      analyzeJsTaint,
      analyzeTaint: analyzeJsTaint,
    }) || [];
  }

  return { findings, notChecked: null };
}

/**
 * Self-verify every rule in a client invariant pack against its positive and
 * negative control pair. Only rules whose control pairs pass earn `blocking`
 * standing; unproven rules are downgraded to `warning`.
 */
function verifyInvariantPack(pack) {
  const rules = (pack && Array.isArray(pack.rules)) ? pack.rules : [];
  const verified = [];
  const unproven = [];
  const index = new ParseIndex();

  for (const rule of rules) {
    if (!rule || !rule.id || !rule.kind) continue;
    const cp = rule.controlPair;
    if (!cp || !cp.vulnerable || !cp.safe || typeof cp.vulnerable.code !== 'string' || typeof cp.safe.code !== 'string') {
      unproven.push({ id: rule.id, reason: 'missing positive/negative controlPair' });
      continue;
    }
    const vFile = cp.vulnerable.file || 'control-vulnerable.js';
    const sFile = cp.safe.file || 'control-safe.js';
    const vRes = evaluateRuleOnSource(rule, cp.vulnerable.code, vFile, index);
    const sRes = evaluateRuleOnSource(rule, cp.safe.code, sFile, index);

    if (vRes.findings.length >= 1 && sRes.findings.length === 0) {
      verified.push(rule.id);
    } else {
      unproven.push({
        id: rule.id,
        reason: `control pair failed (vulnerable hits=${vRes.findings.length}, safe hits=${sRes.findings.length})`,
      });
    }
  }

  return {
    packName: (pack && pack.name) || 'custom-invariants',
    verified,
    unproven,
    allVerified: unproven.length === 0 && verified.length > 0,
  };
}

function collectJsTsFiles(rootDir, maxFiles = 1000) {
  const out = [];
  const queue = [rootDir];
  while (queue.length > 0 && out.length < maxFiles) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err) continue;
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) queue.push(full);
      } else if (ent.isFile() && JS_TS_EXTS.has(path.extname(ent.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
  return out;
}

/**
 * Evaluate a client invariant pack across a project directory using a single
 * shared `ParseIndex` pass. Enforces control-pair standing automatically.
 */
function evaluateInvariantPack(pack, projectRoot, opts = {}) {
  const verification = verifyInvariantPack(pack);
  const verifiedSet = new Set(verification.verified);
  const parseIndex = opts.parseIndex || new ParseIndex();
  const files = collectJsTsFiles(projectRoot, opts.maxFiles || 1000);
  const findings = [];
  const notChecked = [];

  for (const full of files) {
    const rel = path.relative(projectRoot, full).split(path.sep).join('/');
    let src;
    try {
      src = fs.readFileSync(full, 'utf8');
    } catch (err) {
      notChecked.push({ file: rel, reason: `read failed: ${err.code || err.message}` });
      continue;
    }
    for (const rule of (pack && pack.rules) || []) {
      const res = evaluateRuleOnSource(rule, src, rel, parseIndex);
      if (res.notChecked) notChecked.push(res.notChecked);
      const proven = verifiedSet.has(rule.id);
      for (const f of res.findings) {
        findings.push({
          ...f,
          standing: proven ? 'proven' : 'unproven',
          severity: proven ? (f.severity || 'error') : 'warning',
        });
      }
    }
  }

  return {
    packName: verification.packName,
    filesScanned: files.length,
    verification,
    findings,
    notChecked,
  };
}

module.exports = {
  walkAst,
  memberChain,
  evaluateRuleOnSource,
  verifyInvariantPack,
  evaluateInvariantPack,
};
