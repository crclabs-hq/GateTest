'use strict';
/**
 * AST-backed analyzer for path-prefix allow-list bypasses (GT-F.144).
 * Flags `.startsWith(...)` checks on path/specifier inputs lacking prior
 * normalization/validation or missing a trailing path separator.
 */
const path = require('path');
const {
  isSepExpr: isSepExprGuard, isSepTerminatedExpr: isSepTerminatedGuard,
  isNullableSepTerminatedExpr, isDirLikeExpr, ifGuardsSepTermination, extractBranchTruthiness,
  isTruthinessGuarded, isPrependAlternate, hasExactPrefixSibling,
  isPrefixStripIdiom, isSafeRelPathClassification,
  paramNameOf, collectModuleHelperProofs,
} = require('./path-prefix-guards');

const RULE_ID = 'security:path-prefix-allowlist';
const TS_EXTS = new Set(['.ts', '.mts', '.cts']);
const JSX_EXTS = new Set(['.tsx', '.jsx']);
const PATH_MODULES = new Set(['path', 'node:path', 'path/posix', 'node:path/posix', 'path/win32', 'node:path/win32']);
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const PATH_NORM_NAMES = new Set(['resolve', 'normalize', 'relative', 'join']);
const PATH_SINK_NAMES = new Set(['join', 'resolve', 'normalize']);
const FS_NORM_NAMES = new Set(['realpathSync', 'realpath']);
const NORM_METHODS = new Set('path.resolve path.normalize path.relative path.join path.posix.resolve path.posix.normalize path.posix.relative path.posix.join path.win32.resolve path.win32.normalize path.win32.relative path.win32.join fs.realpathSync fs.realpathSync.native fs.promises.realpath realpathSync realpath'.split(' '));
const ABS_METHODS = new Set(['path.isAbsolute', 'path.posix.isAbsolute', 'path.win32.isAbsolute', 'isAbsolute']);
const ITER_METHODS = new Set(['some', 'every', 'filter', 'find']);
const CHAIN_METHODS = new Set(['split', 'join', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'trim']);
const EXCLUDED_PREFIXES = new Set(['', '/', '\\', '//', '/*', '**/', '.', '..', '../', '..\\', './', '@', '#', '-', '--', '...', '{', '[', '(', '"', "'", '^', '?#', '?<!', 'Bearer ', 'Basic ', 'http://', 'https://', 'ws://', 'wss://', 'file:', 'file://', 'data:', 'pkg:', 'node:']);
const OS_FS_PREFIX_RE = /^(?:\/(?:etc|var|tmp|usr|opt|home|root|srv|proc|sys|dev|mnt|bin|sbin|lib|lib64|boot|run|Users|Volumes|private)\/|[A-Za-z]:[\\/])/i;
const INTERNAL_ROUTE_PREFIX_RE = /^\/__[A-Za-z0-9_-]+_$/;
const FS_SINK_METHODS = new Set('readFile readFileSync writeFile writeFileSync appendFile appendFileSync open openSync stat statSync lstat lstatSync access accessSync readdir readdirSync unlink unlinkSync rm rmSync rmdir rmdirSync mkdir mkdirSync copyFile copyFileSync rename renameSync createReadStream createWriteStream sendFile realpath realpathSync existsSync'.split(' '));
const PATH_SINK_METHODS = new Set('path.join path.resolve path.normalize path.posix.join path.posix.resolve path.posix.normalize path.win32.join path.win32.resolve path.win32.normalize'.split(' '));

