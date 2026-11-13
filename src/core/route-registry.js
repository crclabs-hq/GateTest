/**
 * Route registry — the ONE definition (Doctrine 4) of "which HTTP routes does
 * this repository register", shared by deployContract and deployScriptValidator.
 *
 * It reads `<identifier>.<get|post|put|patch|delete|all|use|route>('/path', …)`
 * on ANY identifier that is not a known HTTP client (so `health.get("/readyz")`,
 * `status.get("/status")`, `apiRouter.get(…)` are seen, not only `app.get`),
 * chained registrations (`.get('/a', h).post('/a', h)`), Fastify `route({url})`,
 * mount prefixes (`app.use('/x', ident)`, `.route('/x', ident)`, Hono
 * `.basePath`), and file-system routes (Next.js `app/**\/route.*`, `pages/api`).
 *
 * It also says how far to trust itself. `assessRegistry` returns `complete`
 * (every registration seen was a literal path), `incomplete` (a dynamic
 * registration, another language's sources, decorators or an autoloader were
 * seen: the table may be missing routes) or `unchecked` (none or too few routes
 * for the size of the app). A "URL matches no route" finding is an ERROR only
 * when the registry is complete.
 */

'use strict';

const fs = require('fs');
const { repoRelative } = require('./repo-path');

