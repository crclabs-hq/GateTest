// route-registry: a runtime-native server (`Bun.serve({ fetch })`, `Deno.serve`, `http.createServer`)
// has no router object, so a route it serves by comparing the request URL's pathname was invisible
// and deployScriptValidator flagged `curl .../status` as a missing route (reported by Merjax on its
// runner scripts, PRs 10018 and 10122; the runner agent serves /status from its own fetch handler).
// Control pair (Doctrine 3): the pathname comparison is quiet; an unserved path, and a path that only
// appears in a log message of a server file, still fire.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DeployScriptValidator = require('../src/modules/deploy-script-validator');

function write(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
async function mismatches(files) {
  const root = makeTempDir('gt-native-routes-');
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  const checks = [];
  await new DeployScriptValidator().run({ checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && c.name.includes(':mismatch:')).map((c) => c.name);
}

const HANDLER = [
  'export async function handleAgentRequest(req: Request): Promise<Response> {',
  '  const url = new URL(req.url);',
  '  if (url.pathname === "/status" && req.method === "GET") return Response.json({ running: 0 });',
  '  if (url.pathname.startsWith("/steps/")) return new Response("ok");',
  '  return new Response("nf", { status: 404 });',
  '}',
  'Bun.serve({ port: 8080, fetch: handleAgentRequest });',
].join('\n');
// A registry with no route at all reads NOT CHECKED, so the "fires" fixtures carry one real route.
const OTHER = { 'src/other.js': "const app = require('express')();\napp.get('/other', (req, res) => res.send('ok'));\n" };
const swap = (p) => `#!/bin/sh\ncurl -fsS http://localhost:8080${p}\n`;

test('quiet: /status compared against the pathname in a Bun.serve fetch handler', async () => {
  assert.deepStrictEqual(await mismatches({ 'src/runner-agent.ts': HANDLER, 'scripts/runner-swap.sh': swap('/status') }), []);
});
test('quiet: startsWith prefix, switch on the pathname, and http.createServer', async () => {
  assert.deepStrictEqual(await mismatches({ 'src/a.ts': HANDLER, 'scripts/deploy.sh': swap('/steps/1/log') }), []);
  const sw = 'Deno.serve((r) => { const { pathname } = new URL(r.url); switch (pathname) { case "/ready": return new Response("1"); } return new Response("", { status: 404 }); });';
  assert.deepStrictEqual(await mismatches({ 'src/d.ts': sw, 'scripts/deploy.sh': swap('/ready') }), []);
  const node = 'const http = require("http");\nhttp.createServer((req, res) => { const u = new URL(req.url, "http://x"); const p = u.pathname; if (p === "/up") res.end("ok"); }).listen(3000);';
  assert.deepStrictEqual(await mismatches({ 'src/n.js': node, 'scripts/deploy.sh': swap('/up') }), []);
});
test('still fires: a route nothing serves (/statuz)', async () => {
  assert.deepStrictEqual(await mismatches({ 'src/runner-agent.ts': HANDLER, 'scripts/runner-swap.sh': swap('/statuz') }), ['deploy-script-validator:mismatch:/statuz']);
});
test('still fires: "/status" only in a log message of a Bun.serve file', async () => {
  const log = 'Bun.serve({ port: 8080, fetch(req) { return new Response("hi"); } });\nconsole.log("probe with curl /status");\nconst note = "/status";\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/server.ts': log, 'scripts/runner-swap.sh': swap('/status') }), ['deploy-script-validator:mismatch:/status']);
});
test('still fires: a pathname comparison in a file with no server', async () => {
  const noServer = 'export function isStatus(url: URL) { return url.pathname === "/status"; }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/util.ts': noServer, 'scripts/runner-swap.sh': swap('/status') }), ['deploy-script-validator:mismatch:/status']);
});

