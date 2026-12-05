'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OPTIONAL_CORE_MODULES, createCoreContext, loadOptionalCore } = require('../src/core/pack-context');
const {
  EXTENDED_CLI_COMMANDS, EXTENDED_CLI_COMMAND_NAMES,
  listExtendedCommands, formatExtendedHelp, dispatchExtendedCommand,
} = require('../src/core/sovereign-extended-cli');
const {
  EXTENDED_SOVEREIGN_TOOL_NAMES, ENTERPRISE_SOVEREIGN_TOOL_NAMES, ENTERPRISE_SOVEREIGN_TOOL_DEFS,
  dispatchEnterpriseSovereignTool, dispatchExtendedSovereignTool,
} = require('../src/core/mcp-sovereign-extended');
const { SOVEREIGN_TOOL_NAMES } = require('../src/core/mcp-sovereign-tools');

const WAVE35_40_MODULES = Object.freeze([
  ['wp-release-certifier', ['certifyWordPressPlugin', 'verifyWordPressCertification', 'writeCertificationArtifacts']],
  ['dataroom-packager', ['packageDataRoom', 'verifyDataRoom']],
  ['board-audit-brief', ['buildBoardAuditBrief', 'writeBoardAuditBrief', 'verifyBoardAuditBriefDsse']],
  ['cra-incident-dossier', ['buildCraIncidentDossier', 'verifyCraIncidentDossier', 'writeCraIncidentDossier']],
  ['agent-policy-verifier', ['auditAgentPolicyDir', 'verifyAgentPolicyAttestation']],
  ['compliance-trend-diff', ['compareComplianceSnapshots', 'compareSnapshotFiles', 'verifyComplianceTrendDsse']],
  ['oci-hardening-attestor', ['auditOciBuildDir', 'verifyOciAttestation']],
  ['license-notice-generator', ['generateThirdPartyNotices', 'generateNoticesFromSbomFile', 'verifyThirdPartyNoticesDsse']],
]);

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w36b-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const parseMcpOk = (res) => {
  assert.notEqual(res.isError, true, `Unexpected MCP error: ${res.content[0].text}`);
  return JSON.parse(res.content[0].text);
};

describe('Wave 36B — pack-context registration (29 -> 37 optional core modules)', () => {
  it('registers and loads all 8 Wave 35-40 engines via CoreContext.loadOptionalCore', () => {
    assert.equal(Object.isFrozen(OPTIONAL_CORE_MODULES), true);
    assert.equal(OPTIONAL_CORE_MODULES.size, 37 + 13);
    const ctx = createCoreContext();
    for (const [name, fns] of WAVE35_40_MODULES) {
      assert.equal(OPTIONAL_CORE_MODULES.has(name), true, `Missing ${name}`);
      const mod = ctx.loadOptionalCore(name);
      assert.ok(mod && typeof mod === 'object', `Failed to load ${name}`);
      for (const fn of fns) assert.equal(typeof mod[fn], 'function', `${name} missing ${fn}`);
    }
  });

  it('negative control: rejects traversal, unlisted, and non-string module names fail-closed', () => {
    const ctx = createCoreContext();
    for (const bad of ['../pack-context', './wp-release-certifier', 'wp-release-certifier.js', 'nonexistent-engine', '', null, undefined, 42]) {
      assert.equal(ctx.loadOptionalCore(bad), null);
      assert.equal(loadOptionalCore(bad), null);
    }
  });
});

