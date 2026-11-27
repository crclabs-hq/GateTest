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
const path = require('path');
const { resolveImport, resolveImportTsEsm } = require('./import-graph');

// A relative import as written, or `./x.js` written for an `x.ts` on disk (TypeScript
// NodeNext / ESM). Without the second form every router of such an app looked unmounted,
// so its routes were compared with the spec without their prefix (found 2026-11-19:
// `app.route("/v1/delivery-reports", deliveryReports)` imported from "./routes/delivery-reports.js").
const resolveLocal = (dir, spec, fileSet) => resolveImport(dir, spec, fileSet) || resolveImportTsEsm(dir, spec, fileSet);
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
// An APP factory builds something that serves by itself (it can listen).
const APP_FACTORY = '(?:express\\s*\\(|(?:Open[Aa][Pp][Ii])?Hono\\b|[Ff]astify\\s*\\(|Elysia\\b|Koa\\b|createApp\\s*\\(|polka\\s*\\(|restify\\s*\\.\\s*createServer|connect\\s*\\()';
// A ROUTER factory builds something that only serves once it is mounted (or exported to be).
const ROUTER_FACTORY = '(?:(?:express\\s*\\.\\s*)?Router\\s*\\(|KoaRouter\\b|createRouter\\s*\\()';
const KNOWN_FACTORY = `(?:${APP_FACTORY}|${ROUTER_FACTORY})`;
// `const x = <factory>(...)`; a local factory (`makeRouter`) counts as a router factory.
const declRegex = (factories, kind) => {
  const alts = kind === 'app' ? [APP_FACTORY] : [ROUTER_FACTORY, ...[...factories].map((f) => `${f}\\s*\\(`)];
  return new RegExp(`(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*(?:await\\s+)?(?:new\\s+)?(?:${alts.join('|')})`, 'g');
};
// A local factory: a function whose body returns a known router factory's result.
const LOCAL_FACTORY_FN = new RegExp(`function\\s+(${ID})\\s*\\([^)]*\\)\\s*(?::[^{]+)?\\{[^}]*?\\breturn\\s+(?:new\\s+)?${KNOWN_FACTORY}`, 'g');
const LOCAL_FACTORY_EXPORT = new RegExp(`(?:module\\.)?exports\\.(${ID})\\s*=\\s*(?:async\\s*)?(?:function\\s*\\w*\\s*\\([^)]*\\)\\s*\\{[^}]*?\\breturn\\s+|\\([^)]*\\)\\s*=>\\s*(?:\\{[^}]*?\\breturn\\s+)?)(?:new\\s+)?${KNOWN_FACTORY}`, 'g');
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
const MOUNTED_IDENT = new RegExp(`\\.\\s*(?:use|route|register)\\s*\\(\\s*(?:(['"\`])[^'"\`\\n]*\\1\\s*,\\s*)?((?:(?:${ID}|\\[[^\\]]*\\])\\s*,\\s*)*${ID})\\s*[,)]`, 'g');
// Names a file exports: an exported router is mounted somewhere we may not resolve.
function exportedNames(code) {
  const out = new Set();
  const take = (list) => list.split(',').forEach((part) => { const n = /^\s*(?:(\w+)\s*:\s*)?(\w+)(?:\s+as\s+\w+)?\s*$/.exec(part); if (n) out.add(n[2]); });
  let m;
  const simple = new RegExp(`(?:module\\.)?exports(?:\\.\\w+)?\\s*=\\s*(${ID})\\s*[;\n]`, 'g');
  while ((m = simple.exec(code)) !== null) out.add(m[1]);
  const dflt = new RegExp(`export\\s+default\\s+(${ID})\\b`, 'g');
  while ((m = dflt.exec(code)) !== null) out.add(m[1]);
  const lists = /(?:export\s*\{([^}]*)\}|(?:module\.)?exports\s*=\s*\{([^}]*)\})/g;
  while ((m = lists.exec(code)) !== null) take(m[1] || m[2] || '');
  const decl = new RegExp(`export\\s+(?:const|let|var)\\s+(${ID})\\b`, 'g');
  while ((m = decl.exec(code)) !== null) out.add(m[1]);
  return out;
}