test('still fires: negated comparisons (!==, !=) are not a served route', async () => {
  const neg = 'Bun.serve({ fetch(req) { const url = new URL(req.url); if (url.pathname !== "/nx") return new Response("a"); if ("/q" != url.pathname) return new Response("b"); return new Response("c"); } });\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/s.ts': neg, 'scripts/d.sh': swap('/nx') }), ['deploy-script-validator:mismatch:/nx']);
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/s.ts': neg, 'scripts/d.sh': swap('/q') }), ['deploy-script-validator:mismatch:/q']);
});
test('still fires: a client wrapper with a fetch-style signature serves nothing', async () => {
  const wrap = 'export async function get(req: Request): Promise<Response> { if (new URL(req.url).pathname === "/x") return fetch("/y"); return new Response(""); }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/c.ts': wrap, 'scripts/d.sh': swap('/x') }), ['deploy-script-validator:mismatch:/x']);
});
test('still fires: vite createServer and location.pathname', async () => {
  const vite = 'import { createServer } from "vite";\nconst s = await createServer({});\nif (location.pathname === "/x") go();\nif (window.location.pathname === "/w") go();\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/v.ts': vite, 'scripts/d.sh': swap('/x') }), ['deploy-script-validator:mismatch:/x']);
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/v.ts': vite, 'scripts/d.sh': swap('/w') }), ['deploy-script-validator:mismatch:/w']);
});
test('quiet: a handler served from another file, and createServer imported from node:http', async () => {
  const handler = 'export async function handleAgentRequest(req: Request): Promise<Response> { const url = new URL(req.url); if (url.pathname === "/status") return new Response("ok"); return new Response("", { status: 404 }); }\n';
  const entry = 'import { handleAgentRequest } from "./h";\nBun.serve({ port: 1, fetch: (req) => handleAgentRequest(req) });\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/h.ts': handler, 'src/main.ts': entry, 'scripts/d.sh': swap('/status') }), []);
  const nodeSrv = 'import { createServer } from "node:http";\ncreateServer((req, res) => { const p = new URL(req.url, "http://x").pathname; if (p === "/up") res.end("ok"); }).listen(1);\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/n.ts': nodeSrv, 'scripts/d.sh': swap('/up') }), []);
});
test('still fires: a handler no server entry references', async () => {
  const handler = 'export async function handleAgentRequest(req: Request): Promise<Response> { const url = new URL(req.url); if (url.pathname === "/status") return new Response("ok"); return new Response(""); }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'src/h.ts': handler, 'scripts/d.sh': swap('/status') }), ['deploy-script-validator:mismatch:/status']);
});
test('still fires: a name that only appears in a server call is not a served handler', async () => {
  const main = 'Bun.serve({ fetch: (req) => handler(req), port: 1 });\n';
  const client = 'export function handler(u) { if (new URL(u).pathname === "/clientonly") return 1; }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'main.ts': main, 'client.ts': client, 'scripts/d.sh': swap('/clientonly') }), ['deploy-script-validator:mismatch:/clientonly']);
  const ok = 'Bun.serve({ fetch(req) { return new Response("ok") }, port: 3000 });\n';
  const util = 'function Response(u) { if (u.pathname === "/resp") return 1 }\nfunction port(u) { if (u.pathname === "/pt") return 1 }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'main.ts': ok, 'util.ts': util, 'scripts/d.sh': swap('/resp') }), ['deploy-script-validator:mismatch:/resp']);
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'main.ts': ok, 'util.ts': util, 'scripts/d.sh': swap('/pt') }), ['deploy-script-validator:mismatch:/pt']);
});
test('still fires: an unrelated function fetch and its sibling get', async () => {
  const main = 'Bun.serve({ fetch: (req) => handler(req) });\n';
  const other = 'export function get(u) { if (u.pathname === "/g") return 1 }\nfunction fetch(u) { if (u.pathname === "/fx") return 1 }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'main.ts': main, 'o.ts': other, 'scripts/d.sh': swap('/fx') }), ['deploy-script-validator:mismatch:/fx']);
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'main.ts': main, 'o.ts': other, 'scripts/d.sh': swap('/g') }), ['deploy-script-validator:mismatch:/g']);
});
test('still fires: only the served function counts, not a sibling in its file or in the server file', async () => {
  const agent = 'export function handleAgentRequest(req: Request) { const url = new URL(req.url); if (url.pathname === "/status") return 1; }\nexport function clientHelper(u: URL) { if (u.pathname === "/helper") return 1; }\n';
  const main = 'import { handleAgentRequest } from "./agent";\nBun.serve({ fetch: (req) => handleAgentRequest(req) });\nfunction other(u) { if (u.pathname === "/elsewhere") return 1; }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'agent.ts': agent, 'main.ts': main, 'scripts/d.sh': swap('/status') }), []);
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'agent.ts': agent, 'main.ts': main, 'scripts/d.sh': swap('/helper') }), ['deploy-script-validator:mismatch:/helper']);
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'agent.ts': agent, 'main.ts': main, 'scripts/d.sh': swap('/elsewhere') }), ['deploy-script-validator:mismatch:/elsewhere']);
});
test('still fires: a same-named function that the server file does not import', async () => {
  const agent = 'export function handleAgentRequest(req: Request) { if (new URL(req.url).pathname === "/status") return 1; }\n';
  const main = 'Bun.serve({ fetch: (req) => handleAgentRequest(req) });\nfunction handleAgentRequest(r) { return 1 }\n';
  assert.deepStrictEqual(await mismatches({ ...OTHER, 'agent.ts': agent, 'main.ts': main, 'scripts/d.sh': swap('/status') }), ['deploy-script-validator:mismatch:/status']);
});
