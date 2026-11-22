'use strict';
// A fetched 3 MB changed markdown file must be CHECKED by the hosted engine (its own 1 MiB ceiling used to
// refuse it: "not checked: over the size limit"), and the line-based quick modules must stay linear on it.
// Real engine, real workspace; the planted token sits at line 20000 of the file.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner');

const TOKEN = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;
function markdown(lineCount, withToken) {
  const lines = [];
  for (let i = 0; i < lineCount; i++) lines.push(`- [x] 2026-11-${(i % 28) + 1} item ${i}: shipped https://example.com/x/${i} - see \`code ${i}\`, TODO later`);
  if (withToken) lines.splice(Math.floor(lineCount * 0.7), 0, `token ${TOKEN}`);
  return `# Status\n\n${lines.join('\n')}\n`;
}
const run = (md) => {
  const t = Date.now();
  return runFullEngine({
    suite: 'quick',
    fileContents: [{ path: 'package.json', content: '{"name":"s","version":"1.0.0"}\n' }, { path: 'docs/STATUS.md', content: md }],
    deadlineMs: Date.now() + 120_000,
  }).then((out) => ({ out, ms: Date.now() - t }));
};
const hitsStatus = (out) => (out.findings || []).some((f) => f.file === 'docs/STATUS.md' && /secret|token/i.test(`${f.module} ${f.rule}`));

describe('a 3 MB changed markdown file through the hosted quick suite', () => {
  it('is checked (the planted token is found in it) and the quick suite stays under 5 s', async () => {
    const md = markdown(28000, true);
    assert.ok(md.length > 2.5 * 1024 * 1024, `fixture is ${md.length} bytes`);
    const { out, ms } = await run(md);
    assert.equal(hitsStatus(out), true, 'the engine read the 3 MB file: the token at line ~20000 is a finding');
    assert.ok(ms < 5000, `quick suite on a 3 MB markdown file took ${ms} ms`);
  });
  it('control: the same shape under 1 MiB is checked the same way (the detector works on this file)', async () => {
    const { out } = await run(markdown(9000, true));
    assert.equal(hitsStatus(out), true);
  });
  it('control: no token, no finding in that file (silence is not the detector firing on everything)', async () => {
    const { out } = await run(markdown(28000, false));
    assert.equal(hitsStatus(out), false);
  });
});