let _acorn; let _stripTs;
const loadAcorn = () => (_acorn === undefined ? (_acorn = (() => { try { return require('acorn'); } catch { return null; } })()) : _acorn);
const loadStripTs = () => (_stripTs === undefined ? (_stripTs = (() => { try { const m = require('module'); return typeof m.stripTypeScriptTypes === 'function' ? m.stripTypeScriptTypes : null; } catch { return null; } })()) : _stripTs);
function tryAcorn(code, ext, acorn, sourceMap) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  try { return { ok: true, ast: acorn.parse(code, { ...opts, sourceType: ext === '.cjs' ? 'script' : 'module' }), sourceMap: sourceMap || null }; }
  catch (firstErr) { try { return { ok: true, ast: acorn.parse(code, { ...opts, sourceType: 'script' }), sourceMap: sourceMap || null }; } catch { return { ok: false, reason: 'parse_error', error: firstErr.message }; } }
}
function decodeSourceMap(code) {
  const m = typeof code === 'string' && code.match(/\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\s*$/);
  if (!m) return null;
  try { const { SourceMap } = require('module'); return typeof SourceMap === 'function' ? new SourceMap(JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'))) : null; } catch { return null; }
}
function stripTsSource(source, stripTs) {
  try { return { code: stripTs(source, { mode: 'strip' }), sourceMap: null }; }
  catch (err) {
    if (!err || err.code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') throw err;
    const code = stripTs(source, { mode: 'transform', sourceMap: true });
    return { code, sourceMap: decodeSourceMap(code) };
  }
}
function parseSourceAst(source, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof source !== 'string') return { ok: false, reason: 'invalid_source', error: 'source must be a string' };
  const acorn = 'acorn' in opts && opts.acorn !== undefined ? opts.acorn : loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable', error: 'acorn not available' };
  const ext = path.extname(String(opts.filePath || opts.filename || '')).toLowerCase();
  if (JSX_EXTS.has(ext)) return { ok: false, reason: 'parser_unavailable', error: `JSX/TSX parser unavailable for ${ext}` };
  const stripTs = 'stripTypeScriptTypes' in opts && opts.stripTypeScriptTypes !== undefined ? opts.stripTypeScriptTypes : loadStripTs();
  if (TS_EXTS.has(ext)) {
    if (!stripTs) return { ok: false, reason: 'parser_unavailable', error: 'stripTypeScriptTypes unavailable' };
    try { const s = stripTsSource(source, stripTs); return tryAcorn(s.code, ext, acorn, s.sourceMap); }
    catch (err) { return { ok: false, reason: 'parse_error', error: err.message }; }
  }
  const res = tryAcorn(source, ext, acorn);
  if (res.ok || ext || !stripTs) return res;
  try { const s = stripTsSource(source, stripTs); return tryAcorn(s.code, '.ts', acorn, s.sourceMap); } catch { return res; }
}

const createScope = (parent, fnMeta, isFn = false, canProp = false) => ({
  parent, fnMeta: fnMeta || (parent ? parent.fnMeta : null), isFn, canProp, declared: new Set(),
  normalized: new Map(), tainted: new Map(), sepTerminated: new Map(), sepTainted: new Map(),
  nullableSepTerminated: new Map(), truthyVars: new Map(), dirVars: new Map(),
  dotDotGuarded: new Map(), absGuarded: new Map(), pathVars: new Map(),
  allowlistIter: new Set(), allowlistArrays: new Set(), sepArrays: new Set(), splitAliases: new Map(),
  normFns: new Map(), absFns: new Map(), sepVars: new Map(), dirnameFns: new Map(), joinFns: new Map(), sinkFns: new Map(), sinkMods: new Map(),
  normWrappers: new Set(), fnReturnedNormProps: new Map(), normObjProps: new Map(),
});
function lookupInScope(scope, bag, name) { for (let s = scope; s; s = s.parent) if (s[bag].has(name)) return s[bag].get(name); return undefined; }
function hasInScope(scope, bag, name) {
  for (let s = scope; s; s = s.parent) { const b = s[bag]; if (b instanceof Map) { if (b.has(name)) return Boolean(b.get(name)); } else if (b.has(name)) return true; }
  return false;
}
function findOwnerScope(scope, name, inCond) {
  let canProp = !inCond; let fallback = null;
  for (let s = scope; s; s = s.parent) {
    if (s.declared.has(name)) return { owner: s, canProp };
    if (!fallback && (s.normalized.has(name) || s.tainted.has(name) || s.sepTerminated.has(name) || s.nullableSepTerminated.has(name)
      || s.dotDotGuarded.has(name) || s.absGuarded.has(name) || s.allowlistArrays.has(name) || s.sepArrays.has(name) || s.splitAliases.has(name))) fallback = { owner: s, canProp };
    if (s.isFn || !s.canProp) canProp = false;
  }
  return fallback || { owner: scope, canProp: false };
}
function scopeChainTo(scope, owner) {
  const chain = [];
  for (let s = scope; s; s = s.parent) { chain.push(s); if (s === owner) break; }
  return chain;
}
function stmtAlwaysExits(node) {
  if (!node) return false;
  if (['ReturnStatement', 'ThrowStatement', 'ContinueStatement', 'BreakStatement'].includes(node.type)) return true;
  if (node.type === 'BlockStatement') return node.body.some(stmtAlwaysExits);
  if (node.type === 'IfStatement') return stmtAlwaysExits(node.consequent) && stmtAlwaysExits(node.alternate);
  return false;
}
const isEmptyInit = (n) => !n || (n.type === 'Literal' ? (n.value === null || n.value === '') : (n.type === 'Identifier' && n.name === 'undefined'));
function clearVarState(scope, name, includeNormFns) {
  scope.normalized.set(name, false); scope.tainted.set(name, true); scope.sepTerminated.set(name, false); scope.sepTainted.set(name, true);
  scope.nullableSepTerminated.set(name, false); scope.truthyVars.set(name, false); scope.dirVars.set(name, false); scope.normObjProps.delete(name);
  scope.dotDotGuarded.set(name, false); scope.absGuarded.set(name, false); scope.pathVars.set(name, false);
  if (includeNormFns) { scope.normFns.set(name, false); scope.sinkFns.set(name, false); scope.sinkMods.set(name, null); }
}
function memberPath(node) {
  if (!node) return null;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    const obj = memberPath(node.object);
    return obj ? `${obj}.${node.property.name}` : null;
  }
  return null;
}
const isSepExpr = (node, scope) => isSepExprGuard(node, scope, guardHelpers);
const isSepTerminatedExpr = (node, scope) => isSepTerminatedGuard(node, scope, guardHelpers);
function isNormalizationExpr(node, scope) {
  const inner = node && node.type === 'AwaitExpression' ? node.argument : node;
  if (!inner) return false;
  if (inner.type === 'NewExpression' && memberPath(inner.callee) === 'URL') return true;
  if (inner.type === 'Identifier') return hasInScope(scope, 'normalized', inner.name);
  if (inner.type === 'MemberExpression' && !inner.computed) {
    if (inner.object.type === 'Identifier' && inner.property.type === 'Identifier') {
      const props = lookupInScope(scope, 'normObjProps', inner.object.name);
      if (props && props.has(inner.property.name)) return true;
    }
    return isNormalizationExpr(inner.object, scope);
  }
  if (inner.type === 'ConditionalExpression') return isNormalizationExpr(inner.consequent, scope) && isNormalizationExpr(inner.alternate, scope);
  if (inner.type === 'BinaryExpression' && inner.operator === '+') return isNormalizationExpr(inner.left, scope) && isSepExpr(inner.right, scope);
  if (inner.type === 'TemplateLiteral' && inner.expressions.length === 1) {
    const head = (inner.quasis[0] && inner.quasis[0].value.cooked) || '';
    const tail = (inner.quasis[1] && inner.quasis[1].value.cooked) || '';
    if (head === '' && (tail === '' || tail === '/' || tail === '\\')) return isNormalizationExpr(inner.expressions[0], scope);
  }
  if (inner.type !== 'CallExpression') return false;
  const mp = memberPath(inner.callee);
  if (mp && (NORM_METHODS.has(mp) || hasInScope(scope, 'normFns', mp))) return true;
  if (inner.callee.type === 'Identifier' && hasInScope(scope, 'normWrappers', inner.callee.name) && isNormalizationExpr(inner.arguments[0], scope)) return true;
  if ((mp === 'path.dirname' || (mp && hasInScope(scope, 'dirnameFns', mp))) && isNormalizationExpr(inner.arguments[0], scope)) return true;
  if (inner.callee.type === 'MemberExpression' && !inner.callee.computed
    && CHAIN_METHODS.has(inner.callee.property.name) && isNormalizationExpr(inner.callee.object, scope)) return true;
  return /^(?:normalize|normPath|canonicalize|resolveSafe|repoRelative|parseSpecifier|parseImport|parsePath|cleanPath|sanitizePath)/i.test(mp ? mp.split('.').pop() : '');
}
function samePrefixExpr(a, b) {
  if (!a || !b) return false;
  return a.type === 'Literal' && b.type === 'Literal' ? a.value === b.value : Boolean(memberPath(a) && memberPath(a) === memberPath(b));
}

const isPathLikeName = (n) => /^(?:path|pathname|file|filename|spec|specifier|resolved|real|target|dest|dir|subdir|importee|candidate|uri|mod|moduleid|pkg|pkgname|rel|relpath|abspath|fullpath|filepath|reqpath|urlpath|srcpath|outpath|destpath|targetpath|inputpath|userpath|importspec|importpath|modspec|modulespec|resolvedpath|realpath|realfile|realparent|realtarget)$/i.test(n) || /(?:Path|File|Spec|Specifier|Dir|Target|Resolved)$/.test(n);
const isUrlRouteName = (n) => /^(?:pathname|route|page|_page|pagename|pagepath|routepath|urlpath|href|url|requrl|_req_url\d*|assetpath|itempath)$/i.test(n) || /Pathname$/.test(n);
const isDirLikeName = (n) => /^(?:base|root|dir|prefix|basedir|rootdir|basepath|rootpath|alloweddir|allowedroot|allowedbase|allowedpath|allowedprefix|safedir|saferoot|uploaddir|workdir|outdir|appdir|dirpath|rootprefix|pathprefix|dirprefix|realroot|realoutdir)$/i.test(n) || /(?:Dir|Root|Base|Prefix)$/.test(n);
const isAllowlistName = (n) => /(?:allow|permit|whitelist|safe_?prefix|valid_?prefix|trusted_?prefix)/i.test(n);
const idOrProp = (n) => (n && n.type === 'Identifier' ? n.name : (n && n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier' ? n.property.name : null));
const moduleKind = (m) => (PATH_MODULES.has(m) ? 'path' : (FS_MODULES.has(m) ? 'fs' : null));

function classifyLiteralPrefix(val) {
  if (typeof val !== 'string' || EXCLUDED_PREFIXES.has(val)) return 'excluded';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(val) || /^[a-z][a-z0-9+.-]*:$/i.test(val)) return 'excluded';
  if (/^(?:@[\w.-]+\/|\.[\\/][A-Za-z0-9_.-]+\/)/.test(val) || OS_FS_PREFIX_RE.test(val)) {
    return val.endsWith('/') || val.endsWith('\\') ? 'strong-sep' : 'path-nosep';
  }
  if (/^(?:[./\\]|[\w.-]+\/)/.test(val) && /[A-Za-z0-9]/.test(val)) {
    if (val.endsWith('/') || val.endsWith('\\')) return 'path-sep';
    if (val.startsWith('/') || val.startsWith('./')) return 'path-nosep';
  }
  return 'other';
}
function visitDestructuredModule(idNode, initNode, onMod, onProp) {
  const kind = destructureSourceKind(initNode);
  if (!kind || !idNode) return;
  if (idNode.type === 'Identifier') onMod(idNode.name, kind);
  else if (idNode.type === 'ObjectPattern') for (const p of idNode.properties || []) if (p.type === 'Property' && p.key.type === 'Identifier' && p.value.type === 'Identifier') onProp(kind, p.key.name, p.value.name);
}
function scanFsSinks(rootNode, isProgram, scope) {
  let direct = false; let any = false;
  const localFns = new Set(); const localMods = new Map();
  const mark = (fd) => { any = true; if (fd === 0) direct = true; };
  const scan = (n, depth, fd) => {
    if (direct || (fd > 0 && any) || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const item of n) scan(item, depth, fd); return; }
    if (depth > 0 && ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(n.type)) { if (!isProgram) scan(n.body, depth + 1, fd + 1); return; }
    if (n.type === 'VariableDeclarator') visitDestructuredModule(n.id, n.init, (nm, k) => localMods.set(nm, k), (k, imp, loc) => { if (k === 'fs' || PATH_SINK_NAMES.has(imp)) localFns.add(loc); });
    if (n.type === 'ImportExpression' && !(n.source && n.source.type === 'Literal' && typeof n.source.value === 'string')) { mark(fd); return; }
    if (n.type === 'CallExpression') {
      const mp = memberPath(n.callee); const parts = mp ? mp.split('.') : []; const last = parts.length ? parts[parts.length - 1] : null;
      if (mp === 'require' && !(n.arguments[0] && n.arguments[0].type === 'Literal' && typeof n.arguments[0].value === 'string')) { mark(fd); return; }
      if ((mp && (PATH_SINK_METHODS.has(mp) || /^fs\.(?:promises\.)?/.test(mp))) || (last && FS_SINK_METHODS.has(last))) { mark(fd); return; }
      if (n.callee.type === 'Identifier' && (localFns.has(n.callee.name) || (scope && hasInScope(scope, 'sinkFns', n.callee.name)))) { mark(fd); return; }
      const mk = parts.length >= 2 ? (localMods.get(parts[0]) || (scope && lookupInScope(scope, 'sinkMods', parts[0]))) : null;
      if (mk === 'fs' || (mk === 'path' && PATH_SINK_NAMES.has(last))) { mark(fd); return; }
    }
    for (const key of Object.keys(n)) if (key !== 'loc' && key !== 'start' && key !== 'end' && key !== 'range' && n[key] && typeof n[key] === 'object') scan(n[key], depth + 1, fd);
  };
  scan(rootNode, 0, 0);
  return { direct, any };
}
function isSafeHttpRouteCheck(node, ancestors, recv, recvName, arg, scope) {
  if (!recvName || !isUrlRouteName(recvName) || (scope.fnMeta && scope.fnMeta.hasFsSink)) return false;
  if (arg.type === 'Literal' && typeof arg.value === 'string') {
    if (OS_FS_PREFIX_RE.test(arg.value)) return false;
    if ((arg.value.length >= 3 && arg.value.startsWith('/') && arg.value.endsWith('/')) || INTERNAL_ROUTE_PREFIX_RE.test(arg.value)) return true;
  }
  return hasExactPrefixSibling(node, ancestors, recv, arg, guardHelpers);
}
function arrayPrefixStats(arrNode) {
  if (!arrNode || arrNode.type !== 'ArrayExpression' || arrNode.elements.length === 0) return { hasPathPrefix: false, allSep: false };
  let hasPathPrefix = false; let allSep = true;
  for (const el of arrNode.elements) {
    const cls = el && el.type === 'Literal' ? classifyLiteralPrefix(el.value) : 'other';
    if (cls === 'path-sep' || cls === 'strong-sep') hasPathPrefix = true;
    else if (cls === 'path-nosep') { hasPathPrefix = true; allSep = false; }
    else allSep = false;
  }
  return { hasPathPrefix, allSep: hasPathPrefix && allSep };
}
function bindModuleExport(scope, kind, imp, loc) {
  if (kind === 'path') {
    if (PATH_NORM_NAMES.has(imp)) scope.normFns.set(loc, true);
    else if (imp === 'isAbsolute') scope.absFns.set(loc, true);
    else if (imp === 'sep') scope.sepVars.set(loc, true);
    else if (imp === 'dirname') scope.dirnameFns.set(loc, true);
    if (imp === 'join') scope.joinFns.set(loc, true);
    if (PATH_SINK_NAMES.has(imp)) scope.sinkFns.set(loc, true);
  } else if (kind === 'fs') {
    if (FS_NORM_NAMES.has(imp)) scope.normFns.set(loc, true);
    scope.sinkFns.set(loc, true);
  }
}
function bindImportDecl(node, scope) {
  const kind = node.source && node.source.type === 'Literal' ? moduleKind(node.source.value) : null;
  if (!kind) return;
  for (const s of node.specifiers || []) {
    if (s.type === 'ImportSpecifier') bindModuleExport(scope, kind, s.imported.name || s.imported.value, s.local.name);
    else if ((s.type === 'ImportDefaultSpecifier' || s.type === 'ImportNamespaceSpecifier') && s.local) scope.sinkMods.set(s.local.name, kind);
  }
}
function destructureSourceKind(initNode) {
  if (!initNode) return null;
  if (initNode.type === 'CallExpression' && initNode.callee.type === 'Identifier' && initNode.callee.name === 'require' && initNode.arguments[0] && initNode.arguments[0].type === 'Literal') return moduleKind(initNode.arguments[0].value);
  const mp = memberPath(initNode);
  return (mp === 'path' || mp === 'path.posix' || mp === 'path.win32') ? 'path' : ((mp === 'fs' || mp === 'fs.promises') ? 'fs' : null);
}
function recordCallGuards(node, scope) {
  const mp = memberPath(node.callee);
  if (mp && (ABS_METHODS.has(mp) || hasInScope(scope, 'absFns', mp)) && node.arguments[0] && node.arguments[0].type === 'Identifier') scope.absGuarded.set(node.arguments[0].name, true);
  if (node.callee.type !== 'MemberExpression' || node.callee.computed) return;
  const method = node.callee.property.name; const arg0 = node.arguments[0]; const recv = node.callee.object;
  if (method === 'test' && recv.type === 'Literal' && recv.regex && arg0 && arg0.type === 'Identifier') {
    const pat = recv.regex.pattern || '';
    if (pat.includes('\\.\\.')) scope.dotDotGuarded.set(arg0.name, true);
    if (pat.includes('^/') || pat.includes('\\\\') || pat.includes(':\\/\\/') || pat.includes('\\0')) scope.absGuarded.set(arg0.name, true);
  }
  let target = recv.type === 'Identifier' ? recv.name : (recv.type === 'CallExpression' && recv.callee.type === 'MemberExpression' && recv.callee.property.name === 'split' && recv.callee.object.type === 'Identifier' ? recv.callee.object.name : null);
  target = target ? (lookupInScope(scope, 'splitAliases', target) || target) : null;
  if (!target || !arg0 || arg0.type !== 'Literal' || typeof arg0.value !== 'string') return;
  if ((method === 'includes' || method === 'indexOf') && ['..', '../', '..\\'].includes(arg0.value)) scope.dotDotGuarded.set(target, true);
  if ((method === 'includes' || method === 'startsWith') && ['/', '\\', '\0', 'file:', 'file://', '://'].includes(arg0.value)) scope.absGuarded.set(target, true);
}
function recordBinding(idNode, initNode, scope, isAssign, operator, inCond) {
  if (!isAssign && idNode && idNode.type === 'ObjectPattern') {
    visitDestructuredModule(idNode, initNode, () => {}, (k, imp, loc) => bindModuleExport(scope, k, imp, loc));
    return;
  }
  if (isAssign && idNode && idNode.type === 'MemberExpression' && !idNode.computed && idNode.object.type === 'Identifier' && idNode.property.type === 'Identifier') {
    const objName = idNode.object.name; const propName = idNode.property.name;
    for (const s of scopeChainTo(scope, findOwnerScope(scope, objName, inCond).owner)) {
      const props = s.normObjProps.get(objName);
      if (props && props.has(propName)) { const next = new Set(props); next.delete(propName); s.normObjProps.set(objName, next); }
    }
    return;
  }
  if (!idNode || idNode.type !== 'Identifier') return;
  const name = idNode.name; const plus = isAssign && operator === '+=';
  const eqAssign = !isAssign || operator === '=' || plus;
  if (!isAssign) visitDestructuredModule(idNode, initNode, (nm, k) => scope.sinkMods.set(nm, k), () => {});
  const { owner, canProp } = isAssign ? findOwnerScope(scope, name, inCond) : { owner: scope, canProp: true };
  const isNorm = eqAssign && (plus ? (isSepExpr(initNode, scope) && hasInScope(scope, 'normalized', name)) : Boolean(initNode && isNormalizationExpr(initNode, scope)));
  const isSep = eqAssign && (plus ? (isSepExpr(initNode, scope) || isSepTerminatedExpr(initNode, scope)) : Boolean(initNode && isSepTerminatedExpr(initNode, scope)));
  const isNullableSep = eqAssign && !isSep && !plus && Boolean(initNode && isNullableSepTerminatedExpr(initNode, scope, guardHelpers));
  const isDirVar = eqAssign && !plus && Boolean(initNode && isDirLikeExpr(initNode, scope, guardHelpers));
  const objProps = eqAssign && !plus && initNode && initNode.type === 'CallExpression' && initNode.callee.type === 'Identifier'
    ? lookupInScope(scope, 'fnReturnedNormProps', initNode.callee.name) : null;
  if (!isAssign) {
    const empty = isEmptyInit(initNode); scope.declared.add(name);
    scope.normalized.set(name, isNorm); scope.sepTerminated.set(name, isSep); scope.nullableSepTerminated.set(name, isNullableSep);
    scope.pathVars.set(name, isNorm); scope.truthyVars.set(name, false); scope.dirVars.set(name, isDirVar);
    if (objProps) scope.normObjProps.set(name, objProps); else scope.normObjProps.delete(name);
    scope.tainted.set(name, !isNorm && !empty); scope.sepTainted.set(name, !isSep && !empty);
    scope.dotDotGuarded.set(name, false); scope.absGuarded.set(name, false);
  } else {
    for (const s of scopeChainTo(scope, owner)) {
      s.truthyVars.set(name, false); s.splitAliases.delete(name); s.allowlistArrays.delete(name); s.sepArrays.delete(name);
      if (!isNorm) { s.normalized.set(name, false); s.tainted.set(name, true); s.dotDotGuarded.set(name, false); s.absGuarded.set(name, false); }
      if (!isSep) { s.sepTerminated.set(name, false); s.sepTainted.set(name, true); if (!isNullableSep) s.nullableSepTerminated.set(name, false); }
      if (!objProps) s.normObjProps.delete(name);
    }
    if (canProp || owner !== scope) {
      scope.normalized.set(name, isNorm); scope.sepTerminated.set(name, isSep); scope.nullableSepTerminated.set(name, isNullableSep);
      if (isNorm) scope.pathVars.set(name, true); if (isDirVar) scope.dirVars.set(name, true); if (objProps) scope.normObjProps.set(name, objProps);
    }
    if (isDirVar) owner.dirVars.set(name, true);
    if (isNorm) { owner.pathVars.set(name, true); if (canProp) { owner.normalized.set(name, true); owner.tainted.set(name, false); } }
    if (isSep && canProp) { owner.sepTerminated.set(name, true); owner.nullableSepTerminated.set(name, false); owner.sepTainted.set(name, false); }
    else if (isNullableSep && canProp) owner.nullableSepTerminated.set(name, true);
    if (objProps && canProp) owner.normObjProps.set(name, objProps);
  }
  if (!initNode || plus) return;
  if (initNode.type === 'CallExpression' && initNode.callee.type === 'MemberExpression' && initNode.callee.property.name === 'split' && initNode.callee.object.type === 'Identifier') scope.splitAliases.set(name, initNode.callee.object.name);
  if (initNode.type === 'ArrayExpression') {
    const stats = arrayPrefixStats(initNode);
    if (stats.hasPathPrefix) scope.allowlistArrays.add(name);
    if (stats.allSep) scope.sepArrays.add(name);
  }
}
function checkStartsWith(node, parent, ancestors, scope, ctx) {
  if (node.arguments.length !== 1) return;
  const recv = node.callee.object; const arg = node.arguments[0];
  const recvName = idOrProp(recv); const normalized = isNormalizationExpr(recv, scope);
  if (!recvName && !normalized) return;
  if (parent && parent.type === 'ConditionalExpression' && parent.test === node && recv.type === 'Identifier'
    && parent.consequent.type === 'Identifier' && parent.consequent.name === recvName && isPrependAlternate(parent.alternate, arg, recvName, guardHelpers)) return;
  if (arg.type === 'BinaryExpression' && arg.left.type === 'Literal' && arg.left.value === '..') return;
  const litCls = arg.type === 'Literal' ? classifyLiteralPrefix(arg.value) : null;
  if (litCls === 'excluded') return;
  const isIterArg = arg.type === 'Identifier' && hasInScope(scope, 'allowlistIter', arg.name);
  const isDirArg = isDirLikeExpr(arg, scope, guardHelpers);
  const hasFsSink = Boolean(scope.fnMeta && scope.fnMeta.hasFsSink);
  const recvPathLike = normalized || Boolean(recvName && (isPathLikeName(recvName) || hasInScope(scope, 'pathVars', recvName) || (hasFsSink && isUrlRouteName(recvName))));
  if (!(litCls === 'strong-sep' || (recvPathLike && (litCls === 'path-sep' || litCls === 'path-nosep' || isIterArg || isDirArg)))) return;
  const guarded = Boolean(recvName && hasInScope(scope, 'dotDotGuarded', recvName) && hasInScope(scope, 'absGuarded', recvName));
  const nullableSepSafe = isNullableSepTerminatedExpr(arg, scope, guardHelpers) && isTruthinessGuarded(arg, node, ancestors, scope, guardHelpers);
  const sepSafe = isSepTerminatedExpr(arg, scope) || nullableSepSafe || litCls === 'path-sep' || litCls === 'strong-sep';
  if ((normalized || guarded) && sepSafe) return;
  if (isPrefixStripIdiom(node, ancestors, recv, arg, sepSafe, guardHelpers)) return;
  if (isSafeHttpRouteCheck(node, ancestors, recv, recvName, arg, scope)) return;
  if (isSafeRelPathClassification(node, ancestors, recv, recvName, arg, litCls, scope, guardHelpers)) return;
  const recvCall = recv.type === 'AwaitExpression' ? recv.argument : recv;
  const recvLabel = recvName || (recvCall && recvCall.type === 'CallExpression' ? memberPath(recvCall.callee) : null) || 'path';
  const kind = normalized ? 'sibling-prefix-bypass' : 'unnormalized-path-prefix';
  const loc = (node.loc && node.loc.start) || { line: 1, column: 0 };
  const mapped = ctx.sourceMap && ctx.sourceMap.findEntry(loc.line - 1, loc.column);
  const line = mapped && typeof mapped.originalLine === 'number' ? mapped.originalLine + 1 : loc.line;
  const column = mapped && typeof mapped.originalColumn === 'number' ? mapped.originalColumn : loc.column;
  const message = normalized
    ? `Path prefix check \`${recvLabel}.startsWith(...)\` lacks a trailing path separator; sibling paths (e.g. base-secret) bypass containment.`
    : `Unnormalized path/specifier \`${recvLabel}.startsWith(...)\` allows \`..\` traversal segments or absolute specifiers through.`;
  ctx.findings.push({ ruleId: RULE_ID, severity: 'warning', advisory: true, kind, line, column, message, receiver: recvLabel });
}
function bindIterVar(collectionNode, varName, parentScope) {
  const child = createScope(parentScope, undefined, true, false);
  if (!varName) return child;
  const objName = memberPath(collectionNode); const arrStats = arrayPrefixStats(collectionNode);
  clearVarState(child, varName, false);
  if (arrStats.hasPathPrefix || (objName && (isAllowlistName(objName) || hasInScope(parentScope, 'allowlistArrays', objName)))) child.allowlistIter.add(varName);
  child.sepTerminated.set(varName, Boolean(arrStats.allSep || (objName && hasInScope(parentScope, 'sepArrays', objName))));
  return child;
}
function collectAndGuards(node, scope) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'LogicalExpression' && node.operator === '&&') { collectAndGuards(node.left, scope); collectAndGuards(node.right, scope); }
  else if (node.type === 'UnaryExpression') collectAndGuards(node.argument, scope);
  else if (node.type === 'CallExpression') recordCallGuards(node, scope);
}
function walk(node, parent, ancestors, scope, ctx, inCond) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, parent, ancestors, scope, ctx, inCond); return; }
  if (node.type === 'ImportDeclaration') { bindImportDecl(node, scope); return; }
  ancestors.push(node);
  try {
    if (node.type === 'VariableDeclarator') { walk(node.init, node, ancestors, scope, ctx, inCond); recordBinding(node.id, node.init, scope, false, null, inCond); if (node.id && node.id.type !== 'Identifier') walk(node.id, node, ancestors, scope, ctx, inCond); return; }
    if (node.type === 'AssignmentExpression') { walk(node.right, node, ancestors, scope, ctx, inCond); recordBinding(node.left, node.right, scope, true, node.operator, inCond); if (node.left && node.left.type !== 'Identifier') walk(node.left, node, ancestors, scope, ctx, inCond); return; }
    if (node.type === 'TryStatement') {
      const tryScope = createScope(scope, undefined, false, !node.handler || stmtAlwaysExits(node.handler.body));
      walk(node.block.body, node.block, ancestors, tryScope, ctx, false);
      if (node.handler) walk(node.handler, node, ancestors, scope, ctx, false);
      if (node.finalizer) walk(node.finalizer, node, ancestors, scope, ctx, false);
      return;
    }
    if (node.type === 'SwitchCase') { if (node.test) walk(node.test, node, ancestors, scope, ctx, true); walk(node.consequent, node, ancestors, createScope(scope), ctx, false); return; }
    if (node.type === 'IfStatement') {
      const seed = (want) => { const sc = createScope(scope); for (const id of extractBranchTruthiness(node.test, want)) sc.truthyVars.set(id, true); return sc; };
      walk(node.test, node, ancestors, scope, ctx, inCond);
      walk(node.consequent, node, ancestors, seed(true), ctx, false);
      if (node.alternate) walk(node.alternate, node, ancestors, seed(false), ctx, false);
      const sepTarget = ifGuardsSepTermination(node, scope, guardHelpers);
      if (sepTarget) {
        const { owner, canProp } = findOwnerScope(scope, sepTarget, inCond);
        scope.sepTerminated.set(sepTarget, true); scope.nullableSepTerminated.set(sepTarget, false); owner.dirVars.set(sepTarget, true);
        if (canProp) { owner.sepTerminated.set(sepTarget, true); owner.nullableSepTerminated.set(sepTarget, false); owner.sepTainted.set(sepTarget, false); }
      }
      if (!node.alternate && stmtAlwaysExits(node.consequent)) for (const id of extractBranchTruthiness(node.test, false)) scope.truthyVars.set(id, true);
      return;
    }
    if (node.type === 'LogicalExpression') { if (node.operator === '&&') collectAndGuards(node, scope); walk(node.left, node, ancestors, scope, ctx, inCond); walk(node.right, node, ancestors, scope, ctx, true); return; }
    if (node.type === 'ConditionalExpression') {
      const seed = (want) => { const sc = createScope(scope); for (const id of extractBranchTruthiness(node.test, want)) sc.truthyVars.set(id, true); return sc; };
      walk(node.test, node, ancestors, scope, ctx, inCond);
      walk(node.consequent, node, ancestors, seed(true), ctx, true); walk(node.alternate, node, ancestors, seed(false), ctx, true); return;
    }
    if (['WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement'].includes(node.type)) {
      for (const k of ['init', 'test', 'update', 'left', 'right']) if (node[k]) walk(node[k], node, ancestors, scope, ctx, k === 'update' ? true : inCond);
      walk(node.body, node, ancestors, createScope(scope), ctx, false); return;
    }
    if (node.type === 'ForOfStatement') {
      const id = node.left.type === 'VariableDeclaration' && node.left.declarations[0] && node.left.declarations[0].id.type === 'Identifier' ? node.left.declarations[0].id.name : idOrProp(node.left);
      walk(node.right, node, ancestors, scope, ctx, inCond); walk(node.body, node, ancestors, bindIterVar(node.right, id, scope), ctx, false); return;
    }
    if (node.type === 'CallExpression') {
      recordCallGuards(node, scope);
      if (node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.name === 'startsWith') checkStartsWith(node, parent, ancestors.slice(0, -1), scope, ctx);
      if (node.callee.type === 'MemberExpression' && !node.callee.computed && ITER_METHODS.has(node.callee.property.name)
        && node.arguments[0] && (node.arguments[0].type === 'ArrowFunctionExpression' || node.arguments[0].type === 'FunctionExpression')) {
        walk(node.callee, node, ancestors, scope, ctx, inCond);
        const cb = node.arguments[0]; const p0 = cb.params[0];
        const iterScope = bindIterVar(node.callee.object, p0 && p0.type === 'Identifier' ? p0.name : null, scope);
        const cbSinks = scanFsSinks(cb.body, false, scope);
        const inheritSink = Boolean(scope.fnMeta && (scope.fnMeta.directSink || scope.fnMeta.hasFsSink));
        iterScope.fnMeta = { isFn: true, hasFsSink: inheritSink || cbSinks.any, directSink: Boolean(scope.fnMeta && scope.fnMeta.directSink) || cbSinks.direct };
        walk(cb.body, cb, ancestors, iterScope, ctx, false);
        for (let i = 1; i < node.arguments.length; i += 1) walk(node.arguments[i], node, ancestors, scope, ctx, inCond);
        return;
      }
    }
    const isFn = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type);
    const parentDirect = Boolean(scope.fnMeta && scope.fnMeta.isFn && scope.fnMeta.directSink);
    const fnSinks = isFn ? scanFsSinks(node.body, false, scope) : null;
    const fnMeta = isFn ? { isFn: true, hasFsSink: parentDirect || fnSinks.any, directSink: parentDirect || fnSinks.direct } : undefined;
    const nextScope = (isFn || node.type === 'BlockStatement') ? createScope(scope, fnMeta, isFn, false) : scope;
    if (isFn && Array.isArray(node.params)) {
      const proof = ctx.helperProofs && ctx.helperProofs.get(node);
      for (let i = 0; i < node.params.length; i += 1) {
        const pn = paramNameOf(node.params[i]);
        if (!pn) continue;
        nextScope.declared.add(pn);
        clearVarState(nextScope, pn, true);
        if (proof && proof.normParams.has(i)) { nextScope.normalized.set(pn, true); nextScope.tainted.set(pn, false); nextScope.pathVars.set(pn, true); }
        if (proof && proof.sepParams.has(i)) { nextScope.sepTerminated.set(pn, true); nextScope.sepTainted.set(pn, false); }
        else if (proof && proof.nullableSepParams.has(i)) nextScope.nullableSepTerminated.set(pn, true);
      }
    }
    for (const key of Object.keys(node)) if (key !== 'loc' && key !== 'start' && key !== 'end' && key !== 'range' && node[key] && typeof node[key] === 'object') walk(node[key], node, ancestors, nextScope, ctx, isFn ? false : inCond);
  } finally { ancestors.pop(); }
}
const guardHelpers = {
  memberPath, hasInScope, samePrefixExpr, createScope, idOrProp, isDirLikeName,
  isNormalizationExpr, recordBinding, stmtAlwaysExits, findOwnerScope, clearVarState,
};

