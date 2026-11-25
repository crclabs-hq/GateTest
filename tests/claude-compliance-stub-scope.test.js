'use strict';
// GT-F.263 holdout 3 (attrs, wagtail): 10 of 10 `stub` findings were the abstract-method idiom in
// repositories with no Claude conventions. The rule runs only with a CLAUDE.md or an opt-in.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ClaudeCompliance = require('../src/modules/claude-compliance');

async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cc-scope-'));
  try {
    for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
    const checks = [];
    await new ClaudeCompliance().run({ addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const stubs = (c) => c.filter((x) => !x.passed && x.name.startsWith('claude-compliance:stub:'));
// The shapes of attrs src/attr/_version_info.py:63 and wagtail BaseSequenceBlock.js:318.
const PY = 'class V:\n    def run(self, other):\n        x = other + 1\n        raise NotImplementedError\n';
const JS = 'class B {\n  getDuplicateButton() {\n    throw new Error("not implemented");\n  }\n}\nmodule.exports = B;\n';

describe('claudeCompliance stub rule applies only to repositories with Claude conventions', () => {
  it('QUIET and said so: no CLAUDE.md, no opt-in', async () => {
    const c = await scan({ 'v.py': PY, 'b.js': JS });
    assert.equal(stubs(c).length, 0);
    const na = c.find((x) => x.name === 'claude-compliance:stub:not-applicable');
    assert.ok(na && na.notApplicable === true && na.passed === true, 'reports not applicable, not silence');
  });
  it('FIRES: the same files with a CLAUDE.md', async () => {
    const c = await scan({ 'v.py': PY, 'b.js': JS, 'CLAUDE.md': '# rules\n' });
    assert.equal(stubs(c).length, 2);
    assert.ok(!c.some((x) => x.name === 'claude-compliance:stub:not-applicable'));
  });
  it('FIRES: opted in by .gatetest.json without a CLAUDE.md', async () => {
    const c = await scan({ 'b.js': JS, '.gatetest.json': '{"modules":{"claudeCompliance":{"stub":true}}}' });
    assert.equal(stubs(c).length, 1);
  });
  it('QUIET: an explicit opt-out wins over a CLAUDE.md', async () => {
    const c = await scan({ 'b.js': JS, 'CLAUDE.md': '#\n', '.gatetest.json': '{"modules":{"claudeCompliance":{"stub":false}}}' });
    assert.equal(stubs(c).length, 0);
  });
  it('FIRES: .claude/CLAUDE.md and a .claude/ directory are Claude conventions too', async () => {
    assert.equal(stubs(await scan({ 'b.js': JS, '.claude/CLAUDE.md': '# rules\n' })).length, 1);
    assert.equal(stubs(await scan({ 'b.js': JS, '.claude/settings.json': '{}\n' })).length, 1);
  });
  it('QUIET: AGENTS.md alone is not a Claude convention', async () => {
    assert.equal(stubs(await scan({ 'b.js': JS, 'AGENTS.md': '# agents\n' })).length, 0);
  });
  it('the other rules still run without a CLAUDE.md', async () => {
    const c = await scan({ 'a.js': 'const user = { name: "John Doe" };\nmodule.exports = user;\n' });
    assert.ok(c.some((x) => !x.passed && x.name.startsWith('claude-compliance:mock-data:')));
  });
});
