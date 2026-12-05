'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const SSRFModule = require('../src/modules/ssrf');
const SecurityModule = require('../src/modules/security');

const ROOT = path.resolve(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1x-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1x-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const normSlug = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');

async function scanSnippet(ModClass, prefix, code) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w24-'));
  try {
    fs.writeFileSync(path.join(tmp, 'app.js'), code);
    const mod = new ModClass(), res = new TestResult(mod.name || 'w24'), cfg = new GateTestConfig(tmp);
    cfg.hosted = true; cfg.targetUrl = null;
    await mod.run(res, cfg);
    return res.checks.filter((c) => !c.passed && c.severity !== 'info' && String(c.name || '').startsWith(prefix));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
const scanSsrf = (code) => scanSnippet(SSRFModule, 'ssrf:tainted-url', code);
const scanPath = (code) => scanSnippet(SecurityModule, 'security:path-traversal', code);

describe('P2.1x Wave 24 standing proof (ssrf:tainted-url + security:path-traversal)', () => {
  it('promotes ssrf:tainted-url and security:path-traversal to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    assert.equal(webRaw, fs.readFileSync(LIB_STANDING_PATH, 'utf8'));
    const standing = JSON.parse(webRaw);
    for (const ruleId of ['ssrf:tainted-url', 'security:path-traversal']) {
      const e = standing.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp === 0, `${ruleId}: ${JSON.stringify(e)}`);
    }
  });

  it('has zero holdout overlap, pinned 40-hex SHAs, and <= 2 TP per (rule, repo)', () => {
    const vDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const hSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual([...vDoc.apply].sort(), ['security:path-traversal', 'ssrf:tainted-url']);
    const counts = new Map();
    for (const v of vDoc.verdicts) {
      assert.ok(!hSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const k = `${v.rule}\u0000${v.repo}`, n = (counts.get(k) || 0) + 1;
      assert.ok(n <= 2, `cap exceeded: ${k}`); counts.set(k, n);
    }
    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 130);
    for (const r of pDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !hSet.has(normSlug(r.url || r.slug)), `bad repo entry: ${r.slug}`);
    }
  });

  // control-pair: ssrf:tainted-url
  it('ssrf:tainted-url control pair + real-world FP root-cause regressions', async () => {
    for (const bad of [
      'app.get("/p", async (req, res) => { const r = await axios.get(req.query.url); res.send(r.data); });',
      'app.get("/p", async (req, res) => { await fetch("https://" + req.query.host + "/api"); });',
      'app.get("/p", async (req, res) => { const u = req.query.url; const h = new URL(u).hostname; if (![h].includes(h)) return; await axios.head(u); });',
      'app.get("/p", async (req, res) => { if (!/^https?:\\/\\//.test(req.query.url)) return; await fetch(req.query.url); });',
    ]) assert.equal((await scanSsrf(bad)).length, 1);
    for (const safe of [
      'app.get("/u", async (req, res) => { res.json(await client.users.fetch(req.query.id)); });',
      'app.get("/v", async (req, res) => { await axios.get("https://api.example.com/v1?q=" + encodeURIComponent(req.query.q)); });',
      'const API_BASE = "https://api.example.com/v1/";\napp.get("/v/:id", (req) => { request(API_BASE + req.params.id + ".png"); });',
      'app.get("/geo/:lat/:lng", async (req) => { const lat = req.params.lat, lng = req.params.lng; await axios.get("https://nominatim.example.org/reverse?" + "lat=" + lat + "&lon=" + lng); });',
      'app.post("/c", async (req, res) => { const u = req.body.url; const h = new URL(u).hostname; if (!["a.example.com","b.example.com"].includes(h)) return res.status(400).end(); await axios.head(u); });',
      'app.get("/img", async (req, res) => { if (!isValidUrl(req.query.url)) return res.status(403).end(); await axios.get(req.query.url); });',
      'app.get("/t", async (req) => { const p = url.parse(req.query.q); if (p.hostname === "a.example.com" || p.hostname === "b.example.com") { await axios.get(req.query.q); } });',
      'app.get("/d", async (req, res) => { if (!req.query.url || !/^https?:\\/\\/\\w+\\.donmai\\.us\\//.test(req.query.url)) return res.status(400).end(); await axios.get(req.query.url); });',
    ]) assert.equal((await scanSsrf(safe)).length, 0);
  });

  // control-pair: security:path-traversal
  it('security:path-traversal control pair + real-world FP root-cause regressions', async () => {
    for (const bad of [
      'app.get("/f/:name", (req, res) => { fs.readFile("./files/" + req.params.name, (e, d) => res.send(d)); });',
      'app.post("/w", (req, res) => { fs.writeFile(req.body.path, req.body.data, () => res.end()); });',
      'app.get(/^(.+)$/, (req, res) => { res.sendFile(__dirname + req.params[0]); });',
      'app.get("/r/:f", (req, res) => { res.sendFile(req.params.f, { root: "/" }); });',
    ]) assert.equal((await scanPath(bad)).length, 1);
    for (const safe of [
      'const path = require("path");\napp.get("/f/:name", (req, res) => { fs.readFile(path.join(__dirname, "files", path.basename(req.params.name)), (e, d) => res.send(d)); });',
      'app.post("/save", (req, res) => { fs.writeFile("./output/output.json", JSON.stringify(req.body), () => res.end()); });',
      'app.get("/:page", (req, res) => { res.sendFile(`src/${req.params.page}.html`, { root: __dirname }); });',
      'const path = require("path");\napp.get("/s/:name", (req, res) => { const options = { root: path.join(__dirname, "public") }; res.sendFile(req.params.name, options); });',
      'app.get(/(\\/examples\\/[a-zA-Z_0-9]+\\.zip)$/, (req, res) => { res.download(__dirname + req.params[0]); });',
      'app.get("/exp/:token", (req, res) => { const idx = tokens.indexOf(req.params.token); if (idx === -1) { res.sendStatus(404); return; } res.download(`./out/${req.params.token}.docx`); });',
    ]) assert.equal((await scanPath(safe)).length, 0);
  });
});