const VERBS = 'get|post|put|patch|delete|all|head|options';
// Receivers that are HTTP CLIENTS (or maps), never route tables.
const CLIENTS = new Set([
  'axios', 'api', 'http', 'https', 'request', 'supertest', 'fetch', 'client', '$', 'page', 'cy', 'got', 'ky', 'superagent',
  'agent', 'res', 'req', 'response', 'ctx', 'window', 'document', 'headers', 'params', 'searchParams', 'cache', 'map', 'redis',
  'localStorage', 'sessionStorage', 'cookies', 'session', 'env', 'process', 'config', 'store',
  // test doubles (they take a path and a canned response, they serve nothing)
  'rest', 'graphql', 'fetchMock', 'nock', 'mock', 'msw', 'jQuery',
]);
const ID = '[A-Za-z_$][\\w$]*';
const ROUTE_CALL = new RegExp(`(?<![\\w$.)\\]])(${ID})\\s*\\.\\s*(${VERBS}|use|route)\\s*\\(\\s*(['"\`])(\\/[^'"\`\\n]*)\\3\\s*([,)])`, 'g');
const CHAIN_CALL = new RegExp(`\\)\\s*\\.\\s*(?:${VERBS})\\s*\\(\\s*(['"\`])(\\/[^'"\`\\n]*)\\1\\s*,`, 'g');
const ROUTE_OBJECT = /\.route\(\s*\{[^}]*?\burl\s*:\s*(['"`])(\/[^'"`\n]*)\1/g;
const KNOWN_FACTORY = '(?:express\\s*\\(|(?:express\\s*\\.\\s*)?Router\\s*\\(|(?:Open[Aa][Pp][Ii])?Hono\\b|[Ff]astify\\s*\\(|Elysia\\b|Koa\\b|KoaRouter\\b|createRouter\\s*\\(|createApp\\s*\\(|polka\\s*\\(|restify\\s*\\.\\s*createServer|connect\\s*\\()';
// `const x = <factory>(...)`; a local factory (`makeRouter`) is added per scan.
const declRegex = (factories) => new RegExp(`(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*(?:await\\s+)?(?:new\\s+)?(?:${[KNOWN_FACTORY, ...[...factories].map((f) => `${f}\\s*\\(`)].join('|')})`, 'g');
// A local factory: a function whose body returns a known router factory's result.
const LOCAL_FACTORY_FN = new RegExp(`function\\s+(${ID})\\s*\\([^)]*\\)\\s*(?::[^{]+)?\\{[^}]*?\\breturn\\s+(?:new\\s+)?${KNOWN_FACTORY}`, 'g');
const LOCAL_FACTORY_ARROW = new RegExp(`(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>\\s*(?:\\{[^}]*?\\breturn\\s+)?(?:new\\s+)?${KNOWN_FACTORY}`, 'g');
// A registration whose path is not a literal: `app.get(path, h)`, `` app.get(`/x/${y}`, h) ``.
const DYNAMIC_CALL = new RegExp(`(?<![\\w$.)\\]])(${ID})\\s*\\.\\s*(?:get|post|put|patch|delete|all)\\s*\\(\\s*(?:\`[^\`\\n]*\\$\\{|${ID}(?:\\.${ID})*\\s*,)`, 'g');
// A receiver is a ROUTER only with evidence: a conventional router name, assigned
// from a known factory in the file, mounted somewhere in the repo
// (`app.use('/x', ident)`, `.route('/x', ident)`, `.register(ident)`), or given a
// handler that is a function taking a request/response-shaped parameter. A data
// store or a test double that happens to have a `.get('/health', 1)` is none of
// these and registers nothing.
const CONVENTIONAL_ROUTER = /^(?:app|server|router|fastify|hono|routes?|\w+Router|\w+Routes)$/;
const REQUEST_HANDLER = /^\s*(?:async\s*)?(?:function\s*\w*\s*)?\(\s*(?:\{[^)]*\}|(?:req|request|_req|ctx|c|context|event|ev)\b[^)]*)\)\s*(?:=>|\{)|^\s*(?:async\s*)?(?:req|request|ctx|c)\s*=>/;
const MOUNTED_IDENT = new RegExp(`\\.\\s*(?:use|route|register)\\s*\\(\\s*(?:(['"\`])[^'"\`\\n]*\\1\\s*,\\s*)?(${ID})\\s*[,)]`, 'g');
const DECORATOR_ROUTES = /@(?:Controller|Get|Post|Put|Patch|Delete)\s*\(/;
const AUTOLOAD = /autoload|require-all|requireDirectory|readdirSync\([^)]*(?:route|controller)/i;
// Base path / prefix detection (strict: used by the basePath-mismatch check)
const HONO_BASE   = /\.basePath\s*\(\s*['"`]([^'"`]+)/g;
const EXPRESS_USE = /(?:app|server)\.use\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*(?:router|[a-zA-Z]+Router)/g;
const FASTIFY_PRE = /fastify\.register\s*\([^,]+,\s*\{[^}]*prefix\s*:\s*['"`]([^'"`]+)/g;

const SOURCE_EXTS = ['.js', '.ts', '.mjs', '.cjs', '.jsx', '.tsx'];
const OTHER_LANG_EXTS = ['.py', '.go', '.java', '.rb', '.php', '.cs', '.kt', '.rs', '.ex', '.swift'];

// Code with comments removed: a commented-out route is not a route. The `://`
// guard keeps URLs inside strings intact.
function stripComments(content) {
  return content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

// File-system routes: Next.js App Router `app/**/route.ts`, Pages `pages/api/**`.
function fileSystemRoute(rel) {
  const p = rel.replace(/\\/g, '/');
  const app = /(?:^|\/)app\/(?:(.*)\/)?route\.[jt]sx?$/.exec(p);
  if (app) return '/' + (app[1] || '').replace(/(^|\/)\([^/)]*\)(?=\/|$)/g, '').replace(/^\/+|\/+$/g, '');
  const pages = /(?:^|\/)pages\/(api\/.+)\.[jt]sx?$/.exec(p);
  return pages ? '/' + pages[1].replace(/\/index$/, '') : null;
}

function record(map, route, file) {
  if (!map.has(route)) map.set(route, new Set());
  map.get(route).add(file);
}

function scanFile(content, file, out) {
  const code = stripComments(content);
  const routers = new Set();
  let m;
  const decl = declRegex(out.factories);
  while ((m = decl.exec(code)) !== null) routers.add(m[1]);
  const isRouter = (ident) => CONVENTIONAL_ROUTER.test(ident) || routers.has(ident) || out.mounted.has(ident);

  ROUTE_CALL.lastIndex = 0;
  while ((m = ROUTE_CALL.exec(code)) !== null) {
    const [, ident, verb, , route, follow] = m;
    // A name on the client list (`api`, `h`...) is still a router with FACTORY or MOUNT evidence.
    if (CLIENTS.has(ident) && !routers.has(ident) && !out.mounted.has(ident)) continue;
    const after = code.slice(m.index + m[0].length, m.index + m[0].length + 200);
    if (verb === 'use' || verb === 'route') {
      if (follow === ',') {
        out.mounts.add(route.replace(/\/$/, '') || '/');
        // `app.use('/health', handler())` is a route; `app.use('/api', router)` only mounts one.
        const bareIdent = /^\s*[A-Za-z_$][\w$.]*\s*[,)]/.test(after);
        if (verb === 'use' && !bareIdent && isRouter(ident)) { record(out.routes, route, file); record(out.routes, route.replace(/\/$/, '') + '/*', file); }
      } else if (verb === 'route' && isRouter(ident)) record(out.routes, route, file); // router.route('/x').get(...)
    } else if (follow === ',' ? (isRouter(ident) || REQUEST_HANDLER.test(after)) : isRouter(ident)) record(out.routes, route, file);
  }
  CHAIN_CALL.lastIndex = 0;
  while ((m = CHAIN_CALL.exec(code)) !== null) {
    const handler = code.slice(m.index + m[0].length, m.index + m[0].length + 200);
    if (REQUEST_HANDLER.test(handler) || routers.size > 0 || /\b(?:app|router|express|fastify|Hono)\b/.test(code)) record(out.routes, m[2], file);
  }
  ROUTE_OBJECT.lastIndex = 0;
  while ((m = ROUTE_OBJECT.exec(code)) !== null) record(out.routes, m[2], file);

  DYNAMIC_CALL.lastIndex = 0;
  while ((m = DYNAMIC_CALL.exec(code)) !== null) {
    if (!CLIENTS.has(m[1])) { out.incomplete.add('a route is registered with a non-literal path'); break; }
  }
  if (DECORATOR_ROUTES.test(code)) out.incomplete.add('decorator-declared routes (@Get/@Controller) are not indexed');
  if (AUTOLOAD.test(code)) out.incomplete.add('routes may be loaded from a directory at runtime');
  scanBases(code, file, out);
}

function scanBases(code, file, out) {
  for (const pattern of [HONO_BASE, EXPRESS_USE, FASTIFY_PRE]) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(code)) !== null) {
      if (!m[1] || m[1] === '/') continue;
      out.bases.add(m[1]);
      if (!out.baseFiles.has(m[1])) out.baseFiles.set(m[1], []);
      out.baseFiles.get(m[1]).push({ file, text: code, viaUse: pattern !== HONO_BASE });
      out.mounts.add(m[1].replace(/\/$/, ''));
    }
  }
}

/**
 * Discover the repository's routes. `mod` is a BaseModule (its `_collectFiles`
 * and `_isTestPath` are the one walk and the one test-path definition).
 */
function discoverRoutes(mod, root) {
  VARIANTS.clear();
  const out = { routes: new Map(), bases: new Set(), baseFiles: new Map(), mounts: new Set(), incomplete: new Set(), sourceFiles: 0, fsRoutes: 0, mounted: new Set(), factories: new Set() };
  const files = mod._collectFiles(root, SOURCE_EXTS).filter((f) => !mod._isTestPath(repoRelative(root, f)));
  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; /* error-ok — an unreadable file registers nothing */ } };
  // Pass 1: which identifiers are mounted as routers anywhere in the repo.
  for (const file of files) {
    const code = stripComments(read(file));
    MOUNTED_IDENT.lastIndex = 0;
    let m;
    while ((m = MOUNTED_IDENT.exec(code)) !== null) out.mounted.add(m[2]);
    for (const re of [LOCAL_FACTORY_FN, LOCAL_FACTORY_ARROW]) {
      re.lastIndex = 0;
      while ((m = re.exec(code)) !== null) out.factories.add(m[1]);
    }
  }
  // Pass 2: the routes.
  for (const file of files) {
    out.sourceFiles++;
    const fsRoute = fileSystemRoute(repoRelative(root, file));
    if (fsRoute !== null) { record(out.routes, fsRoute, file); out.fsRoutes++; }
    scanFile(read(file), file, out);
  }
  const others = mod._collectFiles(root, OTHER_LANG_EXTS).filter((f) => !mod._isTestPath(repoRelative(root, f)));
  if (others.length >= 5) out.incomplete.add(`${others.length} non-JavaScript source files: routes in other languages are not indexed`);
  return {
    routes: [...out.routes.keys()], routeFiles: out.routes, bases: [...out.bases], baseFiles: out.baseFiles,
    mounts: [...out.mounts], incomplete: [...out.incomplete], sourceFiles: out.sourceFiles, fsRoutes: out.fsRoutes,
  };
}

/** Every route also reachable under each mount prefix. */
function expandRoutes(routes, mounts) {
  const expanded = new Set(routes);
  for (const base of mounts) {
    for (const r of routes) expanded.add(base + (r.startsWith('/') ? r : '/' + r));
  }
  return [...expanded];
}

/**
 * `complete` | `incomplete` | `unchecked`, with the reason in words. Only a
 * `complete` registry may turn "no route matches" into an error.
 */
function assessRegistry(d) {
  const n = d.routes.length;
  if (n === 0) return { state: 'unchecked', reason: `no route registrations were found in ${d.sourceFiles} JavaScript/TypeScript source file(s), so the route table cannot be compared` };
  // File-system routes (Next.js `app/**/route.ts`, `pages/api`) are KNOWN in full: every route file was
  // listed, so a Next app with 80 component files and 2 route files is not "sparse".
  if (!d.fsRoutes && d.sourceFiles >= 25 && n < 10 && n * 20 < d.sourceFiles) {
    return { state: 'unchecked', reason: `only ${n} route(s) were found in ${d.sourceFiles} source files: the route table is too sparse to compare against` };
  }
  if (d.incomplete.length > 0) {
    return { state: 'incomplete', reason: `the route table may be incomplete (${n} route(s) found; ${d.incomplete.join('; ')})` };
  }
  return { state: 'complete', reason: '' };
}

// ─── segment matching ─────────────────────────────────────────────────────

// Express 5 optional groups `{/:id}` and Express 4 optional params `:id?`,
// `:id(\d+)?` expand into the routes with and without them.
function variantsOf(route) {
  const out = new Set();
  const walk = (segs, i, acc, depth) => {
    if (i === segs.length) { out.add(acc.join('/')); return; }
    const s = segs[i];
    if (/^:\w+(?:\([^)]*\))?\?$/.test(s) && depth < 8) {
      walk(segs, i + 1, acc, depth + 1);
      walk(segs, i + 1, [...acc, s.slice(0, -1)], depth + 1);
    } else walk(segs, i + 1, [...acc, s], depth);
  };
  const braces = (r, depth) => {
    const m = /\{([^{}]*[/:.*][^{}]*)\}/.exec(r);
    if (!m || depth > 6) { walk(r.split('/').filter(Boolean), 0, [], 0); return; }
    braces(r.slice(0, m.index) + r.slice(m.index + m[0].length), depth + 1);
    braces(r.slice(0, m.index) + m[1] + r.slice(m.index + m[0].length), depth + 1);
  };
  braces(route, 0);
  return [...out];
}

const CATCH_ALL = /^(?:\*\*?|\*\w+|:\w+[*+]|\(\.\*\)|\[\[?\.\.\.[^\]]+\]\]?)$/;