describe('Wave 36B — sovereign-extended-cli modular router', () => {
  it('exposes all 8 frozen commands and renders global + per-command help', () => {
    assert.equal(Object.isFrozen(EXTENDED_CLI_COMMANDS), true);
    assert.deepEqual([...EXTENDED_CLI_COMMAND_NAMES], ['wp-certify', 'dataroom', 'board-brief', 'cra-notify', 'agent-policy', 'trend', 'oci-attest', 'notices']);
    assert.equal(listExtendedCommands().length, 8);
    assert.match(formatExtendedHelp(), /wp-certify/);
    assert.match(formatExtendedHelp('oci-attest'), /oci-attest/);
    const helpRes = dispatchExtendedCommand('help', []);
    assert.equal(helpRes.exitCode, 0);
    assert.equal(helpRes.verdict, 'PASSED');
    const badCmd = dispatchExtendedCommand('unknown-cmd', ['--json']);
    assert.equal(badCmd.exitCode, 2);
    assert.equal(badCmd.verdict, 'NOT CHECKED');
  });

  it('dispatches real offline fixtures with four-state exit codes and refuses path traversal', () => withTmp((tmp) => {
    const wpDir = path.join(tmp, 'wp');
    fs.mkdirSync(wpDir);
    fs.writeFileSync(path.join(wpDir, 'plugin.php'), '<?php\n/**\n * Plugin Name: SafePlugin\n * Version: 1.0.0\n * Requires PHP: 8.1\n * License: GPL-2.0-or-later\n */\nif (!defined("ABSPATH")) exit;\necho esc_html("ok");\n');
    const wpOk = dispatchExtendedCommand('wp-certify', ['--dir', wpDir, '--json']);
    assert.equal(wpOk.exitCode, 0);
    assert.equal(wpOk.verdict, 'PASSED');

    const ociDir = path.join(tmp, 'oci');
    fs.mkdirSync(ociDir);
    fs.writeFileSync(path.join(ociDir, 'Dockerfile'), 'FROM node:22-alpine\nUSER root\n');
    const ociBad = dispatchExtendedCommand('oci-attest', ['--dir', ociDir, '--json']);
    assert.equal(ociBad.exitCode, 1);
    assert.equal(ociBad.verdict, 'BLOCKED');

    const sbomPath = path.join(tmp, 'sbom.json');
    fs.writeFileSync(sbomPath, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'pkg-a', version: '1.0.0', licenses: [{ license: { id: 'MIT' } }] }] }));
    const noticesOk = dispatchExtendedCommand('notices', ['--sbom', sbomPath, '--json']);
    assert.equal(noticesOk.exitCode, 0);
    assert.equal(noticesOk.verdict, 'PASSED');

    const craPath = path.join(tmp, 'cra.json');
    fs.writeFileSync(craPath, JSON.stringify({ stage: 'early-warning-24h', product: { name: 'App', version: '1.0.0', vendor: 'Acme' }, incident: { id: 'INC-1', detectedAtIso: '2026-11-28T00:00:00Z', activelyExploited: true, summary: 'Actively exploited bug' } }));
    const craOk = dispatchExtendedCommand('cra-notify', ['--input', craPath, '--json']);
    assert.equal(craOk.exitCode, 0);

    const s1 = path.join(tmp, 's1.json');
    const s2 = path.join(tmp, 's2.json');
    fs.writeFileSync(s1, JSON.stringify({ label: 'v1', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 }));
    fs.writeFileSync(s2, JSON.stringify({ label: 'v2', verdict: 'BLOCKED', blockingCount: 2, advisoryCount: 0, notCheckedCount: 0 }));
    const trendBad = dispatchExtendedCommand('trend', ['--snapshot', s1, '--snapshot', s2, '--json']);
    assert.equal(trendBad.exitCode, 1);
    assert.equal(trendBad.verdict, 'BLOCKED');

    const traversal = dispatchExtendedCommand('agent-policy', ['--dir', '../escape', '--json']);
    assert.equal(traversal.exitCode, 2);
    assert.equal(traversal.verdict, 'NOT CHECKED');
    assert.match(traversal.error, /Path traversal/);
  }));
});