function analyzePathPrefixAllowlist(source, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const filePath = String(opts.filePath || opts.filename || '');
  const parsed = parseSourceAst(source, opts);
  if (!parsed.ok) return { status: 'not_checked', checked: false, unparsed: true, reason: parsed.reason, error: parsed.error || null, filePath, findings: [] };
  const rootScope = createScope(null, { isFn: false, hasFsSink: false });
  for (const stmt of (parsed.ast.body || [])) {
    if (stmt.type === 'ImportDeclaration') bindImportDecl(stmt, rootScope);
    else if (stmt.type === 'VariableDeclaration') for (const d of stmt.declarations || []) visitDestructuredModule(d.id, d.init, (nm, k) => rootScope.sinkMods.set(nm, k), (k, imp, loc) => bindModuleExport(rootScope, k, imp, loc));
  }
  const rootSinks = scanFsSinks(parsed.ast, true, rootScope);
  rootScope.fnMeta = { isFn: false, hasFsSink: rootSinks.any, directSink: rootSinks.direct };
  const { helperProofs } = collectModuleHelperProofs(parsed.ast, rootScope, guardHelpers);
  const ctx = { findings: [], sourceMap: parsed.sourceMap || null, helperProofs };
  walk(parsed.ast, null, [], rootScope, ctx, false);
  return { status: ctx.findings.length > 0 ? 'warning' : 'passed', checked: true, unparsed: false, filePath, findings: ctx.findings };
}
module.exports = { RULE_ID, analyzePathPrefixAllowlist };
