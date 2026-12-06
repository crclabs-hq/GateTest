'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { auditEdgeProxy } = require('../src/core/edge-proxy-posture');
const CronExpressionModule = require('../src/modules/cron-expression');
const { ruleIdentity } = require('../src/core/rule-identity');
const { minDistinctRepos } = require('../src/core/rule-standing');

const ROOT = path.join(__dirname, '..');
const fromRoot = (...segs) => path.join(ROOT, ...segs);
const readJson = (...segs) => JSON.parse(fs.readFileSync(fromRoot(...segs), 'utf8'));
const PROMOTED = ['web-headers:directory-listing-enabled', 'web-headers:wildcard-cors-with-credentials'];
const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function withTempTree(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w45-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body, 'utf8');
    }
    return await fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1as Wave 45 — edge reverse-proxy standing promotion & proxy/cron FP fixes', () => {
  it('promotes both Wave 45 rules to proven standing (n >= 73, WLB >= 0.95) and syncs lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(fromRoot('website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(fromRoot('lib', 'rule-standing.json'), 'utf8'), webRaw);
    const ledger = JSON.parse(webRaw);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true, `${ruleId} must be proven with controlPair`);
      assert.ok(e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05 && e.distinctRepos >= minDistinctRepos(e.tp), `${ruleId} failed standing bar`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), pinned 40-hex SHAs, and >= 10 clean negative controls', () => {
    const verdictsDoc = readJson('reliability-corpus', 'verdicts', 'p2-1as-real-world-oss-2026-12-05.json');
    const proofDoc = readJson('docs', 'proofs', 'p2-1as-real-world-oss-2026-12-05.json');
    const holdoutSet = new Set((readJson('reliability-corpus', 'holdout', 'list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus', 'real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual([...verdictsDoc.apply].sort(), [...PROMOTED].sort());
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    for (const r of proofDoc.repositories) assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `invalid/overlap: ${r.slug}`);
  });

  // control-pair: web-headers:directory-listing-enabled
  it('web-headers:directory-listing-enabled flags Nginx/Apache/Caddy directory listing, stays quiet on hardened configs, and handles build/ dirs', async () => {
    const byRule = (rule) => (d) => auditEdgeProxy(d).findings.filter((f) => f.ruleId === rule);
    const safe = await withTempTree({
      'build/ignored.conf': 'autoindex on;\n', 'nginx.conf': 'server {\n  # autoindex on;\n  autoindex off;\n}\n',
      '.htaccess': 'Options -Indexes +FollowSymLinks\n', Caddyfile: 'app.example.invalid {\n  file_server\n}\n',
    }, byRule('web-headers:directory-listing-enabled'));
    assert.deepEqual(safe, []);
    const vuln = await withTempTree({
      'nginx.conf': 'server {\n  location /static/ {\n    autoindex on;\n  }\n}\n', '.htaccess': 'Options +Indexes\n', Caddyfile: 'app.example.invalid {\n  file_server browse\n}\n',
    }, byRule('web-headers:directory-listing-enabled'));
    assert.equal(vuln.length, 3);
  });

  // control-pair: web-headers:wildcard-cors-with-credentials
  it('web-headers:wildcard-cors-with-credentials respects multi-line block scope & real allowlists while flagging weak/wildcard origin checks', async () => {
    const safeRep = await withTempTree({
      'split.conf': 'server {\n  location /static {\n    add_header Access-Control-Allow-Origin *;\n  }\n  location /api {\n    add_header Access-Control-Allow-Origin https://app.example.invalid;\n    add_header Access-Control-Allow-Credentials true;\n  }\n}\n',
      'allowlist.conf': 'server {\n  location /api {\n    if ($http_origin ~* "^https?://([a-z0-9-]+\\.)?app\\.example\\.invalid$") {\n      add_header Access-Control-Allow-Origin "$http_origin" always;\n      add_header Access-Control-Allow-Credentials true always;\n    }\n    if ($http_origin ~* "^https?://(app|admin)\\.example\\.invalid$") {\n      add_header Access-Control-Allow-Origin "$http_origin" always;\n      add_header Access-Control-Allow-Credentials true always;\n    }\n    if ($http_origin = "https://app.example.invalid") {\n      add_header Access-Control-Allow-Origin "$http_origin" always;\n      add_header Access-Control-Allow-Credentials true always;\n    }\n    if ($cors = "true") {\n      add_header Access-Control-Allow-Origin "$http_origin";\n      add_header Access-Control-Allow-Credentials true;\n    }\n    if ($cors_allowed) {\n      add_header Access-Control-Allow-Origin "$http_origin";\n      add_header Access-Control-Allow-Credentials true;\n    }\n  }\n}\n',
      '.htaccess': '<If "%{HTTP:Origin} =~ m#^https://app\\.example\\.invalid$#">\n  Header always set Access-Control-Allow-Origin "%{HTTP:Origin}"\n  Header always set Access-Control-Allow-Credentials "true"\n</If>\n',
    }, (d) => auditEdgeProxy(d));
    assert.equal(safeRep.auditedFiles.length, 3);
    assert.deepEqual(safeRep.findings.filter((f) => f.ruleId === 'web-headers:wildcard-cors-with-credentials'), []);
    const ngxWeak = (cond) => `server {\n  location /api {\n    ${cond} {\n      add_header Access-Control-Allow-Origin "$http_origin" always;\n      add_header Access-Control-Allow-Credentials true always;\n    }\n  }\n}\n`;
    const vuln = await withTempTree({
      'wild.conf': 'server {\n  location /api {\n    if ($request_method = OPTIONS) {\n      add_header Access-Control-Allow-Origin * always;\n      add_header Access-Control-Allow-Credentials true always;\n    }\n  }\n}\n',
      'reflect.conf': 'server {\n  location /api {\n    add_header Access-Control-Allow-Origin "$http_origin";\n    add_header Access-Control-Allow-Credentials true;\n  }\n}\n',
      'truthy.conf': ngxWeak('if ($http_origin)'), 'nonempty.conf': ngxWeak('if ($http_origin != "")'), 'wildcard-re.conf': ngxWeak('if ($http_origin ~* "^https?://.*$")'),
      'prefix-wild.conf': ngxWeak('if ($http_origin ~* "https?://.*example\\.com")'),
      'no-end-anchor.conf': ngxWeak('if ($http_origin ~* "^https?://example\\.com")'),
      'unescaped-dot.conf': ngxWeak('if ($http_origin ~* "example.com")'),
      'httpd.conf': '<If "%{HTTP:Origin} != \'\'">\n  Header always set Access-Control-Allow-Origin "%{HTTP:Origin}"\n  Header always set Access-Control-Allow-Credentials "true"\n</If>\n',
    }, (d) => auditEdgeProxy(d).findings.filter((f) => f.ruleId === 'web-headers:wildcard-cors-with-credentials'));
    assert.deepEqual(vuln.map((f) => f.file).sort(), ['httpd.conf', 'no-end-anchor.conf', 'nonempty.conf', 'prefix-wild.conf', 'reflect.conf', 'truthy.conf', 'unescaped-dot.conf', 'wild.conf', 'wildcard-re.conf']);
    const t0 = performance.now();
    const redosRep = await withTempTree({ 'redos.conf': ngxWeak(`if ($http_origin ~* "^https://${'a'.repeat(100000)}!$")`) }, (d) => auditEdgeProxy(d));
    assert.ok(performance.now() - t0 < 250, '100 KB hostile origin regex must stay linear-time (no ReDoS)');
    assert.equal(redosRep.findings.filter((f) => f.ruleId === 'web-headers:wildcard-cors-with-credentials').length, 1);
  });

  it('cron-expression ignores i18n JSON schedule keys, English phrases, and YAML booleans while flagging invalid schedules', async () => {
    await withTempTree({ 'src/i18n/en.json': '{"schedule": "Station work schedule"}\n', 'src/jobs.js': 'agenda.create("job").schedule("in 4 minutes");\n', 'config/app.yml': 'cron: true\n' }, async (dir) => {
      const mod = new CronExpressionModule();
      const run = async () => { const r = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } }; await mod.run(r, { projectRoot: dir }); return r.checks; };
      assert.deepEqual((await run()).filter((c) => !c.passed), []);
      fs.writeFileSync(path.join(dir, 'vercel.json'), '{"crons":[{"path":"/api/x","schedule":"0 0 *"}]}\n');
      assert.ok((await run()).some((c) => !c.passed && ruleIdentity(c) === 'cron:field-count'));
    });
  });
});
