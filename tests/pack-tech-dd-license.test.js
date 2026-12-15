'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'tech-dd-license');

const {
  validatePackDirectory,
  validateAllPacks,
  loadValidatedPack,
} = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');
const { runPackAudit } = require('../bin/gatetest-audit');
const { grantFirstParty, _revokeFirstParty } = require('../src/core/licensed-modules');

before(() => grantFirstParty());
after(() => _revokeFirstParty());

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tech-dd-pack-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function validateCycloneDxExternal(bomObj, tempDir, filename) {
  assert.equal(bomObj && bomObj.bomFormat, 'CycloneDX');
  assert.equal(bomObj && bomObj.specVersion, '1.6');
  assert.ok(Array.isArray(bomObj.components));
  const bomPath = path.join(tempDir, filename);
  fs.writeFileSync(bomPath, `${JSON.stringify(bomObj, null, 2)}\n`, 'utf8');
  const cliBin = process.env.CYCLONEDX_BIN || '/opt/homebrew/bin/cyclonedx';
  const env = { ...process.env, TMPDIR: tempDir, TEMP: tempDir, TMP: tempDir };
  let res = spawnSync(cliBin, ['validate', '--input-version', 'v1_6', '--fail-on-errors', '--input-file', bomPath], { encoding: 'utf8', env });
  if (res.error && res.error.code === 'ENOENT') {
    res = spawnSync('cyclonedx', ['validate', '--input-version', 'v1_6', '--fail-on-errors', '--input-file', bomPath], { encoding: 'utf8', env });
  }
  if (res.error && res.error.code === 'ENOENT') {
    return { status: 'NOT CHECKED', reason: 'cyclonedx-cli-not-installed' };
  }
  assert.equal(res.error, undefined, `cyclonedx CLI failed to spawn: ${res.error && res.error.message}`);
  assert.equal(res.status, 0, `cyclonedx validate v1_6 failed:\n${res.stdout}\n${res.stderr}`);
  return res;
}

function writeContaminatedTargetRepo(repoDir) {
  writeFile(repoDir, 'package.json', JSON.stringify({
    name: 'acme-target-app',
    version: '2.4.0',
    dependencies: {
      'web-shell': '^1.2.0',
      '@langchain/core': '^0.3.10',
    },
  }, null, 2));

  writeFile(repoDir, 'package-lock.json', JSON.stringify({
    name: 'acme-target-app',
    version: '2.4.0',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'acme-target-app',
        version: '2.4.0',
        dependencies: { 'web-shell': '^1.2.0', '@langchain/core': '^0.3.10' },
      },
      'node_modules/web-shell': {
        version: '1.2.0',
        license: 'MIT',
        dependencies: { 'chart-suite': '^3.1.0' },
      },
      'node_modules/chart-suite': {
        version: '3.1.4',
        license: 'Apache-2.0',
        dependencies: { 'agpl-renderer': '^4.0.2' },
      },
      'node_modules/agpl-renderer': {
        version: '4.0.2',
        license: 'AGPL-3.0-only',
      },
      'node_modules/@langchain/core': {
        version: '0.3.10',
        license: 'MIT',
      },
    },
  }, null, 2));

  writeFile(repoDir, 'src/assistant.js', [
    "'use strict';",
    "const { PromptTemplate } = require('@langchain/core/prompts');",
    'function buildPrompt(topic) {',
    "  return PromptTemplate.fromTemplate('Summarize {topic}').format({ topic });",
    '}',
    'module.exports = { buildPrompt };',
    '',
  ].join('\n'));

  writeFile(repoDir, 'src/orders.js', [
    "'use strict';",
    'function fetchOrder(req, db) {',
    '  const orderId = req.query.orderId;',
    '  const sql = `SELECT * FROM orders WHERE id = ${orderId}`;',
    '  return db.query(sql);',
    '}',
    'module.exports = { fetchOrder };',
    '',
  ].join('\n'));
}

