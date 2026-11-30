'use strict';
// The nightly's evidence must fit the upload: run 39's 332 MB was refused
// (HTTP 413) while the step read "success", so nothing was kept.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { bound, main } = require('../scripts/ops/e2e-artifact-bound');

const KB = 1024;
function artifact(t) {
  const root = makeTempDir('e2e-bound-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, kb) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.alloc(kb * KB)); };
  put('results.json', 300); put('summary.txt', 1);
  put('test-results/a/error-context.md', 200);
  put('test-results/a/big.png', 900); put('test-results/a/small.png', 100); put('test-results/b/mid.png', 400);
  return root;
}
const has = (root, rel) => fs.existsSync(path.join(root, rel));
const quiet = () => { const out = []; return { out, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => out.push(s) } }; };

describe('scripts/ops/e2e-artifact-bound.js', () => {
  it('leaves the largest test-results files out first and says how many; the results and error contexts stay', (t) => {
    const root = artifact(t);
    const io = quiet();
    assert.equal(main([root, '1'], io), 0);
    assert.ok(!has(root, 'test-results/a/big.png'));
    for (const f of ['results.json', 'summary.txt', 'test-results/a/error-context.md', 'test-results/a/small.png']) assert.ok(has(root, f), f);
    assert.match(io.out.join(''), /artifact bound: 1\.0 MB kept, 1 test-results file\(s\) \(0\.9 MB\) left out to stay under 1 MB/);
  });
  it('control: an artifact under the limit is untouched', (t) => {
    const root = artifact(t);
    assert.deepEqual(bound(root, 10 * KB * KB), { total: 1901 * KB, removed: 0, removedBytes: 0 });
    assert.ok(has(root, 'test-results/a/big.png'));
  });
  it('says so (exit 1) when what must go up is itself over; exit 2 on a missing directory', (t) => {
    const root = artifact(t);
    const io = quiet();
    assert.equal(main([root, '0.1'], io), 1);
    assert.ok(has(root, 'results.json') && has(root, 'test-results/a/error-context.md'));
    assert.match(io.out.join(''), /still over 0\.1 MB/);
    assert.equal(main([path.join(root, 'nope'), '1'], quiet()), 2);
    assert.equal(main([], quiet()), 2);
  });
  it('the workflow bounds the artifact in Summarise, after test-results is copied and before the upload', () => {
    const wf = fs.readFileSync(path.join(__dirname, '..', '.gluecron/workflows/e2e.yml'), 'utf8'); // retired-ok: the workflow directory keeps its name
    const order = (text) => {
      const at = ['cp -R website/test-results "$D/artifact/test-results"', 'node scripts/ops/e2e-artifact-bound.js "$D/artifact" 80', 'uses: actions/upload-artifact@'].map((s) => text.indexOf(s));
      return at[0] > 0 && at[0] < at[1] && at[1] < at[2];
    };
    assert.equal(order(wf), true);
    assert.equal(order(wf.replace('node scripts/ops/e2e-artifact-bound.js', 'true #')), false, 'break');
    assert.doesNotMatch(wf, /evidence in the website-e2e artifact\)/, 'the verdict never claims an upload it cannot see');
  });
});
