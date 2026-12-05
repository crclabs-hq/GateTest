'use strict';

/**
 * The `<a href>` and prototype-pollution provers against what main reports (measured
 * on merjax/main 1bc0987fc): every shape fires there and must fire here. Nothing is
 * exempt; `proven` (the value traces to a request) is what makes the tech-dd pack block.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { analyzeJsTaint, parseJsAst } = require('../src/core/cfg-taint');
const { anyOperandFromRequest, originVisits, originWork } = require('../src/core/cfg-taint-request-origin');

function loadTs() {
  try { return require('typescript'); } catch {
    try { return require(path.join(__dirname, '..', 'website', 'node_modules', 'typescript')); } catch { return null; }
  }
}

const ts = loadTs();
const IMPORTS = "import fs from 'fs'; import path from 'path';\n";
const href = (v) => `'<a href="' + ${v} + '">x</a>'`;
const page = (setup, v, extra = '') => `${IMPORTS}function page(req, res) {\n${setup}\nreturn ${href(v)};\n}\n${extra}`;
const list = (setup, extra = '') => `${IMPORTS}${setup}\nfunction tpl() { return dirs.map(function (d) { return ${href('d')}; }).join(''); }\n${extra}`;

/** Shape -> [code, proven to come from a request]. */
const FIRES = {
  'request member': [page('', 'req.query.u'), true],
  'plain local': [page('const u = req.query.u;', 'u'), true],
  '+= from the request': [page("let u = ''; u += req.query.u;", 'u'), true],
  '||= from the request': [page("let u = ''; u ||= req.query.u;", 'u'), true],
  '??= from the request': [page('let u = null; u ??= req.query.u;', 'u'), true],
  '+= an unknown parameter': [`${IMPORTS}function page(p) { let u = ''; u += p; return ${href('u')}; }`, false],
  'body stream +=': [`function h(req, res) { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.end(${href('body')}); }); }`, true],
  'body stream push + concat': [`function h(req, res) { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { const body = Buffer.concat(chunks).toString(); res.end(${href('body')}); }); }`, true],
  'body stream JSON': [`function h(req, res) { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const { next } = JSON.parse(b); res.end(${href('next')}); }); }`, true],
  'body stream for await': [`async function h(req, res) { let b = ''; for await (const c of req) b += c; res.end(${href('b')}); }`, true],
  'body stream through a promise helper': [`function read(req) { return new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => resolve(b)); }); }\nasync function h(req, res) { const b = await read(req); res.end(${href('b')}); }`, true],
  'destructured query': [page('const { u } = req.query;', 'u'), true],
  'renamed destructured query': [page('const { next: u } = req.query;', 'u'), true],
  'destructured query with a default': [page("const { u = '/' } = req.query;", 'u'), true],
  'two-step destructuring': [page('const { query } = req; const { u } = query;', 'u'), true],
  'nested destructuring': [page('const { query: { u } } = req;', 'u'), true],
  'destructuring assignment (object)': [page("let u = '/'; ({ u } = req.query);", 'u'), true],
  'destructuring assignment (array)': [page("let u = '/'; [u] = [req.query.u];", 'u'), true],
  'destructured handler parameter': [`app.get('/', ({ query: { u } }, res) => { res.send(${href('u')}); });`, true],
  'for-of over the request': [page("let u = '/'; for (u of req.body.urls) { x(); }", 'u'), true],
  'for-of declaration over the request': [`function page(req) { for (const u of req.body.urls) { return ${href('u')}; } }`, true],
  'for-in over the request': [`function page(req) { for (const u in req.query) { return ${href('u')}; } }`, true],
  'written in a closure': [page("let u = '/'; [1].forEach(() => { u = req.query.u; });", 'u'), true],
  'written by a nested function': [page("let u = '/'; function set() { u = req.query.u; } set();", 'u'), true],
  'alias of the request': [page('const q = req; const u = q.query.u;', 'u'), true],
  'parameter flow': [`function link(u) { return ${href('u')}; }\napp.get('/', (req, res) => { res.send(link(req.query.u)); });`, true],
  'parameter flow, two hops': [`function link(u) { return ${href('u')}; }\nfunction wrap(v) { return link(v); }\napp.get('/', (req, res) => { res.send(wrap(req.query.u)); });`, true],
  'parameter flow through a method': [`const view = { link: function (u) { return ${href('u')}; } };\napp.get('/', (req, res) => { res.send(view.link(req.query.u)); });`, true],
  'parameter flow through map by name': [`function link(u) { return ${href('u')}; }\napp.get('/', (req, res) => { res.send(req.body.urls.map(link).join('')); });`, true],
  'map over the request': [`function page(req) { return req.body.urls.map((u) => { return ${href('u')}; }); }`, true],
  'unknown parameter': [`function page(u) { return ${href('u')}; }`, false],
  'pattern parameter shadows an internal name': [`${IMPORTS}const u = __dirname;\nfunction page({ u }) { return ${href('u')}; }`, false],
  'default parameter shadows an internal name': [`${IMPORTS}const u = __dirname;\nfunction page(u = '/') { return ${href('u')}; }`, false],
  'rest parameter shadows an internal name': [`${IMPORTS}const u = __dirname;\nfunction page(...u) { return ${href('u')}; }`, false],
  'catch parameter shadows an internal name': [`${IMPORTS}const u = __dirname;\nfunction page() { try { x(); } catch (u) { return ${href('u')}; } }`, false],
  'catch pattern shadows an internal name': [`${IMPORTS}const u = __dirname;\nfunction page() { try { x(); } catch ({ u }) { return ${href('u')}; } }`, false],
  'block binding shadows an internal name': [`${IMPORTS}const u = __dirname;\nfunction page(req) { { const u = req.query.u; return ${href('u')}; } }`, true],
  'array pattern shadows an internal name': [`${IMPORTS}const u = __dirname;\nfunction page(req) { const [u] = req.body.urls; return ${href('u')}; }`, true],
  '__dirname written by the program': [page('__dirname = req.query.u;', '__dirname'), true],
  'listing of a request path': [list('', 'const x = 1;').replace('function tpl() {', 'function tpl(req) { const dirs = fs.readdirSync(req.query.p);'), true],
  'listing of an unknown parameter': [`${IMPORTS}function tpl(p) { const dirs = fs.readdirSync(p); return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'listing helper fed by the request': [`${IMPORTS}function ls(p) { return fs.readdirSync(p); }\nfunction tpl(req) { return ls(req.query.p).map((d) => { return ${href('d')}; }); }`, true],
  'listing helper fed by two callers, one unknown': [`${IMPORTS}function ls(p) { return fs.readdirSync(p); }\nconst dirs = ls(__dirname);\nfunction other(q) { return ls(q); }\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'helper lists but returns something else': [`${IMPORTS}function ls(root) { fs.readdirSync(root); return cookieJar.names; }\nconst dirs = ls(__dirname);\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'helper lists but returns the request': [`${IMPORTS}function ls(root, req) { fs.readdirSync(root); return req.body.urls; }\nfunction tpl(req) { const dirs = ls(__dirname, req); return dirs.map((d) => { return ${href('d')}; }); }`, true],
  'helper returns the listing on one branch only': [`${IMPORTS}function ls(root) { if (db) return db.rows; return fs.readdirSync(root); }\nconst dirs = ls(__dirname);\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'exported helper has unknown callers': [`${IMPORTS}export function ls(root) { return root; }\nconst dirs = ls(__dirname);\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'self-named function handed elsewhere': [`${IMPORTS}routes.x = function link(u) { if (u === 1) link('/'); return ${href('u')}; };`, false],
  'a glob() that is not the module': [`function glob(p) { return db.find(p); }\nconst dirs = glob('x');\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'a readdir method of something else': [`${IMPORTS}const dirs = store.readdirSync(__dirname);\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'map callback returns something else': [page("const u = [__dirname].map(() => req.query.u);", 'u'), true],
  'replace callback returns something else': [page("const u = __dirname.replace(/x/, () => req.query.u);", 'u'), true],
  'pushed into the listing': [page('const dirs = fs.readdirSync(__dirname); dirs.push(req.query.u);', 'dirs[0]'), true],
  'pushed through an alias': [page('const dirs = fs.readdirSync(__dirname); const d2 = dirs; d2.push(req.query.u);', 'dirs[0]'), true],
  'written by index': [page('const dirs = fs.readdirSync(__dirname); dirs[0] = req.query.u;', 'dirs[0]'), true],
  'filled by a local helper': [`${IMPORTS}function add(a, v) { a.push(v); }\nfunction page(req) { const dirs = [__dirname]; add(dirs, req.query.u); return ${href('dirs[0]')}; }`, true],
  'handed to unknown code': [page('const dirs = fs.readdirSync(__dirname); decorate(dirs);', 'dirs[0]'), false],
  'reduce accumulator from the request': [page("const u = fs.readdirSync(__dirname).reduce((a, d) => a + d, req.query.u);", 'u'), true],
  'path.join with the request': [page('const u = path.join(__dirname, req.query.u);', 'u'), true],
  'exported let': [`${IMPORTS}export let u = __dirname;\nfunction page() { return ${href('u')}; }`, false],
  'conditional': [page("const u = x ? '/' : req.query.u;", 'u'), true],
  'a generator yields something else': [`function* g(req) { yield req.query.u; }\nfunction page(req) { const u = g(req)[0]; return ${href('u')}; }`, true],
  'a delegating generator (yield*)': [`function* inner(req) { yield req.query.u; }\nfunction* outer(req) { yield* inner(req); }\nfunction page(req) { const u = outer(req).next().value; return ${href('u')}; }`, true],
  'a generator yielding internal data (control)': [`function* g() { yield __dirname; }\nfunction page() { for (const u of g()) { return ${href('u')}; } }`, false],
  'labelled for-of loop over request': [`function page(req) { outer: for (const u of req.body.urls) { return ${href('u')}; } }`, true],
  'labelled while loop with break': [`function page(req) { let u = '/'; outer: while (cond) { u = req.query.u; break outer; } return ${href('u')}; }`, true],
  'labelled loop over listing (control)': [`${IMPORTS}function page() { outer: for (const u of fs.readdirSync(__dirname)) { return ${href('u')}; } }`, false],
  'req.cookies': [page('', 'req.cookies.u'), true],
  'req.signedCookies': [page('', 'req.signedCookies.u'), true],
  'req.get header': [page("const u = req.get('referer');", 'u'), true],
  'req.header': [page("const u = req.header('x-next');", 'u'), true],
  'parseurl(req)': [page('const p = parseurl(req);', 'p.pathname'), true],
  'koa ctx.query': [`function page(ctx) { return ${href('ctx.query.u')}; }`, true],
  'koa ctx.params': [`function page(ctx) { return ${href('ctx.params.u')}; }`, true],
  'koa ctx.headers': [`function page(ctx) { return ${href("ctx.headers['x-next']")}; }`, true],
  'koa ctx.get': [`function page(ctx) { const u = ctx.get('x-next'); return ${href('u')}; }`, true],
  'koa ctx.cookies.get': [`function page(ctx) { const u = ctx.cookies.get('u'); return ${href('u')}; }`, true],
  'koa ctx.body response (control)': [`function page(ctx) { ctx.body = ${href('internalVar')}; }`, false],
  'lambda event.queryStringParameters': [`function page(event) { return ${href('event.queryStringParameters.u')}; }`, true],
  'lambda event.pathParameters': [`function page(event) { return ${href('event.pathParameters.u')}; }`, true],
  'lambda event.headers': [`function page(event) { return ${href("event.headers['x-next']")}; }`, true],
  'hono c.req.header': [`function page(c) { const u = c.req.header('x-next'); return ${href('u')}; }`, true],
  'hono c.req.parseBody': [`async function page(c) { const b = await c.req.parseBody(); return ${href('b.u')}; }`, true],
  'next req.nextUrl.searchParams': [page("const u = req.nextUrl.searchParams.get('u');", 'u'), true],
  'new URL(req.url).searchParams': [`function render(u) { return ${href('u')}; }\nfunction page(req) { return render(new URL(req.url, 'http://x').searchParams.get('u')); }`, true],
  'url.parse(req.url, true).query': [page('const { query } = url.parse(req.url, true);', 'query.u'), true],
  'bare searchParams.get': [`function page(searchParams) { const u = searchParams.get('u'); return ${href('u')}; }`, true],
  'formData.get server action': [`async function act(formData) { const u = formData.get('url'); return ${href('u')}; }`, true],
  'next headers()': [`async function page() { const h = await headers(); const u = h.get('x-next'); return ${href('u')}; }`, true],
  'next cookies()': [`async function page() { const ck = await cookies(); const u = ck.get('u'); return ${href('u')}; }`, true],
  'window.location.search': [`function page() { return ${href('window.location.search')}; }`, true],
  'document.cookie': [`function page() { return ${href('document.cookie')}; }`, true],
  'optional chain req.query?.u': [page('', 'req.query?.u'), true],
  'top-level destructured handler': [`export function handler({ query: { u } }, res) { res.send(${href('u')}); }`, true],
  'next getServerSideProps': [`export function getServerSideProps({ req, query }) { return ${href('query.u')}; }`, true],
  'stream consumers text(req)': [`async function page(req) { const b = await consumers.text(req); return ${href('b')}; }`, true],
  'arguments rewrites a parameter': [`function link(u) { arguments[0] = cookieJar.u; return ${href('u')}; }\nconst a = link('/x');`, false],
  'eval may rewrite anything': [`${IMPORTS}function page(code) { let u = __dirname; eval(code); return ${href('u')}; }`, false],
  'spread arguments': [`function link(a, u) { return ${href('u')}; }\nfunction page(req) { return link(...req.body.urls); }`, true],
  'a function also handed elsewhere': [`function link(u) { return ${href('u')}; }\nconst a = link('/x');\nroutes.render = link;`, false],
  'a default that reads the request': [page('const { u = req.query.u } = [__dirname];', 'u'), true],
  'a readdirSync of a local module': [`const store = require('./store');\nconst dirs = store.readdirSync('x');\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`, false],
  'two functions on one line, the second proven': [`const a = (p) => { return ${href('p')}; }, b = (req) => { return ${href('req.query.u')}; };`, true],
  'second href is the proven one': [`function page(req, p) { const a = ${href('p')};\n return ${href('req.query.u')}; }`, true],
  'key written from the request': [`const visits = {};\nfunction page(req) { visits[req.query.url] = 1; let html = ''; for (const u in visits) { html += ${href('u')}; } return html; }`, true],
  'key only, on a nested member': [`const s = { v: {} };\nfunction page(req) { s.v[req.query.url] = 1; for (const u in s.v) { return ${href('u')}; } }`, true],
  'pushed into what a method returns': [`const links = [];\nconst store = { all() { return links; } };\nfunction add(req) { store.all().push(req.body.url); }\nfunction page() { return links.map((u) => { return ${href('u')}; }); }`, true],
  'pushed into what a class method returns': [`const links = [];\nclass S { all() { return links; } }\nconst s = new S();\nfunction add(req) { s.all().push(req.body.url); }\nfunction page() { return links.map((u) => { return ${href('u')}; }); }`, true],
  'pushed into a class field': [`class S { constructor() { this.l = []; } all() { return this.l; } page() { return this.l.map((u) => { return ${href('u')}; }); } }\nconst s = new S();\nfunction add(req) { s.all().push(req.body.url); }`, true],
  'pushed into what a function returns': [page('const l = []; const get = () => l; get().push(req.query.u);', 'l[0]'), true],
  'this.push under forEach(fn, l)': [page('const l = []; [req.query.u].forEach(function (q) { this.push(q); }, l);', 'l[0]'), true],
  'this.push in a named callback': [page('const l = []; [req.query.u].forEach(fill, l);', 'l[0]', 'function fill(q) { this.push(q); }'), true],
  'a buffer filled from a request path': [page('const b = Buffer.alloc(9); fs.readSync(fs.openSync(req.query.p), b);', 'b'), true],
  'handed to a .write that also sees the request': [`import store from './s';\nconst l = [];\nstore.write(l);\nfunction a(req) { store.add(req.query.u); }\nfunction page() { return ${href('l[0]')}; }`, true],
  'a bound push': [page('const l = []; const add = l.push.bind(l); add(req.query.u);', 'l[0]'), true],
  'push.apply': [page('const l = []; l.push.apply(l, req.body.urls);', 'l[0]'), true],
  'a Map key': [page("const m = new Map(); m.set(req.query.u, 1); let u = ''; for (const [k] of m) { u = k; }", 'u'), true],
  'a closure returns it': [page('const f = hold(req.query.u); const u = f();', 'u', 'function hold(v) { return () => v; }'), true],
  'toString of an object literal': [page('const u = { toString: () => { return req.query.u; } };', 'u'), true],
  'toString method of an object literal': [page('const u = { toString() { return req.query.u; } };', 'u'), true],
  'arguments of an immediate call': [page("let u = '/'; (function () { u = arguments[0]; })(req.query.u);", 'u'), true],
  'a thrown value': [page("let u = '/'; try { throw req.query.u; } catch (e) { u = e; }", 'u'), true],
  'control: an internal key beside a request value that goes elsewhere': [`const visits = {};\nfunction page(req) { log(req.query.u); visits['home'] = 1; for (const u in visits) { return ${href('u')}; } }`, false],
  'control: a request value in another array': [page('const l = [__dirname]; const other = []; other.push(req.query.u);', 'l[0]'), false],
  'a listing of an uploads directory': [list("const DIR = './uploads';\nconst dirs = fs.readdirSync(DIR);"), false],
};

/** Main's finding stays, and nothing here traces to a request: reported, never proven. */
const UNPROVEN = {
  'a listing of the repository': list('const dirs = fs.readdirSync(__dirname);'),
  'a listing helper': list('function ls(root) { const out = []; for (const f of fs.readdirSync(root)) out.push(f); return out; }\nconst dirs = ls(__dirname);'),
  'an index loop listing helper': list("function ls(root) { const files = fs.readdirSync(root); const out = []; for (let i = 0; i < files.length; i += 1) { const file = files[i]; if (file[0] === '.') continue; const stat = fs.statSync(path.join(root, file)); if (stat.isDirectory()) out.push(file); } return out; }\nconst dirs = ls(__dirname);"),
  'destructured require': `const { readdirSync } = require('node:fs');\nconst dirs = readdirSync(__dirname);\nfunction tpl() { return dirs.map((d) => { return ${href('d')}; }); }`,
  '+= of internal values': page("let u = '/'; for (const d of fs.readdirSync(__dirname)) u += d;", 'u'),
  'for-of over a listing': `${IMPORTS}function page() { for (const d of fs.readdirSync(__dirname)) { return ${href('d')}; } }`,
  'a parameter every caller feeds internally': `${IMPORTS}function link(u) { return ${href('u')}; }\nconst a = link(__dirname);\nconst b = link('/x');`,
  'a handler-local of the same name': `${IMPORTS}const dirs = fs.readdirSync(__dirname);\nfunction tpl() { return dirs.map((d) => { const url = d; return ${href('url')}; }); }\nhttp.createServer((req, res) => { let url = req.url; let d = req.query.d; res.end(tpl()); });`,
};

const hits = (code, file = '/app/x.js') => analyzeJsTaint(code, file, { ts }).findings.filter((f) => f.source === 'unvalidated-href-url');

describe('<a href> origin: what main reports is still reported, and a traced request is proven', () => {
  for (const [name, [code, proven]] of Object.entries(FIRES)) {
    it(`FIRE: ${name}`, () => {
      const found = hits(code);
      assert.ok(found.length > 0, 'fires');
      assert.equal(found.some((f) => f.proven === true), proven, JSON.stringify(found));
    });
  }
  for (const [name, code] of Object.entries(UNPROVEN)) it(`UNPROVEN: ${name}`, () => assert.deepEqual([...new Set(hits(code).map((f) => f.proven))], [false]));
  it('an unproven first href and a proven later one are both reported', () => {
    assert.deepEqual(hits(FIRES['second href is the proven one'][0]).map((f) => [f.line, f.proven]), [[1, false], [2, true]]);
  });
});

describe('<a href> origin on TypeScript', { skip: ts ? false : 'typescript not resolvable (TS cases NOT RUN)' }, () => {
  for (const [name, [code, proven]] of Object.entries(FIRES)) {
    it(`FIRE: ${name}`, () => {
      const found = hits(code, '/app/x.ts');
      assert.ok(found.length > 0, 'fires');
      assert.equal(found.some((f) => f.proven === true), proven, JSON.stringify(found));
    });
  }
  for (const [name, code] of Object.entries(UNPROVEN)) it(`UNPROVEN: ${name}`, () => assert.ok(hits(code, '/app/x.ts').every((f) => f.proven === false) && hits(code, '/app/x.ts').length > 0));
});

const MERGE = 'function merge(dst, src) {\n for (const k in src) {\n  if (typeof src[k] === "object") dst[k] = merge(dst[k] || {}, src[k]);\n  else dst[k] = src[k];\n }\n return dst;\n}\n';
const WALK = (keys) => `let cur = config;\n for (let i = 0; i < parts.length - 1; i += 1) { const key = ${keys}; cur = cur[key] || (cur[key] = {}); }\n cur[parts[parts.length - 1]] = 1;`;
const POLLUTION = {
  'merge of the request body': [`${MERGE}app.post('/', (req, res) => { merge({}, req.body); });`, true],
  'path walk over a request value': [`app.post('/', (req, res) => { const parts = req.body.path.split('.');\n ${WALK('parts[i]')} });`, true],
  'path walk over a destructured request value': [`app.post('/', (req, res) => { const { path: p } = req.body; const parts = p.split('.');\n ${WALK('parts[i]')} });`, true],
  'path walk in a helper fed by the request': [`function set(config, parts) { ${WALK('parts[i]')} }\napp.post('/', (req, res) => { set({}, req.body.path.split('.')); });`, true],
  'merge of a body stream': [`${MERGE}function h(req) { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => merge({}, JSON.parse(b))); }`, true],
  'forEach walk over a request value': [`app.post('/', (req, res) => { let cur = config; const keys = req.body.path.split('.');\n keys.forEach((k) => { cur[k] = cur[k] || {}; cur = cur[k]; }); });`, true],
  'a second walk is the proven one': [`function f(req, parts, config, ks) { let cur = config; for (const k of parts) { cur = cur[k] || (cur[k] = {}); }\n cur[parts[0]] = 1;\n let two = config; for (const q of req.body.path) { two = two[q] || (two[q] = {}); }\n two[req.body.path[0]] = 1; }`, true],
  'a library merge nothing here calls': [MERGE, false],
  'a walk over build-time keys': [`Object.keys(__DEFINES__).forEach((name) => { const parts = name.split('.');\n ${WALK('parts[i]')} });`, false],
};

// The TypeScript adapter hides a loop's kind, so only callback walks have ever fired there.
const TS_POLLUTION = new Set(['forEach walk over a request value', 'a walk over build-time keys']);

describe('prototype pollution: proven when the key traces to a request', () => {
  for (const file of ['/app/x.js', '/app/x.ts']) {
    for (const [name, [code, proven]] of Object.entries(POLLUTION)) {
      if (file.endsWith('.ts') && !TS_POLLUTION.has(name)) continue;
      it(`${name} (${file})`, { skip: file.endsWith('.ts') && !ts ? 'typescript not resolvable' : false }, () => {
        const found = analyzeJsTaint(code, file, { ts }).findings.filter((f) => f.sink === 'prototype-pollution');
        assert.ok(found.length > 0, 'fires');
        assert.equal(found.some((f) => f.proven === true), proven, JSON.stringify(found));
      });
    }
  }
});

describe('origin graph: each node is expanded once', () => {
  const growing = (n, tail = '') => {
    const body = Array.from({ length: n }, (_, i) => `html = html + '<li>' + ${i};`).join('\n');
    return `${IMPORTS}let html = '';\n${body}\n${tail}\nfunction tpl() { return ${href('html')}; }`;
  };
  const visits = (code) => {
    const program = parseJsAst(code, '/app/x.js').ast;
    let slot = null;
    (function find(n) {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'ReturnStatement') slot = n.argument.left.right;
      for (const v of Object.values(n)) if (v && typeof v === 'object') find(v);
    })(program);
    const first = anyOperandFromRequest(slot, program);
    const cost = originVisits(program);
    assert.equal(anyOperandFromRequest(slot, program), first);
    assert.equal(originVisits(program), cost, 'asking again costs nothing');
    return { request: first, cost };
  };
  it('a value appended to itself 200 times is answered in linear work', () => {
    const a = visits(growing(100));
    const b = visits(growing(200));
    assert.equal(a.request || b.request, false);
    assert.ok(b.cost < 2000, `${b.cost} visits`);
    assert.ok(b.cost < 2.2 * a.cost, `${a.cost} -> ${b.cost}`);
  });
  it('the same cycle with one request write is proven', () => {
    const r = visits(growing(200, 'function set(req) { html = html + req.query.u; }'));
    assert.equal(r.request, true);
    assert.ok(r.cost < 2000, `${r.cost} visits`);
  });
  it('many classes sharing a method name are linear, and the one request call is still proven', () => {
    const many = (n, arg) => Array.from({ length: n }, (_, i) => `class K${i} { get(u) { return ${href('u')}; } }\nk${i}.get(${i === n - 1 ? arg : `x${i}`});`).join('\n');
    const measure = (n) => {
      const program = parseJsAst(many(n, 'x'), '/app/x.js').ast;
      const anyProven = program.body.some((s) => s.type === 'ClassDeclaration' && anyOperandFromRequest(s.body.body[0].value.body.body[0].argument, program));
      return { anyProven, ...originWork(program) };
    };
    const [w500, w1000, w2000] = [500, 1000, 2000].map(measure);
    assert.equal(w500.anyProven || w1000.anyProven || w2000.anyProven, false);
    for (const m of ['visits', 'edges', 'aliasSteps', 'total']) {
      assert.ok(w1000[m] < 2.2 * w500[m], `${m} 500->1000 not linear: ${w500[m]} -> ${w1000[m]}`);
      assert.ok(w2000[m] < 4.5 * w500[m], `${m} 500->2000 not linear: ${w500[m]} -> ${w2000[m]}`);
    }
    assert.ok(w2000.total < 80000, `expected linear work budget for 2000 classes, got ${JSON.stringify(w2000)}`);
    const full2000 = hits(many(2000, 'x'));
    assert.equal(full2000.length, 2000);
    assert.ok(full2000.every((f) => !f.proven));
    assert.ok(hits(many(100, 'req.query.u')).some((f) => f.proven));
    assert.ok(hits(many(100, 'x')).every((f) => !f.proven));
  });
  it('mutually recursive helpers terminate', () => {
    const code = `${IMPORTS}function a(u) { return b(u); }\nfunction b(u) { return a(u); }\nconst x = a(__dirname);\nfunction tpl() { return ${href('x')}; }`;
    assert.deepEqual(hits(code).map((f) => f.proven), [false]);
  });
  it('self-recursive returns scale linearly without O(n^4) blowup (control pair)', () => {
    const selfRec = (n, tail = '') => {
      const body = Array.from({ length: n }, () => '  if (c) return f(x);').join('\n');
      return `function f(x) {\n${body}\n  return ${href('x')};\n}\n${tail}`;
    };
    const small = selfRec(60);
    const large = selfRec(120); // > 2.4 KB
    assert.ok(large.length >= 2400, `expected >= 2.4 KB, got ${large.length}`);
    const pSmall = parseJsAst(small, '/app/s.js').ast;
    const pLarge = parseJsAst(large, '/app/l.js').ast;
    const slotOf = (p) => p.body[0].body.body[p.body[0].body.body.length - 1].argument;
    assert.equal(anyOperandFromRequest(slotOf(pSmall), pSmall), false);
    assert.equal(anyOperandFromRequest(slotOf(pLarge), pLarge), false);
    assert.ok(originVisits(pLarge) < 2.2 * originVisits(pSmall), `visits must scale linearly: ${originVisits(pSmall)} -> ${originVisits(pLarge)}`);
    assert.deepEqual(hits(large).map((f) => f.proven), [false], 'uncalled self-recursive helper is unproven');
    const tainted = selfRec(120, 'app.get("/", (req) => f(req.query.u));');
    assert.deepEqual(hits(tainted).map((f) => f.proven), [true], 'request-fed self-recursive helper is proven');
  });
});