function writeCleanTargetRepo(repoDir) {
  writeFile(repoDir, 'package.json', JSON.stringify({
    name: 'clean-ledger-app',
    version: '1.0.0',
    dependencies: { 'ui-shell': '^1.0.0' },
  }, null, 2));

  writeFile(repoDir, 'package-lock.json', JSON.stringify({
    name: 'clean-ledger-app',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'clean-ledger-app', version: '1.0.0', dependencies: { 'ui-shell': '^1.0.0' } },
      'node_modules/ui-shell': { version: '1.0.0', license: 'MIT', dependencies: { 'icon-pack': '^2.0.0' } },
      'node_modules/icon-pack': { version: '2.0.0', license: 'Apache-2.0' },
    },
  }, null, 2));

  writeFile(repoDir, 'src/orders.js', [
    "'use strict';",
    'function fetchOrder(req, db) {',
    '  const orderId = Number(req.query.orderId);',
    "  return db.query('SELECT * FROM orders WHERE id = $1', [orderId]);",
    '}',
    'module.exports = { fetchOrder };',
    '',
  ].join('\n'));
}

describe('packs/tech-dd-license — contract compliance (G15:PACK-CONTRACT)', () => {
  it('passes validatePackDirectory (< 900 LOC) and validateAllPacks with zero violations', () => {
    const dirAudit = validatePackDirectory(PACK_DIR);
    assert.equal(dirAudit.ok, true, dirAudit.violations.join('\n'));
    assert.equal(dirAudit.packId, 'tech-dd-license');
    assert.ok(dirAudit.loc > 0 && dirAudit.loc <= 900, `expected <= 900 effective LOC, got ${dirAudit.loc}`);
    assert.equal(dirAudit.manifest.zeroEgress, true);
    assert.equal(dirAudit.manifest.standingThreshold, 0.95);

    const allAudit = validateAllPacks(REPO_ROOT);
    assert.equal(allAudit.ok, true, allAudit.violations.join('\n'));
    assert.ok(allAudit.packs.some((p) => p.packId === 'tech-dd-license' && p.ok));
  });
});

