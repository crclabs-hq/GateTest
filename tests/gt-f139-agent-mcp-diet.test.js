'use strict';

// Control pairs & real-repo audit for [GT-F.139]: per-agent MCP/tool diet
// auditor and context-savings estimator.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseAgentDefinition, auditAgentToolDiet, estimateContextSavings, auditAgentDirectory,
} = require('../src/core/agent-mcp-diet');

describe('[GT-F.139] Agent MCP & Tool Diet Auditor (control pairs)', () => {
  it('POSITIVE CONTROL: bloated builder with playwright, chrome-devtools, mail, and merjax_merge_pr fires exact violations', () => {
    const md = '---\nname: builder\nmodel: sonnet\ntools: Read, Edit, Write, Bash, merjax_merge_pr\nmcpServers:\n  - playwright\n  - chrome-devtools\n  - mail\n---\nBloated builder.';
    const def = parseAgentDefinition(md, 'bloated-builder.md');
    assert.equal(def.parseStatus, 'ok');
    assert.deepEqual(def.mcpServers, ['playwright', 'chrome-devtools', 'mail']);

    const audit = auditAgentToolDiet(def);
    assert.equal(audit.role, 'builder');
    assert.equal(audit.status, 'blocked');
    const byRule = (id) => audit.violations.filter((v) => v.ruleId === id).map((v) => v.subject);
    assert.deepEqual(byRule('agent-diet:disallowed-mcp-server'), ['playwright', 'chrome-devtools', 'mail']);
    assert.deepEqual(byRule('agent-diet:forbidden-merge-tool'), ['merjax_merge_pr']);
  });

  it('POSITIVE CONTROL: scout carrying write tools and browser/media MCP fires exact violations', () => {
    const md = '---\nname: scout\nmodel: haiku\ntools: [Read, Grep, Write, Edit, bash-write, mcp__playwright__snapshot]\nmcpServers:\n  media:\n    command: npx\n---\nBloated scout.';
    const audit = auditAgentToolDiet(parseAgentDefinition(md, 'bloated-scout.md'));
    assert.equal(audit.role, 'scout');
    assert.equal(audit.status, 'blocked');

    const disallowed = audit.violations.filter((v) => v.ruleId === 'agent-diet:disallowed-mcp-server').map((v) => v.subject);
    assert.deepEqual(disallowed, ['media', 'mcp__playwright__snapshot']);
    const writeSubjects = audit.violations.filter((v) => v.ruleId === 'agent-diet:excessive-tool-surface').map((v) => v.subject);
    assert.ok(writeSubjects.includes('Write') && writeSubjects.includes('Edit') && writeSubjects.includes('bash-write'));
  });

  it('POSITIVE CONTROL: reviewer with write tool and github merge tool fires violations', () => {
    const md = '---\nname: reviewer\nmodel: sonnet\ntools: Read, Grep, Edit, github_merge_pull_request\n---\nOver-privileged reviewer.';
    const audit = auditAgentToolDiet(parseAgentDefinition(md, 'reviewer.md'));
    assert.equal(audit.status, 'blocked');
    assert.ok(audit.violations.some((v) => v.ruleId === 'agent-diet:excessive-tool-surface' && v.subject === 'Edit'));
    assert.ok(audit.violations.some((v) => v.ruleId === 'agent-diet:forbidden-merge-tool' && v.subject === 'github_merge_pull_request'));
  });

  it('QUIET CONTROLS: lean scout, lean builder, and lean reviewer stay completely quiet (0 violations)', () => {
    const fixtures = [
      ['scout', '---\nname: scout\nmodel: haiku\ntools: Read, Grep, Glob\n---\nRead-only scout.'],
      ['builder', '---\nname: builder\nmodel: sonnet\ntools: Read, Edit, Write, Bash\ndisallowedTools: [merjax_merge_pr, merjax_arm_auto_merge]\n---\nLean builder.'],
      ['reviewer', '---\nname: reviewer\nmodel: sonnet\ntools: Read, Grep, Glob, Bash\n---\nRead-only reviewer.'],
    ];
    for (const [label, md] of fixtures) {
      const res = auditAgentToolDiet(parseAgentDefinition(md, `${label}.md`));
      assert.equal(res.status, 'passed', `${label} quiet control must pass`);
      assert.equal(res.violations.length, 0, `${label} quiet control must have 0 violations`);
    }
  });

  it('THREE-STATE HONESTY: missing or unparseable frontmatter yields not_checked (never passed)', () => {
    const noFm = auditAgentToolDiet(parseAgentDefinition('# Plain markdown without frontmatter', 'plain.md'));
    assert.equal(noFm.status, 'not_checked');
    assert.equal(noFm.violations.length, 0);

    const brokenFm = auditAgentToolDiet(parseAgentDefinition('---\nname: scout\ntools: [Read, Grep\n---\n', 'broken.md'));
    assert.equal(brokenFm.status, 'not_checked');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f139-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'scout.md'), '---\nname: scout\ntools: Read, Grep\n---\n');
      fs.writeFileSync(path.join(tmpDir, 'corrupt.md'), '---\nname: builder\nunclosed');
      const dirRes = auditAgentDirectory(tmpDir);
      assert.equal(dirRes.status, 'not_checked');
      assert.equal(dirRes.passed, 1);
      assert.equal(dirRes.notChecked, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    assert.equal(auditAgentDirectory(path.join(os.tmpdir(), 'gt-f139-nonexistent-dir')).status, 'not_checked');
  });

  it('CONTEXT SAVINGS: computes exact before/after token delta for arrays, counts, zero, and regressions', () => {
    const bloated = estimateContextSavings({ beforeTools: 24, afterTools: 4 });
    assert.deepEqual(bloated, {
      beforeToolCount: 24,
      afterToolCount: 4,
      tokensPerTool: 180,
      beforeTokens: 4320,
      afterTokens: 720,
      savedTokens: 3600,
      reductionPct: 83.33,
    });

    const fromLists = estimateContextSavings({
      beforeTools: ['Read', 'Grep', 'Glob', 'Bash', 'playwright', 'mail', 'media', 'merjax_merge_pr', 'Edit', 'Write'],
      afterTools: ['Read', 'Edit', 'Write', 'Bash'],
      tokensPerTool: 200,
    });
    assert.equal(fromLists.beforeTokens, 2000);
    assert.equal(fromLists.afterTokens, 800);
    assert.equal(fromLists.savedTokens, 1200);
    assert.equal(fromLists.reductionPct, 60);

    assert.equal(estimateContextSavings({ beforeTools: 0, afterTools: 0 }).reductionPct, 0);
    const regression = estimateContextSavings({ beforeTools: 4, afterTools: 6, tokensPerTool: 180 });
    assert.equal(regression.savedTokens, -360);
    assert.equal(regression.reductionPct, -50);
  });

  it('REAL-REPO AUDIT: audits .claude/agents/ deterministically and prints structured results', () => {
    const agentsDir = path.join(__dirname, '..', '.claude', 'agents');
    const summary = auditAgentDirectory(agentsDir);

    assert.equal(summary.totalAgents, 4);
    assert.deepEqual(summary.agents.map((a) => a.name), ['builder', 'marketer', 'reviewer', 'scout']);

    const byName = Object.fromEntries(summary.agents.map((a) => [a.name, a]));
    assert.equal(byName.scout.status, 'passed');
    assert.equal(byName.reviewer.status, 'passed');
    assert.equal(byName.marketer.status, 'passed');
    assert.equal(byName.builder.status, 'blocked');
    assert.ok(byName.builder.violations.some((v) => v.ruleId === 'agent-diet:excessive-tool-surface'));

    const dietEstimate = estimateContextSavings({ beforeTools: 24, afterTools: byName.scout.toolCount });
    process.stdout.write(`GT-F.139 real-repo .claude/agents audit: ${JSON.stringify({
      status: summary.status,
      totalAgents: summary.totalAgents,
      passed: summary.passed,
      blocked: summary.blocked,
      notChecked: summary.notChecked,
      totalViolations: summary.totalViolations,
      agents: summary.agents.map((a) => ({ name: a.name, role: a.role, status: a.status, toolCount: a.toolCount, violations: a.violations.map((v) => v.ruleId) })),
      scoutContextSavingsVs24Tools: dietEstimate,
    })}\n`);
  });
});
