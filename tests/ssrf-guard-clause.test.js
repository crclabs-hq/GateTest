const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SSRFModule = require('../src/modules/ssrf');

async function scanKeep(files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ssrf-gc-'));
  try {
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(tmp, rel), body);
    const result = { checks: [], addCheck(n, p, d = {}) { this.checks.push({ name: n, passed: p, ...d }); } };
    await new SSRFModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => c.passed === false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
const fires = async (src) => {
  const f = await scanKeep({ 'a.js': src });
  assert.ok(f.some((c) => c.kind === 'tainted-url'), 'expected ssrf:tainted-url, got ' + JSON.stringify(f.map((c) => c.name)));
};
const quiet = async (src) => {
  const f = await scanKeep({ 'a.js': src });
  assert.deepStrictEqual(f.map((c) => c.name), []);
};

describe('ssrf — taint survives control-flow blocks', () => {
  it('FIRES: guard clause between source and sink', () => fires(
    'async function h(req, res) {\n  const url = req.query.url;\n  if (!url) { return res.sendStatus(400); }\n  const r = await fetch(url);\n}\n'));
  it('FIRES: baseline without the guard', () => fires(
    'async function h(req, res) {\n  const url = req.query.url;\n  const r = await fetch(url);\n}\n'));
  for (const [name, mid] of [
    ['for', 'for (const x of [1]) {\n    log(x);\n  }'],
    ['while', 'while (n--) {\n    log(n);\n  }'],
    ['switch', 'switch (mode) {\n    case 1: break;\n  }'],
    ['try/catch', 'try {\n    log(1);\n  } catch (e) {\n    log(e);\n  }'],
  ]) {
    it(`FIRES: ${name} between source and sink`, () => fires(
      `async function h(req, res) {\n  const url = req.query.url;\n  ${mid}\n  await fetch(url);\n}\n`));
  }
  it('FIRES: nested callback inside the handler does not wipe taint', () => fires(
    'app.get("/x", async (req, res) => {\n  const url = req.query.url;\n  items.forEach((i) => {\n    log(i);\n  });\n  await fetch(url);\n});\n'));
  it('FIRES: class method handler', () => fires(
    'class C {\n  async handle(req, res) {\n    const url = req.body.target;\n    if (!url) {\n      return;\n    }\n    await fetch(url);\n  }\n}\n'));
  it('QUIET: same name in the NEXT top-level function', () => quiet(
    'async function a(req) {\n  const url = req.query.url;\n  log(url);\n}\nasync function b() {\n  const url = "https://api.example.com";\n  await fetch(url);\n}\n'));
  it('QUIET: unrelated same-named local declared in a nested function', () => quiet(
    'async function a(req) {\n  const url = req.query.url;\n  log(url);\n  const go = async () => {\n    const url = CONFIG_URL;\n    await fetch(url);\n  };\n}\n'));
  it('QUIET: URL validated through validateUrl', () => quiet(
    'async function h(req) {\n  const url = req.query.url;\n  if (!url) { return; }\n  validateUrl(url);\n  await fetch(url);\n}\n'));
  it('QUIET: constant URL', () => quiet(
    'async function h(req) {\n  if (!req) { return; }\n  await fetch("https://api.example.com/x");\n}\n'));
});

describe('ssrf — validation must concern the sink variable', () => {
  it('FIRES: allowlist check on another value does not clear the finding', () => fires(
    'async function h(req, other) {\n  const url = req.query.url;\n  if (allowedHosts.includes(other.hostname)) { log(1); }\n  await fetch(url);\n}\n'));
  it('FIRES: inline taint with validation of something else', () => fires(
    'async function h(req, other) {\n  if (allowedHosts.includes(other.hostname)) { log(1); }\n  await fetch(req.body.url);\n}\n'));
  it('QUIET: allowlist on the URL object derived from the variable', () => quiet(
    'async function h(req) {\n  const url = req.query.url;\n  const u = new URL(url);\n  if (!allowedHosts.includes(u.hostname)) return;\n  await fetch(url);\n}\n'));
  it('QUIET: hostname check on new URL(sameVar)', () => quiet(
    'async function h(req) {\n  const url = req.query.url;\n  if (new URL(url).hostname !== "api.example.com") return;\n  await fetch(url);\n}\n'));
  it('FIRES: suspicious-named variable, allowlist on something else', async () => {
    const f = await scanKeep({ 'a.js': 'async function h(cfg, other) {\n  if (allowedHosts.includes(other.hostname)) { log(1); }\n  await fetch(webhookUrl);\n}\n' });
    assert.ok(f.some((c) => c.kind === 'unvalidated-url-var'));
  });
  it('QUIET: suspicious-named variable validated on itself', () => quiet(
    'async function h(cfg) {\n  if (!allowedHosts.includes(new URL(webhookUrl).hostname)) return;\n  await fetch(webhookUrl);\n}\n'));
  it('QUIET: the variable goes through a guard(...) call before the fetch', () => quiet(
    'async function h(req, res) {\n  let url = String(req.body.url).trim();\n  if (!url) { return res.sendStatus(400); }\n  const g = await guard(url);\n  await fetch(url);\n}\n'));
  it('FIRES: a guard(...) call on a different value does not clear the finding', () => fires(
    'async function h(req, res, other) {\n  let url = String(req.body.url).trim();\n  if (!url) { return res.sendStatus(400); }\n  const g = await guard(other);\n  await fetch(url);\n}\n'));
});
