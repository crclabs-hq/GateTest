'use strict';
/**
 * AST-backed analyzer for path-prefix allow-list bypasses (GT-F.144).
 * Flags `.startsWith(...)` checks on path/specifier inputs lacking prior
 * normalization/validation or missing a trailing path separator.
 */
const path = require('path');

const RULE_ID = 'security:path-prefix-allowlist';
const TS_EXTS = new Set(['.ts', '.mts', '.cts']);
const JSX_EXTS = new Set(['.tsx', '.jsx']);
const PATH_MODULES = new Set(['path', 'node:path', 'path/posix', 'node:path/posix', 'path/win32', 'node:path/win32']);
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const PATH_NORM_NAMES = new Set(['resolve', 'normalize', 'relative']);
const PATH_SINK_NAMES = new Set(['join', 'resolve', 'normalize']);
const FS_NORM_NAMES = new Set(['realpathSync', 'realpath']);
const NORM_METHODS = new Set('path.resolve path.normalize path.relative path.posix.resolve path.posix.normalize path.posix.relative path.win32.resolve path.win32.normalize path.win32.relative fs.realpathSync fs.realpathSync.native fs.promises.realpath realpathSync realpath'.split(' '));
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
  parent, fnMeta: fnMeta || (parent ? parent.fnMeta : null), isFn, canProp,
  normalized: new Map(), tainted: new Map(), sepTerminated: new Map(), sepTainted: new Map(),
  dotDotGuarded: new Map(), absGuarded: new Map(), pathVars: new Map(),
  allowlistIter: new Set(), allowlistArrays: new Set(), sepArrays: new Set(), splitAliases: new Map(),
  normFns: new Map(), absFns: new Map(), sepVars: new Map(), dirnameFns: new Map(), sinkFns: new Map(), sinkMods: new Map(),
});
function lookupInScope(scope, bag, name) { for (let s = scope; s; s = s.parent) if (s[bag].has(name)) return s[bag].get(name); return undefined; }
function hasInScope(scope, bag, name) {
  for (let s = scope; s; s = s.parent) { const b = s[bag]; if (b instanceof Map) { if (b.has(name)) return Boolean(b.get(name)); } else if (b.has(name)) return true; }
  return false;
}
function findOwnerScope(scope, name, inCond) {
  let canProp = !inCond;
  for (let s = scope; s; s = s.parent) {
    if (s.normalized.has(name) || s.tainted.has(name) || s.sepTerminated.has(name) || s.dotDotGuarded.has(name)
      || s.absGuarded.has(name) || s.allowlistArrays.has(name) || s.sepArrays.has(name) || s.splitAliases.has(name)) return { owner: s, canProp };
    if (s.isFn || !s.canProp) canProp = false;
  }
  return { owner: scope, canProp: false };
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
function isSepExpr(node, scope) {
  if (!node) return false;
  if (node.type === 'Literal' && (node.value === '/' || node.value === '\\')) return true;
  const mp = memberPath(node);
  return Boolean(mp && (['path.sep', 'path.posix.sep', 'path.win32.sep', 'sep'].includes(mp) || (scope && hasInScope(scope, 'sepVars', mp))));
}
function endsWithSepTarget(test, scope) {
  if (!test) return null;
  if (test.type === 'UnaryExpression' && test.operator === '!') {
    const inner = endsWithSepTarget(test.argument, scope);
    return inner && !inner.negated ? { target: inner.target, negated: true } : null;
  }
  if (test.type === 'CallExpression' && test.callee.type === 'MemberExpression' && !test.callee.computed
    && test.callee.property.name === 'endsWith' && isSepExpr(test.arguments[0], scope)) {
    const mp = memberPath(test.callee.object);
    return mp ? { target: mp, negated: false } : null;
  }
  if (test.type === 'LogicalExpression' && test.operator === '||') {
    const l = endsWithSepTarget(test.left, scope); const r = endsWithSepTarget(test.right, scope);
    if (l && r && !l.negated && !r.negated && l.target === r.target) return l;
  }
  return null;
}
function isSepTerminatedExpr(node, scope) {
  if (!node) return false;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value.endsWith('/') || node.value.endsWith('\\');
  if (node.type === 'Identifier') return hasInScope(scope, 'sepTerminated', node.name);
  if (node.type === 'BinaryExpression' && node.operator === '+') return isSepExpr(node.right, scope);
  if (node.type === 'TemplateLiteral') {
    const cooked = (node.quasis[node.quasis.length - 1] && node.quasis[node.quasis.length - 1].value.cooked) || '';
    return cooked.endsWith('/') || cooked.endsWith('\\') || (cooked === '' && node.expressions.length > 0 && isSepExpr(node.expressions[node.expressions.length - 1], scope));
  }
  if (node.type === 'ConditionalExpression') {
    const ew = endsWithSepTarget(node.test, scope);
    if (ew) {
      const keep = ew.negated ? node.alternate : node.consequent;
      const append = ew.negated ? node.consequent : node.alternate;
      if ((memberPath(keep) === ew.target || isSepTerminatedExpr(keep, scope)) && isSepTerminatedExpr(append, scope)) return true;
    }
    return isSepTerminatedExpr(node.consequent, scope) && isSepTerminatedExpr(node.alternate, scope);
  }
  return false;
}
function isNormalizationExpr(node, scope) {
  const inner = node && node.type === 'AwaitExpression' ? node.argument : node;
  if (!inner) return false;
  if (inner.type === 'NewExpression' && memberPath(inner.callee) === 'URL') return true;
  if (inner.type === 'Identifier') return hasInScope(scope, 'normalized', inner.name);
  if (inner.type === 'MemberExpression' && !inner.computed) return isNormalizationExpr(inner.object, scope);
  if (inner.type !== 'CallExpression') return false;
  const mp = memberPath(inner.callee);
  if (mp && (NORM_METHODS.has(mp) || hasInScope(scope, 'normFns', mp))) return true;
  if ((mp === 'path.dirname' || (mp && hasInScope(scope, 'dirnameFns', mp))) && isNormalizationExpr(inner.arguments[0], scope)) return true;
  if (inner.callee.type === 'MemberExpression' && !inner.callee.computed
    && CHAIN_METHODS.has(inner.callee.property.name) && isNormalizationExpr(inner.callee.object, scope)) return true;
  return /^(?:normalize|canonicalize|resolveSafe|parseSpecifier|parseImport|parsePath|cleanPath|sanitizePath)/i.test(mp ? mp.split('.').pop() : '');
}
function samePrefixExpr(a, b) {
  if (!a || !b) return false;
  return a.type === 'Literal' && b.type === 'Literal' ? a.value === b.value : Boolean(memberPath(a) && memberPath(a) === memberPath(b));
}
function isPrependAlternate(alt, arg, recvName) {
  if (!alt || !recvName) return false;
  if (alt.type === 'BinaryExpression' && alt.operator === '+') return samePrefixExpr(alt.left, arg) && alt.right.type === 'Identifier' && alt.right.name === recvName;
  if (alt.type === 'TemplateLiteral' && alt.expressions.length >= 1) {
    const last = alt.expressions[alt.expressions.length - 1];
    const tail = (alt.quasis[alt.quasis.length - 1] && alt.quasis[alt.quasis.length - 1].value.cooked) || '';
    if (last.type !== 'Identifier' || last.name !== recvName || tail !== '') return false;
    if (alt.expressions.length === 1 && arg.type === 'Literal') return (alt.quasis[0] && alt.quasis[0].value.cooked) === arg.value;
    if (alt.expressions.length === 2 && (alt.quasis[0].value.cooked || '') === '' && (alt.quasis[1].value.cooked || '') === '') return samePrefixExpr(alt.expressions[0], arg);
  }
  return false;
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
function stripTrailingSlashExpr(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string' && node.value.endsWith('/') && node.value.length >= 2) return { kind: 'lit', value: node.value.slice(0, -1) };
  if (node.type === 'BinaryExpression' && node.operator === '+' && node.right.type === 'Literal' && node.right.value === '/') return { kind: 'node', node: node.left };
  if (node.type === 'TemplateLiteral' && node.expressions.length === 1 && node.quasis[1] && node.quasis[1].value.cooked === '/') {
    const head = (node.quasis[0] && node.quasis[0].value.cooked) || '';
    return head === '' ? { kind: 'node', node: node.expressions[0] } : { kind: 'tpl', head, expr: node.expressions[0] };
  }
  return null;
}
function matchesBasePrefix(other, base) {
  if (!other || !base) return false;
  if (base.kind === 'lit') return other.type === 'Literal' && other.value === base.value;
  if (base.kind === 'node') return samePrefixExpr(other, base.node);
  return other.type === 'TemplateLiteral' && other.expressions.length === 1
    && ((other.quasis[0] && other.quasis[0].value.cooked) || '') === base.head
    && ((other.quasis[1] && other.quasis[1].value.cooked) || '') === ''
    && samePrefixExpr(other.expressions[0], base.expr);
}
function hasExactPrefixSibling(callNode, ancestors, recv, arg) {
  const base = stripTrailingSlashExpr(arg);
  if (!base || !ancestors || ancestors.length === 0) return false;
  let cur = callNode; let negated = false;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc.type === 'ChainExpression') { cur = anc; continue; }
    if (anc.type === 'UnaryExpression' && anc.operator === '!' && anc.argument === cur) { negated = !negated; cur = anc; continue; }
    if (anc.type === 'LogicalExpression' && ((negated && anc.operator === '&&') || (!negated && anc.operator === '||'))) {
      const targetOp = negated ? ['!==', '!='] : ['===', '=='];
      const queue = [anc.left === cur ? anc.right : anc.left];
      while (queue.length > 0) {
        const part = queue.pop();
        if (!part) continue;
        if (part.type === 'LogicalExpression' && part.operator === anc.operator) { queue.push(part.left, part.right); continue; }
        if (part.type === 'BinaryExpression' && targetOp.includes(part.operator)
          && ((samePrefixExpr(part.left, recv) && matchesBasePrefix(part.right, base)) || (samePrefixExpr(part.right, recv) && matchesBasePrefix(part.left, base)))) return true;
      }
      cur = anc; continue;
    }
    break;
  }
  return false;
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
  return hasExactPrefixSibling(node, ancestors, recv, arg);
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
  if (!idNode || idNode.type !== 'Identifier') return;
  const name = idNode.name; const plus = isAssign && operator === '+=';
  if (!isAssign) visitDestructuredModule(idNode, initNode, (nm, k) => scope.sinkMods.set(nm, k), () => {});
  const { owner, canProp } = isAssign ? findOwnerScope(scope, name, inCond) : { owner: scope, canProp: true };
  const isNorm = plus ? (isSepExpr(initNode, scope) && hasInScope(scope, 'normalized', name)) : Boolean(initNode && isNormalizationExpr(initNode, scope));
  const isSep = plus ? isSepExpr(initNode, scope) : Boolean(initNode && isSepTerminatedExpr(initNode, scope));
  if (!isAssign) {
    const empty = isEmptyInit(initNode);
    scope.normalized.set(name, isNorm); scope.sepTerminated.set(name, isSep); scope.pathVars.set(name, isNorm);
    scope.tainted.set(name, !isNorm && !empty); scope.sepTainted.set(name, !isSep && !empty);
    scope.dotDotGuarded.set(name, false); scope.absGuarded.set(name, false);
  } else {
    if (canProp || owner !== scope) { scope.normalized.set(name, isNorm); scope.sepTerminated.set(name, isSep); if (isNorm) scope.pathVars.set(name, true); }
    if (isNorm) { owner.pathVars.set(name, true); if (canProp) { owner.normalized.set(name, true); owner.tainted.set(name, false); } }
    else { owner.normalized.set(name, false); owner.tainted.set(name, true); scope.normalized.set(name, false); }
    if (isSep) { if (canProp) { owner.sepTerminated.set(name, true); owner.sepTainted.set(name, false); } }
    else { owner.sepTerminated.set(name, false); owner.sepTainted.set(name, true); scope.sepTerminated.set(name, false); }
    if (!isNorm) { owner.dotDotGuarded.set(name, false); owner.absGuarded.set(name, false); scope.dotDotGuarded.set(name, false); scope.absGuarded.set(name, false); }
    for (const s of [owner, scope]) { s.splitAliases.delete(name); s.allowlistArrays.delete(name); s.sepArrays.delete(name); }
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
    && parent.consequent.type === 'Identifier' && parent.consequent.name === recvName && isPrependAlternate(parent.alternate, arg, recvName)) return;
  if (arg.type === 'BinaryExpression' && arg.left.type === 'Literal' && arg.left.value === '..') return;
  const litCls = arg.type === 'Literal' ? classifyLiteralPrefix(arg.value) : null;
  if (litCls === 'excluded') return;
  const isIterArg = arg.type === 'Identifier' && hasInScope(scope, 'allowlistIter', arg.name);
  const argName = idOrProp(arg);
  const isDirArg = Boolean((argName && isDirLikeName(argName)) || isSepTerminatedExpr(arg, scope) || isNormalizationExpr(arg, scope));
  const hasFsSink = Boolean(scope.fnMeta && scope.fnMeta.hasFsSink);
  const recvPathLike = normalized || Boolean(recvName && (isPathLikeName(recvName) || hasInScope(scope, 'pathVars', recvName) || (hasFsSink && isUrlRouteName(recvName))));
  if (!(litCls === 'strong-sep' || (recvPathLike && (litCls === 'path-sep' || litCls === 'path-nosep' || isIterArg || isDirArg)))) return;
  const guarded = Boolean(recvName && hasInScope(scope, 'dotDotGuarded', recvName) && hasInScope(scope, 'absGuarded', recvName));
  const sepSafe = isSepTerminatedExpr(arg, scope) || litCls === 'path-sep' || litCls === 'strong-sep';
  if ((normalized || guarded) && sepSafe) return;
  if (isSafeHttpRouteCheck(node, ancestors, recv, recvName, arg, scope)) return;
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
      walk(node.test, node, ancestors, scope, ctx, inCond); walk(node.consequent, node, ancestors, createScope(scope), ctx, false);
      if (node.alternate) walk(node.alternate, node, ancestors, createScope(scope), ctx, false); return;
    }
    if (node.type === 'LogicalExpression') { if (node.operator === '&&') collectAndGuards(node, scope); walk(node.left, node, ancestors, scope, ctx, inCond); walk(node.right, node, ancestors, scope, ctx, true); return; }
    if (node.type === 'ConditionalExpression') { walk(node.test, node, ancestors, scope, ctx, inCond); walk(node.consequent, node, ancestors, createScope(scope), ctx, true); walk(node.alternate, node, ancestors, createScope(scope), ctx, true); return; }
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
    if (isFn && Array.isArray(node.params)) for (const p of node.params) if (p && p.type === 'Identifier') clearVarState(nextScope, p.name, true);
    for (const key of Object.keys(node)) if (key !== 'loc' && key !== 'start' && key !== 'end' && key !== 'range' && node[key] && typeof node[key] === 'object') walk(node[key], node, ancestors, nextScope, ctx, isFn ? false : inCond);
  } finally { ancestors.pop(); }
}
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
  const ctx = { findings: [], sourceMap: parsed.sourceMap || null };
  walk(parsed.ast, null, [], rootScope, ctx, false);
  return { status: ctx.findings.length > 0 ? 'warning' : 'passed', checked: true, unparsed: false, filePath, findings: ctx.findings };
}
module.exports = { RULE_ID, analyzePathPrefixAllowlist };