describe('packs/tech-dd-license — M4.3 Exit Gate (positive & negative controls)', () => {
  it('positive control: detects 3-hop AGPL-3.0-only path, AI SDK import, AST SQLi, emits Executive Dossier + valid SARIF 2.1.0 + CycloneDX 1.6 SBOM', () => {
    withTempDir((tmp) => {
      const targetDir = path.join(tmp, 'acme-target-app');
      writeContaminatedTargetRepo(targetDir);

      const coreContext = createCoreContext({ projectRoot: targetDir, repo: 'acme/target-app', commitSha: 'abc1234567890' });
      const loaded = loadValidatedPack(PACK_DIR, coreContext);
      const result = loaded.run({
        targetDir,
        repo: 'acme/target-app',
        commitSha: 'abc1234567890',
        timestamp: '2026-11-27T00:00:00.000Z',
        advisories: [
          {
            id: 'CVE-2026-44010',
            packageName: '@langchain/core',
            version: '0.3.10',
            ecosystem: 'npm',
            severity: 'high',
            affectedSymbols: ['PromptTemplate.fromTemplate'],
            description: 'Template interpolation injection in PromptTemplate.fromTemplate',
          },
        ],
      });

      assert.equal(result.verdict, 'BLOCKED');
      assert.equal(result.summary.strongCopyleft, 1);

      const copyleftFinding = result.findings.find((f) => f.ruleId === 'transitive-strong-copyleft');
      assert.ok(copyleftFinding, 'expected transitive-strong-copyleft finding');
      assert.equal(copyleftFinding.decision.effect, 'block');
      assert.equal(copyleftFinding.package, 'agpl-renderer');
      assert.equal(copyleftFinding.license, 'AGPL-3.0-only');
      assert.equal(copyleftFinding.hops, 3);
      assert.deepEqual(copyleftFinding.hopPath, ['root', 'web-shell', 'chart-suite', 'agpl-renderer']);

      const astFinding = result.findings.find((f) => f.ruleId === 'critical-ast-deal-blocker');
      assert.ok(astFinding, 'expected critical-ast-deal-blocker finding for SQLi');
      assert.equal(astFinding.decision.effect, 'block');
      assert.equal(astFinding.file, 'src/orders.js');

      const cveFinding = result.findings.find((f) => f.ruleId === 'reachable-advisory-cve');
      assert.ok(cveFinding, 'expected reachable-advisory-cve finding');
      assert.equal(cveFinding.decision.effect, 'block');

      assert.ok(result.aibomSummary && result.aibomSummary.aiPackages >= 1, 'expected AI SDK footprint detected');

      // Executive Data-Room Dossier checks
      assert.ok(result.dossier, 'expected Executive Data-Room Dossier');
      assert.equal(result.dossier.verdict, 'BLOCKED');
      assert.ok(result.dossier.dealBlockersCount >= 3, `expected >= 3 deal blockers, got ${result.dossier.dealBlockersCount}`);
      assert.ok(result.dossier.remediation.totalHoursMax > 0);
      assert.match(result.reports.md, /Executive Technical Due-Diligence Dossier — BLOCKED/);
      assert.match(result.reports.md, /root -> web-shell -> chart-suite -> agpl-renderer/);
      assert.match(result.reports.md, /gatetest-sovereign verify-attestation/);
      assert.ok(result.reports.html.includes('content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'"'));
      assert.ok(result.reports.html.includes('root -&gt; web-shell -&gt; chart-suite -&gt; agpl-renderer'));
      assert.doesNotMatch(result.reports.html, /https?:\/\//i);

      // JSON + SARIF 2.1.0 validation
      const parsedJson = JSON.parse(result.reports.json);
      assert.equal(parsedJson.verdict, 'BLOCKED');
      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));

      // External zero-mock CycloneDX 1.6 validation
      assert.equal(result.sbom.bomFormat, 'CycloneDX');
      assert.equal(result.sbom.specVersion, '1.6');
      validateCycloneDxExternal(result.sbom, tmp, 'contaminated-sbom.cdx.json');

      // End-to-end CLI execution via bin/gatetest-audit.js
      const cliRes = runPackAudit([
        targetDir,
        '--profile=tech-dd-license',
        `--packs-dir=${path.join(REPO_ROOT, 'packs')}`,
        '--format=md,html,json,sarif',
      ]);
      // Ledger standing enforcement: proven `transitive-strong-copyleft` blocks while unproven AST rules remain advisory.
      assert.equal(cliRes.verdict, 'BLOCKED');
      assert.equal(cliRes.exitCode, 1);
      assert.equal(cliRes.report.summary.blockingCount, 1);
      assert.ok(cliRes.report.summary.advisoryCount >= 1);
    });
  });

  it('negative control: clean all-MIT/Apache-2.0 M&A repo passes with Grade A, 0 deal blockers, 0 copyleft, and valid CycloneDX 1.6 SBOM', () => {
    withTempDir((tmp) => {
      const targetDir = path.join(tmp, 'clean-ledger-app');
      writeCleanTargetRepo(targetDir);

      const coreContext = createCoreContext({ projectRoot: targetDir, repo: 'acme/clean-ledger', commitSha: 'def9876543210' });
      const loaded = loadValidatedPack(PACK_DIR, coreContext);
      const result = loaded.run({
        targetDir,
        repo: 'acme/clean-ledger',
        commitSha: 'def9876543210',
        timestamp: '2026-11-27T00:00:00.000Z',
      });

      assert.equal(result.verdict, 'PASSED');
      assert.equal(result.findings.length, 0);
      assert.equal(result.summary.strongCopyleft, 0);
      assert.equal(result.summary.weakCopyleft, 0);
      assert.equal(result.dossier.verdict, 'PASSED');
      assert.equal(result.dossier.readinessGrade, 'A');
      assert.equal(result.dossier.dealBlockersCount, 0);
      assert.equal(result.dossier.remediation.totalHoursMax, 0);
      assert.equal(result.dossier.scorecard.coverageHonesty.complete, true);

      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));

      validateCycloneDxExternal(result.sbom, tmp, 'clean-sbom.cdx.json');
    });
  });

  it('four-state honesty control: repo without lockfiles reports NOT CHECKED and never fakes PASSED or Grade A', () => {
    withTempDir((tmp) => {
      const targetDir = path.join(tmp, 'no-lockfile-repo');
      writeFile(targetDir, 'src/clean.js', "'use strict';\nmodule.exports = (x) => Number(x) + 1;\n");

      const coreContext = createCoreContext({ projectRoot: targetDir, repo: 'acme/no-lockfiles' });
      const loaded = loadValidatedPack(PACK_DIR, coreContext);
      const result = loaded.run({ targetDir, repo: 'acme/no-lockfiles' });

      assert.equal(result.verdict, 'NOT CHECKED');
      assert.equal(result.dossier.verdict, 'NOT CHECKED');
      assert.equal(result.dossier.readinessGrade, 'NOT CHECKED');
      assert.ok(result.notChecked.some((nc) => nc.domain === 'licenseCompliance'));
    });
  });
});

