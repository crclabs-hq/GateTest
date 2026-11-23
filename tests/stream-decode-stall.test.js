const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const AsyncIterationModule = require('../src/modules/async-iteration');
const { evalNumeric } = require('../src/core/stream-decode-stall');

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
async function run(root) {
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  await new AsyncIterationModule().run(result, { projectRoot: root });
  return result.checks.filter((c) => /stream-decode-stall/.test(c.name));
}
const fired = (cs) => cs.filter((c) => !c.passed);

const ROUTE_HEAD = 'export async function GET(req) {\n';
const LOOP = '  const out = [];\n  for (const line of text.split("\\n")) { if (line) out.push(JSON.parse(line)); }\n  return Response.json(out);\n}\n';
const CONCAT = '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const chunks = [];\n  for await (const c of proc.stdout) chunks.push(c);\n  const text = Buffer.concat(chunks).toString("utf8");\n';

describe('stream-decode-stall — positives', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sds-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('Buffer.concat -> toString -> split loop in a Next route handler', async () => {
    write(tmp, 'app/api/log/route.ts', ROUTE_HEAD + CONCAT + LOOP);
    const f = fired(await run(tmp));
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'warning');
    assert.match(f[0].name, /^async-iteration:stream-decode-stall:app\/api\/log\/route\.ts:\d+$/);
    assert.match(f[0].message, /TextDecoder|split/);
  });

  it('express handler, chunks pushed from a child process', async () => {
    write(tmp, 'server.js', 'const app = require("express")();\napp.get("/x", async (req, res) => {\n' + CONCAT.replace(/"/g, '"') + '  text.split(/\\r?\\n/).forEach((l) => JSON.parse(l));\n  res.end();\n});\n');
    assert.strictEqual(fired(await run(tmp)).length, 1);
  });

  it('await new Response(proc.stdout).text() -> split -> JSON.parse per line', async () => {
    write(tmp, 'src/lib/git.ts', 'export async function log(): Promise<unknown[]> {\n  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const text = await new Response(proc.stdout).text();\n  return text.split("\\n").map((l) => JSON.parse(l));\n}\n');
    write(tmp, 'src/routes.ts', 'import { log } from "./lib/git";\napp.get("/log", async (c) => c.json(await log()));\n');
    assert.strictEqual(fired(await run(tmp)).length, 1);
  });

  it('await upstream.text() -> split loop in a route', async () => {
    write(tmp, 'app/api/p/route.ts', ROUTE_HEAD + '  const upstream = await fetch("https://x.example/feed");\n  const text = await upstream.text();\n' + LOOP);
    assert.strictEqual(fired(await run(tmp)).length, 1);
  });

  it('a 64 MiB cap is above 1 MiB, so it does not guard (two-file callee split)', async () => {
    write(tmp, 'src/lib/scan.ts', 'export function addedLines(diffText: string) {\n  const out = [];\n  for (const raw of diffText.split("\\n")) { out.push(raw.slice(1)); }\n  return out;\n}\n');
    write(tmp, 'src/lib/gate.ts', 'import { addedLines } from "./scan";\nexport const MAX_DIFF_BYTES = 64 * 1024 * 1024;\nexport async function read(opts: { maxBytes?: number } = {}) {\n  const maxBytes = opts.maxBytes ?? MAX_DIFF_BYTES;\n  const proc = Bun.spawn(["git", "diff"], { stdout: "pipe" });\n  const chunks: Uint8Array[] = [];\n  let bytes = 0;\n  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();\n  for (;;) {\n    const { done, value } = await reader.read();\n    if (done) break;\n    if (bytes + value.byteLength > maxBytes) { proc.kill(); break; }\n    chunks.push(value);\n    bytes += value.byteLength;\n  }\n  let text = Buffer.concat(chunks).toString("utf8");\n  text = text.slice(0, Math.max(0, text.lastIndexOf("\\n")));\n  return { lines: addedLines(text) };\n}\n');
    write(tmp, 'src/routes.ts', 'import { read } from "./lib/gate";\napp.get("/d", async (c) => c.json(await read()));\n');
    const f = fired(await run(tmp));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /addedLines/);
  });

  it('adversarial: the producer written straight into the split chain', async () => {
    write(tmp, 'app/api/n/route.ts', ROUTE_HEAD + '  const upstream = await fetch("https://x.example/feed");\n  return Response.json((await upstream.text()).split("\\n").map((l) => JSON.parse(l)));\n}\n');
    write(tmp, 'app/api/o/route.ts', ROUTE_HEAD + '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const lines = (await new Response(proc.stdout).text()).split(/\\r?\\n/);\n  for (const l of lines) JSON.parse(l);\n  return new Response("ok");\n}\n');
    assert.strictEqual(fired(await run(tmp)).length, 2);
  });

  it('execFile with a 64 MiB maxBuffer then a split loop', async () => {
    write(tmp, 'app/api/e/route.ts', 'import { promisify } from "util";\nimport { execFile } from "child_process";\nconst run = promisify(execFile);\n' + ROUTE_HEAD + '  const { stdout } = await run("git", ["log"], { maxBuffer: 64 * 1024 * 1024 });\n  const text = stdout;\n  return Response.json(stdout.split("\\n").map((l) => l.trim()));\n}\n');
    assert.strictEqual(fired(await run(tmp)).length, 1);
  });
});

