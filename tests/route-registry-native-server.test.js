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