describe('critical-ast-deal-blocker: sample code is advisory, shipped code blocks (control pair)', () => {
  const VULN = "function page(req) { const next = req.query.next; return '<a href=\"' + next + '\">go</a>'; }\n";
  const LISTING = "import fs from 'fs';\nconst dirs = fs.readdirSync(__dirname);\nfunction t() { return dirs.map(function (d) { return '<a href=\"/' + d + '\">x</a>'; }).join(''); }\n";
  const run = (rel, src) => withTempDir((dir) => {
    writeFile(dir, rel, src);
    return loadValidatedPack(PACK_DIR).run({ ...createCoreContext(), targetDir: dir });
  });
  const rule = (r) => r.findings.filter((f) => f.ruleId === 'critical-ast-deal-blocker');

  it('req.query into an href blocks in src/ and is advisory under examples/', () => {
    const shipped = rule(run('src/page.js', VULN));
    assert.equal(shipped.length, 1);
    assert.equal(shipped[0].decision.effect, 'block');
    const sample = rule(run('examples/page.js', VULN));
    assert.equal(sample.length, 1, 'still reported');
    assert.equal(sample[0].decision.effect, 'warn');
  });

  it('vite shapes: an escaped, base-prefixed href and a build-time-defines key walk are reported but never BLOCK; the real tainted shape still blocks', () => {
    const baseTs = [
      'function mw(rawBase) {',
      '  return function (req, res, next) {',
      '    const url = req.url;',
      '    const base = rawBase;',
      '    const redirectPath = joinUrlSegments(base, url);',
      '    res.end(`did you mean <a href="${escapeHTML(redirectPath)}">x</a>`);',
      '  };',
      '}',
    ].join('\n');
    const rb = rule(run('src/base.js', baseTs));
    assert.ok(rb.length >= 1, 'still reported');
    assert.ok(rb.every((f) => f.decision.effect === 'warn'), 'escaped, base-prefixed href is unproven: advisory');

    const envTs = [
      'const defines = __DEFINES__;',
      'const context = {};',
      'Object.keys(defines).forEach((key) => {',
      "  const segments = key.split('.');",
      '  let target = context;',
      '  for (let i = 0; i < segments.length; i++) {',
      '    const segment = segments[i];',
      '    if (i === segments.length - 1) { target[segment] = defines[key]; }',
      '    else { target = target[segment] || (target[segment] = {}); }',
      '  }',
      '});',
    ].join('\n');
    const re = rule(run('src/env.js', envTs));
    assert.ok(re.length >= 1 && re.every((f) => f.decision.effect === 'warn'), 'unproven pollution is advisory');

    const tainted = 'function p(req) { return `<a href="${req.query.next}">x</a>`; }';
    assert.equal(rule(run('src/tainted.js', tainted))[0].decision.effect, 'block', 'req.query into href blocks');
  });

  const HREF = (v) => `'<a href="' + ${v} + '">x</a>'`;
  const WALK = "let cur = config;\n for (let i = 0; i < parts.length - 1; i += 1) { const key = parts[i]; cur = cur[key] || (cur[key] = {}); }\n cur[parts[parts.length - 1]] = 1;";
  const BLOCKS = {
    'destructured query': `function page(req, res) { const { u } = req.query; res.send(${HREF('u')}); }\n`,
    'parameter flow': `function link(u) { return ${HREF('u')}; }\napp.get('/', (req, res) => { res.send(link(req.query.u)); });\n`,
    'prototype pollution': `app.post('/', (req, res) => { const parts = req.body.path.split('.');\n ${WALK} });\n`,
    'prototype pollution through a merge helper': "function merge(dst, src) {\n for (const k in src) {\n  if (typeof src[k] === 'object') dst[k] = merge(dst[k] || {}, src[k]);\n  else dst[k] = src[k];\n }\n return dst;\n}\napp.post('/', (req, res) => { merge({}, req.body); });\n",
    'body stream': `http.createServer((req, res) => { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.end(${HREF('body')}); }); });\n`,
    'a key written from the request': `const visits = {};\nfunction page(req, res) { visits[req.query.url] = 1; let html = ''; for (const u in visits) html += ${HREF('u')}; res.send(html); }\n`,
    'pushed into what a method returns': `const links = [];\nconst store = { all() { return links; } };\napp.post('/', (req, res) => { store.all().push(req.body.url); res.send(links.map((u) => { return ${HREF('u')}; }).join('')); });\n`,
    'a named fill under forEach(fn, l)': `function fill(q) { this.push(q); }\nfunction page(req, res) { const l = []; [req.query.u].forEach(fill, l); res.send(${HREF('l[0]')}); }\n`,
    'an unproven href above a proven one': `function page(req, res, p) { const a = ${HREF('p')};\n res.send(${HREF('req.query.u')}); }\n`,
    'koa ctx.query': `function page(ctx) { ctx.body = ${HREF('ctx.query.u')}; }\n`,
    'lambda event.queryStringParameters': `export function handler(event) { return ${HREF('event.queryStringParameters.u')}; }\n`,
    'req.cookies': `function page(req, res) { res.send(${HREF('req.cookies.u')}); }\n`,
    'req.get header': `function page(req, res) { const u = req.get('referer'); res.send(${HREF('u')}); }\n`,
    'hono c.req.header': `app.get('/', (c) => { const u = c.req.header('x-next'); return c.html(${HREF('u')}); });\n`,
    'url.parse(req.url, true).query': `function page(req, res) { const { query } = url.parse(req.url, true); res.end(${HREF('query.u')}); }\n`,
    'next req.nextUrl.searchParams': `export function GET(req) { const u = req.nextUrl.searchParams.get('u'); return new Response(${HREF('u')}); }\n`,
  };
  for (const [name, src] of Object.entries(BLOCKS)) {
    it(`BLOCKED, as main: ${name}`, () => {
      const found = rule(run('src/page.js', src));
      assert.ok(found.some((f) => f.decision.effect === 'block'), JSON.stringify(found.map((f) => [f.line, f.decision])));
      assert.ok(rule(run('examples/page.js', src)).every((f) => f.decision.effect === 'warn'), 'sample code stays advisory');
    });
  }
  it('an unproven shape beside no proven one is reported, advisory', () => {
    const found = rule(run('src/page.js', `function page(p) { return ${HREF('p')}; }\n`));
    assert.deepEqual(found.map((f) => f.decision.effect), ['warn']);
  });

  it('a readdirSync-derived href is reported in both places and blocks in neither', () => {
    for (const rel of ['src/t.js', 'examples/t.js']) assert.deepEqual(rule(run(rel, LISTING)).map((f) => f.decision.effect), ['warn']);
  });
});