describe('stream-decode-stall — scope, recall and crash safety', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sds-s-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const WORKER = 'export async function work() {\n  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const text = await new Response(proc.stdout).text();\n  return text.split("\\n").map((l) => JSON.parse(l));\n}\n';

  it('control: a worker in a project with a route, never imported by a handler, is silent', async () => {
    write(tmp, 'app/api/ok/route.ts', 'export const GET = () => new Response("ok");\n');
    write(tmp, 'src/jobs/worker.ts', WORKER);
    assert.strictEqual(fired(await run(tmp)).length, 0);
  });

  it('positive: the same module imported by a route fires', async () => {
    write(tmp, 'app/api/ok/route.ts', 'import { work } from "../../../src/jobs/worker";\nexport const GET = async () => Response.json(await work());\n');
    write(tmp, 'src/jobs/worker.ts', WORKER);
    assert.strictEqual(fired(await run(tmp)).length, 1);
  });

  const HOOK = 'import { ensure } from "../lib/onboard";\nexport async function onPostReceive() { await ensure(); }\n';
  const ONBOARD = 'export async function ensure() {\n  const proc = Bun.spawn(["git", "ls-tree", "-r", "HEAD"], { stdout: "pipe" });\n  const text = await new Response(proc.stdout).text();\n  return text.split("\\n").map((s) => s.trim());\n}\n';
  const OUTBOX = 'export async function recordPush() {\n  const fan = (await import("../hooks/post-receive")).onPostReceive;\n  await fan();\n}\n';

  it('positive: route -> static import -> lib that dynamically imports a hook -> lib with the stall', async () => {
    write(tmp, 'src/routes/git.ts', 'import { recordPush } from "../lib/outbox";\napp.post("/git/receive", async (c) => { await recordPush(); return c.text("ok"); });\n');
    write(tmp, 'src/lib/outbox.ts', OUTBOX);
    write(tmp, 'src/hooks/post-receive.ts', HOOK);
    write(tmp, 'src/lib/onboard.ts', ONBOARD);
    const f = fired(await run(tmp));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].name, /src\/lib\/onboard\.ts/);
  });

  it('control: the same chain with no route at the root is silent', async () => {
    write(tmp, 'src/routes/git.ts', 'export const x = 1;\n');
    write(tmp, 'src/lib/outbox.ts', OUTBOX);
    write(tmp, 'src/hooks/post-receive.ts', HOOK);
    write(tmp, 'src/lib/onboard.ts', ONBOARD);
    assert.strictEqual(fired(await run(tmp)).length, 0);
  });

  it('unknown edge: a handler that loads by a computed specifier makes an unreached file not-checked, not clean', async () => {
    write(tmp, 'src/routes/git.ts', 'app.get("/x", async (c) => { const m = await import(`../plugins/${c.req.query("p")}`); return c.json(m); });\n');
    write(tmp, 'src/lib/onboard.ts', ONBOARD);
    const cs = await run(tmp);
    assert.strictEqual(fired(cs).length, 0);
    assert.ok(cs.some((c) => c.passed && /not-checked:src\/lib\/onboard\.ts/.test(c.name)));
  });

  it('positive: buf += decoder.decode(chunk) in a stream loop, split after it', async () => {
    write(tmp, 'app/api/q/route.ts', ROUTE_HEAD + '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const decoder = new TextDecoder();\n  let buf = "";\n  for await (const c of proc.stdout) {\n    buf += decoder.decode(c);\n  }\n  return Response.json(buf.split("\\n").map((l) => JSON.parse(l)));\n}\n');
    write(tmp, 'app/api/r/route.ts', ROUTE_HEAD + '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  let buf = "";\n  for await (const c of proc.stdout) {\n    buf += c.toString();\n  }\n  const out = [];\n  for (const l of buf.split("\\n")) out.push(l);\n  return Response.json(out);\n}\n');
    assert.strictEqual(fired(await run(tmp)).length, 2);
  });

  it('control: the line-buffer idiom (split inside the loop, partial line carried) is silent', async () => {
    await (async () => {
      write(tmp, 'app/api/s/route.ts', ROUTE_HEAD + '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  let buf = "";\n  const out = [];\n  for await (const c of proc.stdout) {\n    buf += c.toString();\n    const parts = buf.split("\\n");\n    buf = parts.pop() ?? "";\n    for (const l of parts) out.push(l);\n  }\n  return Response.json(out);\n}\n');
    })();
    assert.strictEqual(fired(await run(tmp)).length, 0);
  });

  it('a throw inside the analysis reads not-checked and the next file is still analysed', async () => {
    write(tmp, 'app/api/a/route.ts', ROUTE_HEAD + CONCAT + LOOP);
    write(tmp, 'app/api/b/route.ts', ROUTE_HEAD + CONCAT + LOOP);
    const mod = new AsyncIterationModule();
    const real = require('../src/core/stream-decode-stall').findStreamDecodeStalls;
    mod._analyzer = (p) => {
      if (/app\/api\/a\//.test(p.file) || /app[\\/]api[\\/]a[\\/]/.test(p.file)) throw new Error('planted');
      return real(p);
    };
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await mod.run(result, { projectRoot: tmp });
    const cs = result.checks.filter((c) => /stream-decode-stall/.test(c.name));
    const nc = cs.filter((c) => /not-checked:app\/api\/a\/route\.ts$/.test(c.name));
    assert.strictEqual(nc.length, 1);
    assert.ok(nc[0].passed && nc[0].severity === 'info' && !/planted/.test(nc[0].message) && /planted/.test(nc[0].diagnostic));
    assert.strictEqual(fired(cs).length, 1);
    assert.match(fired(cs)[0].name, /app\/api\/b\/route\.ts/);
  });
});

