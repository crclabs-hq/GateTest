'use strict';

// GT-F.2: the sandbox runs the SAME suite the checkout does.
// Nightly run #6 (2026-10-31) skipped with "the suite does not pass in the
// sandbox copy": the copy left out `.claude/` and the version-control index,
// which this repo's own tests read (build-plan, docs-audit, retired-names,
// thin-action-sync, line-endings). The fixture suite below needs both, so it
// is green in the checkout and was red in the copy before the fix.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MutationModule = require('../src/modules/mutation');
const { classifyScore } = require('../src/core/mutation-engine');

function fixture({ withAgents }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-needs-'));
  const write = (rel, content) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); };
  write('package.json', JSON.stringify({ name: 'needs', version: '1.0.0', scripts: { test: 'node test.js' } }));
  fs.mkdirSync(path.join(root, 'node_modules'));
  write('src/math.js', 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n');
  if (withAgents) write('.claude/agents/builder.md', 'agent\n');
  write('.claude/worktrees/agent-x/big.js', 'scratch\n');
  write('vendor/thin/SOURCE.json', '{}');
  write('test.js', [
    "const fs = require('fs'); const cp = require('child_process');",
    "if (!fs.existsSync('.claude/agents/builder.md')) { console.error('not ok: .claude/agents missing'); process.exit(1); }",
    "if (!fs.existsSync('vendor/thin/SOURCE.json')) { console.error('not ok: tracked vendor file missing'); process.exit(1); }",
    "if (process.env.GATETEST_REPORT_DIR) { console.error('not ok: the scanner env leaked into the suite'); process.exit(1); }",
    "if (fs.existsSync('.claude/worktrees')) { console.error('not ok: scratch was copied'); process.exit(1); }",
    "const files = cp.execFileSync('git', ['ls-files'], { encoding: 'utf8' });",
    "if (!files.includes('src/math.js')) { console.error('not ok: index missing src/math.js'); process.exit(1); }",
    "if (require('./src/math').add(1, 2) !== 3) { console.error('not ok: add'); process.exit(1); }",
  ].join('\n'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  return root;
}

async function run(root) {
  const checks = [];
  const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
  await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 2, timeBudgetMs: 60000 }; } });
  return checks;
}

describe('mutation sandbox carries what the suite reads', () => {
  it('a suite that reads .claude/ and the index is measured: mutation:score, not "Skipped"', async () => {
    const root = fixture({ withAgents: true });
    const saved = process.env.GATETEST_REPORT_DIR;
    const reports = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-rep-'));
    process.env.GATETEST_REPORT_DIR = reports; // what `--report-dir` sets for the scan
    try {
      const checks = await run(root);
      const skipped = checks.find((c) => c.name === 'mutation:not-checked' && /Skipped/.test(c.message));
      assert.ok(!skipped, skipped && skipped.message);
      assert.ok(checks.some((c) => c.name === 'mutation:score' && /Mutation score: \d+%/.test(c.message)), 'no measured score');
    } finally {
      if (saved === undefined) delete process.env.GATETEST_REPORT_DIR; else process.env.GATETEST_REPORT_DIR = saved;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(reports, { recursive: true, force: true });
    }
  });

  it('control: a suite that is genuinely red in the checkout is still Skipped, and says why', async () => {
    const root = fixture({ withAgents: false });
    try {
      const b = (await run(root)).find((c) => c.name === 'mutation:not-checked');
      assert.ok(b && b.notChecked && /Skipped/.test(b.message), 'a red suite must not be measured');
      assert.match(b.message, /exited 1/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('one definition of a sample: below threshold and truncated is sample-below, never fail', () => {
    assert.equal(classifyScore({ score: 50, threshold: 80, truncated: true }), 'sample-below');
    assert.equal(classifyScore({ score: 50, threshold: 80, truncated: false }), 'fail');
    assert.equal(classifyScore({ score: 80, threshold: 80, truncated: true }), 'pass');
  });
});