const DECORATOR_ROUTES = /@(?:Controller|Get|Post|Put|Patch|Delete)\s*\(/;
const AUTOLOAD = /autoload|require-all|requireDirectory|readdirSync\([^)]*(?:route|controller)/i;
// Base path / prefix detection (strict: used by the basePath-mismatch check)
const HONO_BASE   = /\.basePath\s*\(\s*['"`]([^'"`]+)/g;
const EXPRESS_USE = new RegExp(`(?:app|server)\\.use\\s*\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*,\\s*((?:(?:${ID}|\\[[^\\]]*\\])\\s*,\\s*)*${ID})\\s*[,)]`, 'g');
const FASTIFY_PRE = /fastify\.register\s*\([^,]+,\s*\{[^}]*prefix\s*:\s*['"`]([^'"`]+)/g;

const SOURCE_EXTS = ['.js', '.ts', '.mjs', '.cjs', '.jsx', '.tsx'];
const OTHER_LANG_EXTS = ['.py', '.go', '.java', '.rb', '.php', '.cs', '.kt', '.rs', '.ex', '.swift'];

// Code with comments removed: a commented-out route is not a route. The `://`
// guard keeps URLs inside strings intact.
//
// One pass, leftmost match wins, so each marker is read in the context it sits in (found
// 2026-11-19 on a customer server.ts, where both shapes swallowed live `app.route(...)` mounts):
//   - a `/*` inside a PATH STRING is not a comment: `app.use("/v1/reports/*", limiter)`;
//   - a `/*` inside a line comment is not a block comment: `// the /v1/reports/* mount below`.
// A path string is only: a quote, a `/` at once, no whitespace, the same quote closing it.
// Quotes are deliberately NOT paired in general: an apostrophe in JSX text or a quote inside a
// regex literal has no partner, and pairing it hid real comments behind it (review of PR 9273).
const PATH_STRING_OR_COMMENT = /(["'`])\/(?:(?!\1)[^\s\\])*\1|\/\*[\s\S]*?\*\/|(?<![:'"`\\])\/\/.*$/gm;
function stripComments(content) {
  return content.replace(PATH_STRING_OR_COMMENT, (m, quote) => (quote ? m : ''));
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

// A runtime-native server has no router object: the handler compares the request URL's pathname
// itself. Evidence is a server entry point or fetch-style handler in the file (`Bun.serve`, `Deno.serve`, `createServer`)
// AND the literal compared against a pathname (`url.pathname === "/status"`, a `switch` on it,
// `pathname.startsWith("/x/")`). A path string merely present in the file (a log line) is not one.
// Only a REAL server entry counts: `http`/`https`/`http2` `.createServer`, or a `createServer` imported from
// `node:http(s)`/`http2` (a bare `createServer` is also vite's).
const SERVER_ENTRY = /\b(?:Bun\.serve|Deno\.serve|(?:https?|http2)\.createServer)\s*\(|\bcreateServer\s*\(/g;
const NODE_HTTP_IMPORT = /(?:from\s*|require\s*\(\s*)['"](?:node:)?(?:https?|http2)['"]/;
// Text between matching brackets from `open` (linear; strings and regex literals are not parsed, so a
// brace inside one can end a span early or late: the span is a bound on where to look, not a parse).
function spanFrom(code, open, left = '{', right = '}') {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === left) depth++;
    else if (code[i] === right && --depth === 0) return code.slice(open, i + 1);
  }
  return code.slice(open, open + 4000);
}
/** Each server entry: its call span (inline handlers live in it) and the handler names in its HANDLER SLOT. */
function serverEntries(code) {
  const out = [];
  const nodeHttp = NODE_HTTP_IMPORT.test(code);
  let m;
  SERVER_ENTRY.lastIndex = 0;
  while ((m = SERVER_ENTRY.exec(code)) !== null) {
    if (m[0].startsWith('createServer') && !nodeHttp) continue;
    const call = spanFrom(code, m.index + m[0].length - 1, '(', ')');
    out.push({ call, names: handlerSlotNames(call) });
  }
  return out;
}
// The handler slot only: `fetch: X`, `fetch: (r) => X(r)`, `serve(X)`, `serve(opts, X)`, `serve(opts, (r) => X(r))`.
// Never a word from elsewhere in the call (`fetch`, `Response`, `port`, a parameter name).
const SLOT_ID = '([A-Za-z_$][\\w$]*)';
const ARROW_CALL = `(?:async\\s*)?(?:\\([\\w$,\\s:]*\\)|[\\w$]+)\\s*=>\\s*(?:await\\s+)?${SLOT_ID}\\s*\\(`;
const SLOT_PATTERNS = [
  new RegExp(`\\bfetch\\s*:\\s*${ARROW_CALL}`, 'g'),
  new RegExp(`\\bfetch\\s*:\\s*${SLOT_ID}\\s*[,}]`, 'g'),
  new RegExp(`^\\(\\s*${SLOT_ID}\\s*[,)]`, 'g'),
  new RegExp(`^\\([^(){}]*?,\\s*${SLOT_ID}\\s*\\)$`, 'g'),
  new RegExp(`^\\([^(){}]*?,\\s*${ARROW_CALL}`, 'g'),
  new RegExp(`^\\(\\s*${ARROW_CALL}`, 'g'),
];
const NEVER_A_HANDLER = new Set(['fetch', 'Response', 'Request', 'async', 'function', 'await', 'new']);
function handlerSlotNames(call) {
  const names = new Set();
  for (const re of SLOT_PATTERNS) {
    re.lastIndex = 0;
    for (const m of call.matchAll(re)) if (!NEVER_A_HANDLER.has(m[1])) names.add(m[1]);
  }
  return names;
}
/** Body of `function NAME(...) {...}` or `NAME = (...) => {...}`, or '' when it is not declared here. */
function functionBody(code, name) {
  const decl = new RegExp(`(?:function\\s+${name}\\s*\\(|\\b(?:const|let|var)\\s+${name}\\s*(?::[^=\\n]+)?=\\s*(?:async\\s*)?(?:function\\s*\\w*\\s*)?\\()`).exec(code);
  if (!decl) return '';
  const params = spanFrom(code, decl.index + decl[0].length - 1, '(', ')');
  const afterParams = decl.index + decl[0].length - 1 + params.length;
  const gap = /^\s*(?::[^{=]*)?(?:=>)?\s*/.exec(code.slice(afterParams, afterParams + 300))[0];
  const pos = afterParams + gap.length;
  return code[pos] === '{' ? spanFrom(code, pos) : code.slice(pos, pos + 400); // block body, or an expression-bodied arrow
}
/**
 * Pass 1b: which functions a scanned file's server entry serves. A same-file handler is read by name; a
 * handler IMPORTED into the server file (named import, relative path, via the import graph's own resolver)
 * qualifies in the file it is declared in. Re-exports are not followed: the handler stays unregistered.
 */
function noteServedHandlers(file, code, fileSet, qualified) {
  const entries = serverEntries(code);
  if (!entries.length) return;
  const add = (f, n) => { if (!qualified.has(f)) qualified.set(f, new Set()); qualified.get(f).add(n); };
  const imports = importBindings(code, path.dirname(file), fileSet);
  for (const { names } of entries) for (const n of names) {
    const edge = imports.get(n);
    if (edge && edge.name !== 'default' && edge.name !== '*') add(edge.file, edge.name);
    else if (!edge) add(file, n);
  }
}
const PATHNAME_ALIAS = new RegExp(`(?:const|let|var)\\s+(${ID})\\s*=\\s*[^;\\n]*?\\.pathname\\b|\\{\\s*pathname\\s*\\}\\s*=`, 'g');
/** Where a file's pathname comparisons count: its server-entry calls plus the bodies of the handlers served to one. */
function servedRegions(code, handlers) {
  const parts = serverEntries(code).map((e) => e.call);
  for (const h of handlers || []) parts.push(functionBody(code, h));
  return parts.join('\n');
}
function nativeServerRoutes(code, handlers) {
  code = servedRegions(code, handlers);
  if (!code) return [];
  const names = new Set(['pathname']);
  let m;
  PATHNAME_ALIAS.lastIndex = 0;
  while ((m = PATHNAME_ALIAS.exec(code)) !== null) if (m[1]) names.add(m[1]);
  const subject = `(?<![\\w$.])(?:(?!(?:window\\s*\\.\\s*)?location\\b)[\\w$.?]*\\.\\s*pathname|${[...names].join('|')})`;
  const lit = "(['\"`])(\\/[^'\"`\\s\\\\$]*)\\1";
  const found = [];
  for (const re of [new RegExp(`${subject}\\s*===?\\s*${lit}`, 'g'), new RegExp(`${lit}\\s*===?\\s*${subject}`, 'g')]) {
    while ((m = re.exec(code)) !== null) found.push(m[2]);
  }
  const starts = new RegExp(`${subject}\\s*\\.\\s*startsWith\\s*\\(\\s*${lit}`, 'g');
  while ((m = starts.exec(code)) !== null) found.push(`${m[2].replace(/\/+$/, '')}/*`);
  const sw = new RegExp(`switch\\s*\\(\\s*${subject}\\s*\\)\\s*\\{`, 'g');
  while ((m = sw.exec(code)) !== null) {
    const body = code.slice(m.index + m[0].length, m.index + m[0].length + 4000);
    const cs = /case\s+(['"`])(\/[^'"`\s\\$]*)\1\s*:/g;
    let c;
    while ((c = cs.exec(body)) !== null) found.push(c[2]);
  }
  return found;
}

function scanFile(content, file, out) {
  const code = stripComments(content);
  const routers = new Set();
  let m;
  const apps = new Set();
  const mountable = new Set();
  const appDecl = declRegex(out.factories, 'app');
  while ((m = appDecl.exec(code)) !== null) apps.add(m[1]);
  const routerDecl = declRegex(out.factories, 'router');
  while ((m = routerDecl.exec(code)) !== null) mountable.add(m[1]);
  for (const a of apps) routers.add(a);
  const exported = exportedNames(code);
  // A ROUTER-factory receiver registers only when it is mounted somewhere in the repo or exported from
  // its file; `const x = Router(); x.get('/healthz', h)` never used for anything serves nothing.
  const unmounted = (ident) => mountable.has(ident) && !apps.has(ident) && !CONVENTIONAL_ROUTER.test(ident) && !out.mounted.has(ident) && !exported.has(ident);
  const isRouter = (ident) => CONVENTIONAL_ROUTER.test(ident) || apps.has(ident) || mountable.has(ident) || out.mounted.has(ident);

  ROUTE_CALL.lastIndex = 0;
  while ((m = ROUTE_CALL.exec(code)) !== null) {
    const [, ident, verb, , route, follow] = m;
    // A name on the client list (`api`, `h`...) is still a router with FACTORY or MOUNT evidence.
    if (CLIENTS.has(ident) && !isRouter(ident)) continue;
    if (unmounted(ident)) continue;
    const after = code.slice(m.index + m[0].length, m.index + m[0].length + 200);
    if (verb === 'use' || verb === 'route') {
      if (follow === ',') {
        if (!isWildcardOnly(route)) out.mounts.add(route.replace(/\/$/, '') || '/');
        // `app.use('/health', handler())` is a route; `app.use('/api', router)` only mounts one.
        const bareIdent = /^\s*[A-Za-z_$][\w$.]*\s*[,)]/.test(after);
        if (verb === 'use' && !bareIdent && isRouter(ident)) { record(out.routes, route, file); record(out.routes, route.replace(/\/$/, '') + '/*', file); }
      } else if (verb === 'route' && isRouter(ident)) record(out.routes, route, file); // router.route('/x').get(...)
    } else if (follow === ',' ? (isRouter(ident) || REQUEST_HANDLER.test(after)) : isRouter(ident)) record(out.routes, route, file);
  }
  CHAIN_CALL.lastIndex = 0;
  while ((m = CHAIN_CALL.exec(code)) !== null) {
    const handler = code.slice(m.index + m[0].length, m.index + m[0].length + 200);
    if (REQUEST_HANDLER.test(handler) || apps.size > 0 || mountable.size > 0 || /\b(?:app|router|express|fastify|Hono)\b/.test(code)) record(out.routes, m[2], file);
  }
  ROUTE_OBJECT.lastIndex = 0;
  while ((m = ROUTE_OBJECT.exec(code)) !== null) record(out.routes, m[2], file);
  for (const route of nativeServerRoutes(code, out.qualified.get(file))) record(out.routes, route, file);

  DYNAMIC_CALL.lastIndex = 0;
  while ((m = DYNAMIC_CALL.exec(code)) !== null) {
    if (!CLIENTS.has(m[1])) { out.incomplete.add('a route is registered with a non-literal path'); break; }
  }
  if (DECORATOR_ROUTES.test(code)) out.incomplete.add('decorator-declared routes (@Get/@Controller) are not indexed');
  if (AUTOLOAD.test(code)) out.incomplete.add('routes may be loaded from a directory at runtime');
  scanBases(code, file, out);
}

// `app.use("*", mw)` / `"/*"` is middleware on every route, not a mount point.
function isWildcardOnly(p) {
  return /^\/?\*+$/.test(String(p).trim());
}

function scanBases(code, file, out) {
  for (const pattern of [HONO_BASE, EXPRESS_USE, FASTIFY_PRE]) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(code)) !== null) {
      if (!m[1] || m[1] === '/' || isWildcardOnly(m[1])) continue;
      // `app.use('/api', x)`: x is a router when it is named like one or was assigned from a router factory.
      if (pattern === EXPRESS_USE && !m[2].split(/[\s,[\]]+/).filter(Boolean).some((id) => CONVENTIONAL_ROUTER.test(id) || out.routerIdents.has(id))) continue;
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
  const out = { routes: new Map(), bases: new Set(), baseFiles: new Map(), mounts: new Set(), incomplete: new Set(), sourceFiles: 0, fsRoutes: 0, mounted: new Set(), factories: new Set(), routerIdents: new Set(), qualified: new Map() };
  const files = mod._collectFiles(root, SOURCE_EXTS).filter((f) => !mod._isTestPath(repoRelative(root, f)));
  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; /* error-ok — an unreadable file registers nothing */ } };
  const fileSet = new Set(files);
  // Pass 1: which identifiers are mounted as routers anywhere in the repo.
  for (const file of files) {
    const code = stripComments(read(file));
    MOUNTED_IDENT.lastIndex = 0;
    let m;
    // `app.use('/v1', auth, x)` mounts x (and auth); `app.use(auth, x)` mounts x at '/'
    while ((m = MOUNTED_IDENT.exec(code)) !== null) for (const id of m[2].split(/[\s,[\]]+/).filter(Boolean)) out.mounted.add(id);
    noteServedHandlers(file, code, fileSet, out.qualified);
    for (const re of [LOCAL_FACTORY_FN, LOCAL_FACTORY_ARROW, LOCAL_FACTORY_EXPORT]) {
      re.lastIndex = 0;
      while ((m = re.exec(code)) !== null) out.factories.add(m[1]);
    }
  }
  // Pass 1b: identifiers assigned from a router factory anywhere (a mount of one gets a base path).
  for (const file of files) {
    const code = stripComments(read(file));
    const decl = declRegex(out.factories, 'router');
    let m;
    while ((m = decl.exec(code)) !== null) out.routerIdents.add(m[1]);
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

// ─── cross-file mount resolution ──────────────────────────────────────────
// A router file declares `router.get('/')`; the URL a client sees is the mount
// prefix plus that path, and the prefix lives in ANOTHER file:
//   Hono `app.route('/v1/x', router)`, Express `app.use('/v1/x', router)`,
//   Fastify `app.register(plugin, { prefix })`, plus `.basePath()`.
// Imports are followed with the import graph's `resolveImport` (relative
// specifiers) and through re-exports (`export { default as r } from`,
// `export * from`). The CALLER decides which files count (test files must not).
const MOUNT_CALL = new RegExp(`\\.\\s*(?:route|use)\\s*\\(\\s*([^,()]+?)\\s*,\\s*(?:(${ID})\\s*[,)]|require\\(\\s*['"](\\.[^'"]+)['"]\\s*\\))`, 'g');
const REGISTER_CALL = new RegExp(`\\.\\s*register\\s*\\(\\s*(?:(${ID})|require\\(\\s*['"](\\.[^'"]+)['"]\\s*\\))\\s*(?:,\\s*\\{([^}]*)\\})?`, 'g');
const BASEPATH_CALL = /\.\s*basePath\s*\(\s*([^()]*?)\s*\)/g;
const STRING_LITERAL = /^\s*(['"`])([^'"`$]*)\1\s*$/;

const cleanPrefix = (prefix) => { const p = prefix.replace(/\/+$/, ''); return p && !p.startsWith('/') ? `/${p}` : p; };
function joinUrl(prefix, route) { return (cleanPrefix(prefix) + (route === '/' ? '' : route)) || '/'; }

// A prefix expression as a string: a literal, or a same-file `const NAME = 'literal'`; null = dynamic.
function literalOf(expr, consts) {
  const m = STRING_LITERAL.exec(expr);
  if (m) return m[2];
  return consts.has(expr.trim()) ? consts.get(expr.trim()) : null;
}

function clauseBindings(clause, plain) {
  const out = []; // [local, importedName]
  const braces = /\{([^}]*)\}/.exec(clause);
  if (braces) {
    for (const part of braces[1].split(',')) {
      const [src, loc] = part.trim().split(/\s+as\s+|\s*:\s*/);
      if (src) out.push([loc || src, src]);
    }
  }
  const rest = clause.replace(/\{[^}]*\}/, '');
  const ns = new RegExp(`\\*\\s*as\\s+(${ID})`).exec(rest);
  const dflt = new RegExp(`^\\s*(${ID})\\s*,?\\s*$`).exec(rest);
  if (ns) out.push([ns[1], '*']);
  else if (dflt) out.push([dflt[1], plain]);
  return out;
}

function importBindings(code, dir, fileSet) {
  const map = new Map(); // local -> { file, name }
  const add = (clause, spec, plain) => {
    const file = resolveLocal(dir, spec, fileSet);
    if (file) for (const [local, name] of clauseBindings(clause, plain)) map.set(local, { file, name });
  };
  for (const m of code.matchAll(/\bimport\s+([^'"]+?)\s+from\s+['"](\.[^'"]+)['"]/g)) add(m[1], m[2], 'default');
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([^=;]+?)\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)(?:\s*\.\s*(\w+))?/g)) {
    add(m[3] ? `{ ${m[3]} as ${m[1].trim()} }` : m[1], m[2], '*');
  }
  return map;
}

// file -> { named: Map exportedName -> { file, name }, stars: [file] }
function reexportsIn(code, dir, fileSet) {
  const out = { named: new Map(), stars: [] };
  for (const m of code.matchAll(/\bexport\s*\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
    const file = resolveLocal(dir, m[2], fileSet);
    if (!file) continue;
    for (const part of m[1].split(',')) {
      const [src, exp] = part.trim().split(/\s+as\s+/);
      if (src) out.named.set(exp || src, { file, name: src });
    }
  }
  for (const m of code.matchAll(/\bexport\s*\*\s*from\s*['"](\.[^'"]+)['"]/g)) {
    const file = resolveLocal(dir, m[1], fileSet);
    if (file) out.stars.push(file);
  }
  for (const m of code.matchAll(/\bmodule\.exports\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    const file = resolveLocal(dir, m[1], fileSet);
    if (file) { out.named.set('*', { file, name: '*' }); out.named.set('default', { file, name: '*' }); }
  }
  return out;
}

function followReexports(file, name, reexports, depth = 0) {
  const r = reexports.get(file);
  if (!r || depth > 6) return [file];
  const hit = r.named.get(name);
  if (hit) return followReexports(hit.file, hit.name, reexports, depth + 1);
  if (r.stars.length > 0 && name !== 'default') return r.stars.flatMap((s) => followReexports(s, name, reexports, depth + 1));
  return [file];
}

function constStrings(code) {
  const map = new Map();
  for (const m of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*=\\s*(['"\`])([^'"\`$\\n]*)\\2\\s*[;\\n]`, 'g'))) map.set(m[1], m[3]);
  return map;
}

function mountEdges(file, code, fileSet, reexports) {
  const dir = path.dirname(file);
  const imports = importBindings(code, dir, fileSet);
  const consts = constStrings(code);
  const edges = []; // { target, prefix } (prefix null = dynamic)
  const targetsOf = (ident, spec) => {
    if (spec) { const f = resolveLocal(dir, spec, fileSet); return f ? followReexports(f, '*', reexports) : []; }
    const b = imports.get(ident);
    return b ? followReexports(b.file, b.name, reexports) : [];
  };
  const push = (targets, prefix) => { for (const t of targets) if (t !== file) edges.push({ target: t, prefix }); };
  for (const m of code.matchAll(MOUNT_CALL)) push(targetsOf(m[2], m[3]), literalOf(m[1], consts));
  for (const m of code.matchAll(REGISTER_CALL)) {
    const opt = /\bprefix\s*:\s*([^,}]+)/.exec(m[3] || '');
    push(targetsOf(m[1], m[2]), opt ? literalOf(opt[1], consts) : '');
  }
  return edges;
}

function basePathOf(code, consts) {
  let base = '';
  for (const m of code.matchAll(BASEPATH_CALL)) {
    const lit = literalOf(m[1], consts);
    if (lit === null) return null;
    base += cleanPrefix(lit);
  }
  return base;
}

/**
 * `analyseMounts(files, readFile)` -> `{ forFile(absPath) }`, `forFile` giving
 * `{ mounted, prefixes, unresolved }`: `mounted:false` = nothing mounts the file
 * (keep the raw path); `prefixes` = every URL prefix that IS known; `unresolved`
 * = some mount (or an ancestor's) has a dynamic prefix, so more URLs exist that
 * cannot be known.
 */
function analyseMounts(files, readFile) {
  const fileSet = new Set(files);
  const codes = new Map(files.map((f) => [f, stripComments(readFile(f) || '')]));
  const reexports = new Map();
  for (const [f, code] of codes) reexports.set(f, reexportsIn(code, path.dirname(f), fileSet));
  const incoming = new Map(); // target -> [{ from, prefix }]
  const base = new Map();
  for (const [f, code] of codes) {
    base.set(f, basePathOf(code, constStrings(code)));
    for (const e of mountEdges(f, code, fileSet, reexports)) {
      if (!incoming.has(e.target)) incoming.set(e.target, []);
      incoming.get(e.target).push({ from: f, prefix: e.prefix });
    }
  }
  const memo = new Map();
  const resolve = (f, seen) => {
    if (memo.has(f)) return memo.get(f);
    const parents = incoming.get(f);
    if (!parents || seen.has(f)) return { mounted: false, prefixes: [''], unresolved: false };
    seen.add(f);
    const out = { mounted: true, prefixes: [], unresolved: false };
    for (const { from, prefix } of parents) {
      const up = resolve(from, seen);
      const own = base.get(from);
      if (up.unresolved) out.unresolved = true;
      if (prefix === null || own === null) { out.unresolved = true; continue; }
      for (const q of up.prefixes) out.prefixes.push(cleanPrefix(q) + cleanPrefix(own || '') + cleanPrefix(prefix));
    }
    seen.delete(f);
    memo.set(f, out);
    return out;
  };
  return {
    forFile(f) {
      const r = resolve(f, new Set());
      const own = base.get(f);
      if (own === null) return { mounted: true, prefixes: [], unresolved: true };
      return { mounted: r.mounted || own !== '', unresolved: r.unresolved, prefixes: [...new Set(r.prefixes)].map((p) => p + cleanPrefix(own || '')) };
    },
  };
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

module.exports = { discoverRoutes, expandRoutes, assessRegistry, pathMatches, fileSystemRoute, analyseMounts, joinUrl, stripComments };