// A route segment as a regex over ONE URL segment (params, wildcards, `.:ext`).
function segmentRegex(seg) {
  let re = '';
  for (let i = 0; i < seg.length;) {
    const rest = seg.slice(i);
    let m;
    if ((m = /^:\w+(\([^)]*\))?[?*+]?/.exec(rest))) { re += m[1] ? `(?:${m[1].slice(1, -1)})` : '[^/]+'; i += m[0].length; }
    else if ((m = /^\[[^\]]+\]|^\{[^}]+\}/.exec(rest))) { re += '[^/]+'; i += m[0].length; }
    else if (rest[0] === '*') { re += '.*'; i++; }
    else { re += rest[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); i++; }
  }
  return new RegExp(`^${re}$`);
}

function segmentsMatch(u, r) {
  for (let i = 0; i < r.length; i++) {
    if (CATCH_ALL.test(r[i]) && i === r.length - 1) return u.length >= i;
    if (i >= u.length) return false;
    if (r[i] !== u[i] && !(/[:*[{(]/.test(r[i]) && segmentRegex(r[i]).test(u[i]))) return false;
  }
  return u.length === r.length;
}

/**
 * Does `route` serve `urlPath`? SEGMENT by segment: equal, or a parameter /
 * wildcard / optional segment, or a catch-all for the rest. A string prefix
 * matched `/healthz` to route `/health` and EVERY path to `app.get('/')`.
 */
const VARIANTS = new Map();
function pathMatches(urlPath, route) {
  const u = urlPath.split('/').filter(Boolean);
  if (!VARIANTS.has(route)) VARIANTS.set(route, variantsOf(route).map((v) => v.split('/').filter(Boolean)));
  return VARIANTS.get(route).some((v) => segmentsMatch(u, v));
}

module.exports = { discoverRoutes, expandRoutes, assessRegistry, pathMatches, fileSystemRoute };