describe('Wave 36B — read-only zero-egress MCP enterprise tools', () => {
  it('preserves 6 core and 7 Wave-22D tool counts while adding 5 frozen Wave 35-40 tools', () => {
    assert.equal(SOVEREIGN_TOOL_NAMES.length, 6);
    assert.equal(EXTENDED_SOVEREIGN_TOOL_NAMES.length, 7);
    assert.equal(Object.isFrozen(ENTERPRISE_SOVEREIGN_TOOL_NAMES), true);
    assert.equal(Object.isFrozen(ENTERPRISE_SOVEREIGN_TOOL_DEFS), true);
    assert.deepEqual([...ENTERPRISE_SOVEREIGN_TOOL_NAMES], [
      'sovereign_wp_certify', 'sovereign_agent_policy', 'sovereign_oci_attest', 'sovereign_license_notices', 'sovereign_compliance_trend',
    ]);
    assert.equal(dispatchEnterpriseSovereignTool('unknown_tool', {}), null);
    assert.equal(dispatchEnterpriseSovereignTool('constructor', {}), null);
    assert.equal(dispatchExtendedSovereignTool('__proto__', {}), null);
  });

  it('executes all 5 read-only MCP tools on real fixtures and enforces workspace containment', () => withTmp((tmp) => {
    const ws = path.join(tmp, 'ws');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(ws);
    fs.mkdirSync(outside);

    const wpDir = path.join(ws, 'wp-bad');
    fs.mkdirSync(wpDir);
    fs.writeFileSync(path.join(wpDir, 'bad.php'), '<?php echo $_GET["x"]; ?>');
    const wpRes = parseMcpOk(dispatchEnterpriseSovereignTool('sovereign_wp_certify', { dir: wpDir, workspaceRoot: ws }));
    // Phase 1: an unledgered AST hit is reported but advisory, never BLOCKED.
    assert.equal(wpRes.verdict, 'ADVISORY');

    const agentDir = path.join(ws, 'agent-ok');
    fs.mkdirSync(agentDir);
    fs.writeFileSync(path.join(agentDir, 'AGENTS.md'), '# Policy\nVerify all changes before merging.\n');
    const agentRes = parseMcpOk(dispatchEnterpriseSovereignTool('sovereign_agent_policy', { dir: agentDir, workspaceRoot: ws }));
    assert.equal(agentRes.verdict, 'PASSED');

    const ociDir = path.join(ws, 'oci-ok');
    fs.mkdirSync(ociDir);
    fs.writeFileSync(path.join(ociDir, '.dockerignore'), 'node_modules\n.git\n');
    fs.writeFileSync(path.join(ociDir, 'Dockerfile'), 'FROM node@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nUSER 1000:1000\nHEALTHCHECK CMD ["true"]\n');
    const ociRes = parseMcpOk(dispatchEnterpriseSovereignTool('sovereign_oci_attest', { dir: ociDir, workspaceRoot: ws }));
    assert.equal(ociRes.verdict, 'PASSED');

    const noticesRes = parseMcpOk(dispatchExtendedSovereignTool('sovereign_license_notices', {
      sbom: { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'gpl-lib', version: '2.0.0', licenses: [{ license: { id: 'GPL-3.0-only' } }] }] },
      failOnStrongCopyleft: true,
    }));
    assert.equal(noticesRes.verdict, 'BLOCKED');

    const trendRes = parseMcpOk(dispatchEnterpriseSovereignTool('sovereign_compliance_trend', {
      snapshots: [
        { label: 'q1', verdict: 'BLOCKED', blockingCount: 2, advisoryCount: 0, notCheckedCount: 0 },
        { label: 'q2', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 },
      ],
    }));
    assert.equal(trendRes.verdict, 'PASSED');
    assert.equal(trendRes.direction, 'IMPROVING');

    const escaped = dispatchEnterpriseSovereignTool('sovereign_oci_attest', { dir: outside, workspaceRoot: ws });
    assert.equal(escaped.isError, true);
    assert.match(escaped.content[0].text, /escapes allowed workspace root/);

    const trav = dispatchEnterpriseSovereignTool('sovereign_wp_certify', { dir: '../escape', workspaceRoot: ws });
    assert.equal(trav.isError, true);
    assert.match(trav.content[0].text, /path traversal/);
  }));
});
