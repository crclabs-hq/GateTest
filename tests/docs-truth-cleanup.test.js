'use strict';

/**
 * Regression guards for GT-F.70 (D-AI), GT-F.47 (D-AA), and the CONTRIBUTING.md
 * part of GT-F.73 (D-P). Every validator has a positive and negative control pair.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** Extract markdown links and inline URLs, plus backticked repo file paths. */
function checkContributingLinks(markdown, rootDir) {
  const problems = [];
  const markdownLinks = [...markdown.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  const bareUrls = [...markdown.matchAll(/https?:\/\/[^\s)>`"']+/g)].map((m) => m[0]);

  for (const target of markdownLinks) {
    if (/^https?:\/\//i.test(target)) {
      if (/github\.com\/crclabs-hq/i.test(target)) {
        problems.push(`dead frozen GitHub link: ${target}`);
      }
      if (/gatetest\.ai\b/i.test(target)) {
        problems.push(`retired gatetest.ai link: ${target}`);
      }
      continue;
    }
    if (target.startsWith('#') || /^mailto:/i.test(target)) continue;
    const clean = target.split('#')[0];
    if (clean && !fs.existsSync(path.join(rootDir, clean))) {
      problems.push(`missing relative link target: ${target}`);
    }
  }

  for (const url of bareUrls) {
    if (/github\.com\/crclabs-hq/i.test(url)) {
      problems.push(`dead frozen GitHub URL: ${url}`);
    }
    if (/gatetest\.ai\b/i.test(url)) {
      problems.push(`retired gatetest.ai URL: ${url}`);
    }
  }

  // Check concrete backticked repo file paths (skip templates with `<...>`).
  for (const m of markdown.matchAll(/`((?:src|bin|scripts|tests|docs|packages)\/[^`\s]+)`/g)) {
    const cited = m[1];
    if (cited.includes('<') || cited.includes('*')) continue;
    if (!fs.existsSync(path.join(rootDir, cited))) {
      problems.push(`missing repo path cited: ${cited}`);
    }
  }

  return [...new Set(problems)];
}

/** Check competitive benchmark doc drops SonarQube Docker/WSL2 leg cleanly. */
function checkBenchmarkDoc(markdown) {
  const problems = [];
  if (/\*\*SonarQube:\*\*\s*still deferred/i.test(markdown)) {
    problems.push('SonarQube leg is still marked deferred instead of dropped');
  }
  if (!/SonarQube.*dropped/i.test(markdown)) {
    problems.push('SonarQube leg must explicitly state it was dropped');
  }
  if (!/self-contained/i.test(markdown)) {
    problems.push('Benchmark doc must state it stays self-contained');
  }
  return problems;
}

/** Check MCP/roadmap doc names /api/mcp as shipped truth and defers mcp.gatetest subdomain. */
function checkMcpEndpointTruth(markdown) {
  const problems = [];
  const normalized = markdown.replace(/\s+/g, ' ');
  if (!/https:\/\/gatetest\.io\/api\/mcp/.test(normalized)) {
    problems.push('must name https://gatetest.io/api/mcp as the shipped endpoint');
  }
  if (!/mcp\.gatetest(?:\.io)?[^.]*deferred|deferred[^.]*mcp\.gatetest(?:\.io)?/i.test(normalized)) {
    problems.push('must state that the separate mcp.gatetest subdomain is deferred');
  }
  if (/https:\/\/gatetest\.ai\/api\/mcp/.test(normalized)) {
    problems.push('must not cite retired https://gatetest.ai/api/mcp');
  }
  return problems;
}

describe('GT-F.70 (D-AI): self-contained competitive benchmark without SonarQube Docker/WSL2 leg', () => {
  it('docs/COMPETITIVE-BENCHMARK.md drops the SonarQube leg cleanly', () => {
    const doc = read('docs/COMPETITIVE-BENCHMARK.md');
    assert.deepEqual(checkBenchmarkDoc(doc), []);
    assert.match(doc, /D-AI/);
  });

  it('archived KI #46 records that the SonarQube Docker/WSL2 leg is dropped', () => {
    const row = read('docs/HISTORY-2026-12-06-resolved-kis.md').split('\n').find((l) => l.startsWith('| 46 |'));
    assert.ok(row, 'KI #46 row should exist');
    assert.match(row, /dropped/i);
    assert.match(row, /D-AI/);
    assert.match(row, /\*\*Plan: GT-F\.70\.\*\*/);
    assert.doesNotMatch(row, /Craig action \(reboot\)/i);
  });

  it('website/app/data/head-to-head.json continues to report SonarQube honestly as not measured', () => {
    const h2h = JSON.parse(read('website/app/data/head-to-head.json'));
    assert.equal(h2h.tools.sonarqube.status, 'not measured');
    assert.ok(h2h.tools.sonarqube.reason.length > 10);
  });

  it('control pair: deferred wording fails, self-contained dropped wording passes', () => {
    const stale = '**SonarQube:** still deferred (Known Issue #46).\n';
    assert.ok(checkBenchmarkDoc(stale).length >= 2);
    const fixed = '**SonarQube:** dropped (decision D-AI) so the benchmark stays self-contained.\n';
    assert.deepEqual(checkBenchmarkDoc(fixed), []);
  });
});

describe('GT-F.47 (D-AA): shipped /api/mcp truth and deferred mcp.gatetest subdomain', () => {
  it('archived KI #45 describes https://gatetest.io/api/mcp as production truth and defers mcp.gatetest', () => {
    const row = read('docs/HISTORY-2026-12-06-resolved-kis.md').split('\n').find((l) => l.startsWith('| 45 |'));
    assert.ok(row, 'KI #45 row should exist');
    assert.deepEqual(checkMcpEndpointTruth(row), []);
    assert.match(row, /\*\*Plan: GT-F\.47\.\*\*/);
  });

  it('docs/MCP-SETUP.md, packages/mcp-remote/README.md, and docs/deploy/JARVIS-MCP-DEPLOY.md agree with /api/mcp', () => {
    for (const rel of ['docs/MCP-SETUP.md', 'packages/mcp-remote/README.md', 'docs/deploy/JARVIS-MCP-DEPLOY.md']) {
      assert.deepEqual(checkMcpEndpointTruth(read(rel)), [], rel);
    }
    assert.ok(fs.existsSync(path.join(ROOT, 'website/app/api/mcp/route.ts')), 'shipped route must exist');
    for (const manifest of ['server.json', 'packages/mcp-server/server.json']) {
      const parsed = JSON.parse(read(manifest));
      const remote = (parsed.versions || []).find((v) => v.registryType === 'remote');
      assert.equal(remote && remote.transport && remote.transport.type, 'streamable-http', manifest);
      assert.equal(remote && remote.transport && remote.transport.url, 'https://gatetest.io/api/mcp', manifest);
    }
  });

  it('control pair: retired .ai URL or unshipped subdomain promise fails, shipped /api/mcp truth passes', () => {
    const bad = 'Remote endpoint is https://gatetest.ai/api/mcp while mcp.gatetest.ai waits on DNS.';
    assert.ok(checkMcpEndpointTruth(bad).length >= 2);
    const good = 'Production endpoint is https://gatetest.io/api/mcp; the separate mcp.gatetest.io subdomain is deferred.';
    assert.deepEqual(checkMcpEndpointTruth(good), []);
  });
});

describe('GT-F.73 (D-P — CONTRIBUTING.md only): public links and cited paths resolve cleanly', () => {
  it('CONTRIBUTING.md has zero dead GitHub/retired links and every cited path resolves', () => {
    const md = read('CONTRIBUTING.md');
    assert.deepEqual(checkContributingLinks(md, ROOT), []);
    assert.match(md, /https:\/\/gatetest\.io\/support/);
    assert.match(md, /https:\/\/gatetest\.io\b/);
    assert.match(md, /https:\/\/merjax\.com\/ccantynz\/gatetest/);
    assert.match(md, /\[CLAUDE\.md\]\(CLAUDE\.md\)/);
  });

  it('control pair: dead GitHub link and missing repo path fail, real links and paths pass', () => {
    const bad = [
      'git clone https://github.com/crclabs-hq/GateTest',
      'See [Issues](https://github.com/crclabs-hq/GateTest/issues) and [Missing](NO_SUCH_FILE_9F3A.md).',
      'Extend `src/modules/base.js`.',
    ].join('\n');
    const found = checkContributingLinks(bad, ROOT);
    assert.ok(found.some((p) => /dead frozen GitHub/.test(p)));
    assert.ok(found.some((p) => /NO_SUCH_FILE_9F3A\.md/.test(p)));
    assert.ok(found.some((p) => /src\/modules\/base\.js/.test(p)));

    const good = [
      'See [CLAUDE.md](CLAUDE.md) and [Support](https://gatetest.io/support).',
      'Extend `src/modules/base-module.js`.',
    ].join('\n');
    assert.deepEqual(checkContributingLinks(good, ROOT), []);
  });
});