describe('stream-decode-stall — controls (must stay silent)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sds-n-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const silent = async (rel, content, extra) => {
    write(tmp, rel, content);
    if (extra) write(tmp, extra[0], extra[1]);
    assert.strictEqual(fired(await run(tmp)).length, 0, rel);
  };

  it('the same code in a CLI / script / test', async () => {
    const body = ROUTE_HEAD + CONCAT + LOOP;
    write(tmp, 'app/api/ok/route.ts', 'export const GET = () => new Response("ok");\n');
    write(tmp, 'scripts/dump.js', body);
    write(tmp, 'bin/tool.js', body);
    write(tmp, 'tests/log.test.js', body);
    assert.strictEqual(fired(await run(tmp)).length, 0);
  });

  it('exec with the default (1 MiB) or an explicit 1 MiB maxBuffer', async () => {
    const mk = (opt) => 'export async function GET() {\n  const { stdout } = await execFileAsync("git", ["log"]' + opt + ');\n  return Response.json(stdout.split("\\n").map((l) => l.trim()));\n}\n';
    await silent('app/api/a/route.ts', mk(''));
    await silent('app/api/b/route.ts', mk(', { maxBuffer: 1024 * 1024 }'));
  });

  it('an accumulated-bytes cap of 512 KiB that throws', async () => {
    await silent('app/api/c/route.ts', ROUTE_HEAD + '  const MAX_BYTES = 512 * 1024;\n  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const chunks = [];\n  let bytes = 0;\n  for await (const c of proc.stdout) {\n    bytes += c.byteLength;\n    if (bytes > MAX_BYTES) throw new Error("too big");\n    chunks.push(c);\n  }\n  const text = Buffer.concat(chunks).toString("utf8");\n' + LOOP);
  });

  it('a .slice(0, 1 MiB) before the split', async () => {
    await silent('app/api/d/route.ts', ROUTE_HEAD + CONCAT + '  const head = text.slice(0, 1024 * 1024);\n  return Response.json(head.split("\\n").map((l) => l));\n}\n'.replace('const head = text.slice', 'const t2 = text.slice').replace('head.split', 't2.split'));
  });

  it('the fix: TextDecoder stream:true per chunk, and readline', async () => {
    await silent('app/api/e/route.ts', ROUTE_HEAD + '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const dec = new TextDecoder();\n  let carry = "";\n  const out = [];\n  for await (const c of proc.stdout) {\n    const parts = (carry + dec.decode(c, { stream: true })).split("\\n");\n    carry = parts.pop() ?? "";\n    for (const l of parts) out.push(JSON.parse(l));\n    await new Promise((r) => setTimeout(r, 0));\n  }\n  return Response.json(out);\n}\n');
    await silent('app/api/f/route.ts', ROUTE_HEAD + '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const text = await new Response(proc.stdout).text();\n  const rl = readline.createInterface({ input: stream });\n  return Response.json(text.split("\\n").map((l) => l));\n}\n');
  });

  it('split with no per-line walk: [0], .length, an unrelated variable', async () => {
    await silent('app/api/g/route.ts', ROUTE_HEAD + CONCAT + '  return new Response(text.split("\\n")[0]);\n}\n');
    await silent('app/api/h/route.ts', ROUTE_HEAD + CONCAT + '  return Response.json(text.split("\\n").length);\n}\n');
  });

  it('fs.readFileSync of a known small file, and a short header string', async () => {
    await silent('app/api/i/route.ts', ROUTE_HEAD + '  const text = fs.readFileSync("package.json", "utf8");\n' + LOOP);
    await silent('app/api/j/route.ts', ROUTE_HEAD + '  const header = req.headers.get("x-lines") ?? "";\n  const out = header.split("\\n").map((l) => l.trim());\n  return Response.json(out);\n}\n');
  });

  it('a callee split fed from a capped, non-stream string (staticSecurityScan shape)', async () => {
    write(tmp, 'src/lib/scan.ts', 'export function scan(diff: string) {\n  const out = [];\n  for (const l of diff.split("\\n")) out.push(l);\n  return out;\n}\n');
    await silent('src/lib/gate.ts', 'import { scan } from "./scan";\nexport function check(raw: string) {\n  const text = raw.slice(0, 150000);\n  return scan(text);\n}\napp.get("/g", () => 1);\n');
  });

  it('an unresolvable cap is "not checked", never a hit', async () => {
    write(tmp, 'app/api/k/route.ts', 'import { LIMIT } from "@/config";\n' + ROUTE_HEAD + '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const chunks = [];\n  let bytes = 0;\n  for await (const c of proc.stdout) {\n    bytes += c.byteLength;\n    if (bytes > LIMIT) break;\n    chunks.push(c);\n  }\n  const text = Buffer.concat(chunks).toString("utf8");\n' + LOOP);
    const cs = await run(tmp);
    assert.strictEqual(fired(cs).length, 0);
    assert.ok(cs.some((c) => /not-checked/.test(c.name) && c.passed));
  });

  const PROD = (cap) => '  const proc = Bun.spawn(["git", "log"], { stdout: "pipe" });\n  const chunks = [];\n  for await (const c of proc.stdout) chunks.push(c);\n  const text = Buffer.concat(chunks).toString("utf8")' + cap + ';\n';
  it('a 1 MiB .slice chained directly on the producer is a cap', async () => {
    await silent('app/api/m/route.ts', ROUTE_HEAD + PROD('.slice(0, 1024 * 1024)') + LOOP);
    await silent('app/api/m2/route.ts', ROUTE_HEAD + PROD('.substring(0, 512 * 1024)') + LOOP);
  });
  it('control: a chained slice above 1 MiB still fires', async () => {
    write(tmp, 'app/api/m3/route.ts', ROUTE_HEAD + PROD('.slice(0, 8 * 1024 * 1024)') + LOOP);
    assert.strictEqual(fired(await run(tmp)).length, 1);
  });
  it('a chained slice with an unresolvable cap is not checked, never clean', async () => {
    write(tmp, 'app/api/m4/route.ts', 'import { LIMIT } from "@/config";\n' + ROUTE_HEAD + PROD('.slice(0, LIMIT)') + LOOP);
    const cs = await run(tmp);
    assert.strictEqual(fired(cs).length, 0);
    assert.ok(cs.some((c) => /not-checked/.test(c.name) && c.passed));
  });

  it('a slice that is not the producer chain\'s own cap does not silence it', async () => {
    const cases = {
      comma: ', head = other.slice(0, 10)',
      arg: '.replace(a.slice(0, 3), "")',
      operand: ' + y.substring(0, 10)',
      grown: '.slice(0, 100).concat(big)',
      boundary: '.slice(0, 1048577)',
    };
    for (const [k, cap] of Object.entries(cases)) {
      write(tmp, 'app/api/r-' + k + '/route.ts', ROUTE_HEAD + PROD(cap) + LOOP);
    }
    const f = fired(await run(tmp));
    for (const k of Object.keys(cases)) assert.ok(f.some((x) => x.name.includes('r-' + k + '/')), k + ' must fire');
  });
  it('a .subarray(0, 1 MiB) before toString is a cap', async () => {
    await silent('app/api/sa/route.ts', ROUTE_HEAD + '  const chunks = [];\n  for await (const c of Bun.spawn(["git"], { stdout: "pipe" }).stdout) chunks.push(c);\n  const text = Buffer.concat(chunks).subarray(0, 1024 * 1024).toString("utf8");\n' + LOOP);
  });
  it('a cap followed on the next line by an operator is uncapped', async () => {
    write(tmp, 'app/api/ml1/route.ts', ROUTE_HEAD + PROD('.slice(0, 1024 * 1024)\n    + extra') + LOOP);
    const f = fired(await run(tmp));
    assert.ok(f.some((x) => x.name.includes('ml1/')), 'multiline + must fire');
    assert.ok(!(await run(tmp)).some((x) => x.passed && /not-checked/.test(x.name)));
  });
  it('a multiline chain whose slice is on its own line is capped', async () => {
    await silent('app/api/ml2/route.ts', ROUTE_HEAD + PROD('\n    .slice(0, 1024 * 1024)') + LOOP);
  });
  it('inline Buffer.concat(chunks).toString().split(...).forEach fires in a handler', async () => {
    write(tmp, 'app/api/il/route.ts', ROUTE_HEAD + '  const chunks = [];\n  for await (const c of Bun.spawn(["git"], { stdout: "pipe" }).stdout) chunks.push(c);\n  Buffer.concat(chunks).toString().split("\\n").forEach((l) => JSON.parse(l));\n  return new Response("");\n}\n');
    assert.strictEqual(fired(await run(tmp)).length, 1);
  });
  it('evalNumeric handles the cap grammar', () => {
    assert.strictEqual(evalNumeric('64 * 1024 * 1024'), 67108864);
    assert.strictEqual(evalNumeric('1 << 20'), 1048576);
    assert.strictEqual(evalNumeric('512 * 1024'), 524288);
    assert.strictEqual(evalNumeric('foo'), null);
  });
});
