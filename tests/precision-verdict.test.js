'use strict';

// =============================================================================
// scripts/ops/precision-verdict.js — the shards joined, MEASURED told from
// NOT CHECKED
// =============================================================================
// .gluecron/workflows/precision.yml runs the real-world corpus as N shard
// steps (scripts/real-world-precision.js --shard i/N --write-json). A shard
// that timed out, a clone that failed, a JSON that was never written: each
// leaves repos nobody measured, and a verdict that only counted the FAILs it
// saw would read those as fine (docs/DOCTRINE.md #1). So the verdict starts
// from the MANIFEST and asks, for every repo, which shard measured it. Each
// rule below is run on a clean set and on a deliberately broken one.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { verdict, render, main, readShard } = require('../scripts/ops/precision-verdict');

const manifest = () => ({ repos: [
  { name: 'express', sha: 'aaaa1111', maxBlocking: 0 },
  { name: 'gin', sha: 'bbbb2222', maxBlocking: 0 },
  { name: 'hono', sha: 'cccc3333', maxBlocking: 14 },
  { name: 'nest', sha: 'dddd4444', maxBlocking: 7 },
  { name: 'NodeGoat', sha: 'eeee5555', minBlocking: 40 },
] });

const row = (name, sha, blocking, bound, extra = {}) => ({
  name, sha, blocking, ok: true, liveAdvisories: 0, environmentFindings: 0, ...bound, ...extra,
});

/** Two shard JSONs in the shape real-world-precision.js writes: 1/2 = positions 1,3,5; 2/2 = 2,4. */
function shards({ gin = row('gin', 'bbbb2222', 0, { ceiling: 0 }, { environmentFindings: 1 }), nest = row('nest', 'dddd4444', 0, { ceiling: 7 }, { liveAdvisories: 2 }) } = {}) {
  return [
    { file: 'shard-1.json', json: { shard: { index: 1, of: 2 }, expected: ['express', 'hono', 'NodeGoat'], repos: [row('express', 'aaaa1111', 0, { ceiling: 0 }), row('hono', 'cccc3333', 8, { ceiling: 14 }), row('NodeGoat', 'eeee5555', 41, { floor: 40 }, { liveAdvisories: 12 })], failures: [], complete: true } },
    { file: 'shard-2.json', json: { shard: { index: 2, of: 2 }, expected: ['gin', 'nest'], repos: [gin, nest].filter(Boolean), failures: [], complete: true } },
  ];
}

describe('precision-verdict: control — every repo measured and within bounds is GREEN', () => {
  it('one row per manifest repo, in manifest order, with the environment and live counts', () => {
    const v = verdict({ manifest: manifest(), shards: shards() });
    assert.equal(v.ok, true);
    assert.deepEqual(v.rows.map((r) => `${r.name}:${r.state}:${r.blocking}:${r.bound}:${r.environment}:${r.live}`), [
      'express:ok:0:ceiling 0:0:0',
      'gin:ok:0:ceiling 0:1:0',
      'hono:ok:8:ceiling 14:0:0',
      'nest:ok:0:ceiling 7:0:2',
      'NodeGoat:ok:41:floor 40:0:12',
    ]);
    assert.deepEqual(v.notChecked, []);
    assert.deepEqual(v.failures, []);
    assert.deepEqual(v.problems, []);
    const text = render(v);
    assert.match(text, /^repo\s+blocking\s+bound\s+verdict\s+environment\s+live$/m);
    assert.match(text, /^gin\s+0\s+ceiling 0\s+ok\s+1\s+0$/m);
    assert.match(text, /^NodeGoat\s+41\s+floor 40\s+ok\s+0\s+12$/m);
    assert.match(text, /PRECISION VERDICT: GREEN — 5 of 5 repos measured, every one within its bound; 1 environment and 14 live findings printed, not judged/);
  });
});

describe('precision-verdict: red on a FAIL', () => {
  it('a ceiling breach is judged from the MANIFEST bound, named, and red', () => {
    const v = verdict({ manifest: manifest(), shards: shards({ gin: row('gin', 'bbbb2222', 1, { ceiling: 0 }, { ok: false }) }) });
    assert.equal(v.ok, false);
    assert.equal(v.rows[1].state, 'FAIL');
    assert.deepEqual(v.failures, ['gin: 1 blocking, ceiling 0 (shard-2.json)']);
    assert.match(render(v), /PRECISION VERDICT: RED — 1 FAIL, 0 NOT CHECKED/);
  });
  it('a floor undercut is a FAIL too (recall is judged, not only precision)', () => {
    const s = shards();
    s[0].json.repos[2].blocking = 39;
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.rows[4].state, 'FAIL');
    assert.deepEqual(v.failures, ['NodeGoat: 39 blocking, floor 40 (shard-1.json)']);
  });
  it('the shard\'s own `ok` is reported when it disagrees with the manifest bound (a stale manifest in the shard)', () => {
    const v = verdict({ manifest: manifest(), shards: shards({ gin: row('gin', 'bbbb2222', 1, { ceiling: 1 }, { ok: true }) }) });
    assert.equal(v.rows[1].state, 'FAIL', 'the manifest says 0');
    assert.ok(v.problems.some((p) => /gin: shard-2\.json judged it ok against ceiling 1, the manifest says ceiling 0/.test(p)), v.problems.join('\n'));
  });
});

describe('precision-verdict: red on NOT CHECKED', () => {
  it('a repo in no shard is NOT CHECKED with the shard\'s own reason when it recorded one', () => {
    const s = shards({ gin: null });
    s[1].json.failures = ['gin: could not be measured — git fetch of dcaa4296 failed: timeout'];
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.ok, false);
    assert.equal(v.rows[1].state, 'NOT CHECKED');
    assert.deepEqual(v.notChecked, ['repo: gin was not measured by any shard — shard-2.json: could not be measured — git fetch of dcaa4296 failed: timeout']);
    assert.match(render(v), /^gin\s+-\s+ceiling 0\s+NOT CHECKED\s+-\s+-$/m);
    assert.match(render(v), /NOT CHECKED \(1\): repos no shard measured — not a pass\n  - repo: gin was not measured/);
    assert.match(render(v), /PRECISION VERDICT: RED — 0 FAIL, 1 NOT CHECKED/);
    assert.deepEqual(v.problems, [], 'a recorded clone failure is accounted for: complete: true is consistent');
  });
  it('a repo in no shard and in no shard\'s expected list says so (the shard wiring, not a clone)', () => {
    const s = shards({ gin: null });
    s[1].json.expected = ['nest'];
    const v = verdict({ manifest: manifest(), shards: s });
    assert.deepEqual(v.notChecked, ['repo: gin was not measured by any shard — no shard expected it (the shard count or the manifest changed between the shards and this verdict)']);
  });
  it('a missing shard file makes every repo it would have held NOT CHECKED', () => {
    const s = shards();
    s[1] = { file: 'shard-2.json', json: null, error: 'ENOENT: no such file or directory' };
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.ok, false);
    assert.deepEqual(v.rows.filter((r) => r.state === 'NOT CHECKED').map((r) => r.name), ['gin', 'nest']);
    assert.ok(v.notChecked.includes('shard: shard-2.json could not be read (ENOENT: no such file or directory), so nothing it would have measured is known'), v.notChecked.join('\n'));
    assert.match(render(v), /PRECISION VERDICT: RED — 0 FAIL, 2 NOT CHECKED/);
  });
  it('a file that is not a shard JSON is NOT CHECKED, never counted as zero', () => {
    const s = shards();
    s[0] = { file: 'shard-1.json', json: { stats: {} } };
    const v = verdict({ manifest: manifest(), shards: s });
    assert.ok(v.notChecked.some((l) => /^shard: shard-1\.json is not a shard JSON \(no shard\/expected\/repos\/complete\)/.test(l)), v.notChecked.join('\n'));
    assert.equal(v.rows[0].state, 'NOT CHECKED');
  });
  it('a repo measured at a different commit than the manifest pins is NOT CHECKED (stale shard)', () => {
    const v = verdict({ manifest: manifest(), shards: shards({ gin: row('gin', 'bbbb2222-old', 0, { ceiling: 0 }) }) });
    assert.equal(v.rows[1].state, 'NOT CHECKED');
    assert.deepEqual(v.notChecked, ['repo: gin was measured at bbbb2222-old by shard-2.json, the manifest pins bbbb2222 — a different commit is not this one']);
  });
  it('a repo whose blocking count is not a number is NOT CHECKED', () => {
    const v = verdict({ manifest: manifest(), shards: shards({ gin: row('gin', 'bbbb2222', null, { ceiling: 0 }) }) });
    assert.equal(v.rows[1].state, 'NOT CHECKED');
    assert.match(v.notChecked[0], /gin: shard-2\.json carries no blocking count/);
  });
});

// PR 6974 review b51e6448, notes 1-2: `complete` is read, and a shard index
// outside 1..given is flagged, not only a repeated one.
describe('precision-verdict: the shard\'s own `complete` flag', () => {
  it('complete:false names the shard as stopped mid-corpus in each unmeasured repo\'s NOT CHECKED line', () => {
    const s = shards({ nest: null });
    s[1].json.complete = false;
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.ok, false);
    assert.deepEqual(v.notChecked, ['repo: nest was not measured by any shard — shard-2.json stopped before it (complete: false — the step timed out or crashed mid-corpus)']);
    assert.deepEqual(v.problems, []);
  });
  it('complete:true with an expected repo neither measured nor failed is a problem (the shard contradicts itself)', () => {
    const s = shards({ nest: null });
    s[1].json.complete = true;
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.rows[3].state, 'NOT CHECKED');
    assert.ok(v.problems.some((p) => /shard-2\.json says complete: true but nest, which it expected, is neither measured nor in its failures/.test(p)), v.problems.join('\n'));
  });
  it('complete:false while every expected repo is measured or failed is a problem', () => {
    const s = shards();
    s[0].json.complete = false;
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.ok, false);
    assert.ok(v.problems.some((p) => /shard-1\.json says complete: false but every repo it expected was measured or failed/.test(p)), v.problems.join('\n'));
  });
  it('a shard JSON without a boolean `complete` is not a shard JSON (NOT CHECKED)', () => {
    const s = shards();
    delete s[0].json.complete;
    const v = verdict({ manifest: manifest(), shards: s });
    assert.ok(v.notChecked.some((l) => /^shard: shard-1\.json is not a shard JSON/.test(l)), v.notChecked.join('\n'));
  });
});

describe('precision-verdict: a floor the shard could not judge', () => {
  it('NodeGoat recorded as "could not be measured — recall floor cannot be judged" is NOT CHECKED with that reason, red', () => {
    const s = shards();
    s[0].json.repos = s[0].json.repos.filter((r) => r.name !== 'NodeGoat');
    s[0].json.failures = ['NodeGoat: could not be measured — recall floor cannot be judged: the JSON report could not be read, so its live and environment findings cannot be separated'];
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.ok, false);
    assert.equal(v.rows[4].state, 'NOT CHECKED');
    assert.deepEqual(v.notChecked, ['repo: NodeGoat was not measured by any shard — shard-1.json: could not be measured — recall floor cannot be judged: the JSON report could not be read, so its live and environment findings cannot be separated']);
    assert.deepEqual(v.problems, [], 'complete: true stays consistent — the repo is accounted for in failures');
  });
});

describe('precision-verdict: shard indices', () => {
  it('an index outside 1..given is a problem even when no index repeats', () => {
    const s = shards();
    s[1].json.shard = { index: 7, of: 2 };
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.ok, false);
    assert.ok(v.problems.some((p) => /shard-2\.json says shard 7\/2 — index 7 is outside 1\.\.2/.test(p)), v.problems.join('\n'));
    const z = shards();
    z[0].json.shard = { index: 0, of: 2 };
    assert.ok(verdict({ manifest: manifest(), shards: z }).problems.some((p) => /index 0 is outside 1\.\.2/.test(p)));
  });
});

describe('precision-verdict: red on a broken shard set (problems)', () => {
  it('a repo measured by two shards is a problem (the split is wrong), even when both agree', () => {
    const s = shards();
    s[1].json.repos.push(row('express', 'aaaa1111', 0, { ceiling: 0 }));
    const v = verdict({ manifest: manifest(), shards: s });
    assert.equal(v.ok, false);
    assert.ok(v.problems.some((p) => /express was measured by 2 shards \(shard-1\.json, shard-2\.json\)/.test(p)), v.problems.join('\n'));
    assert.match(render(v), /problems \(1\): the shard set is not one measurement of the manifest/);
  });
  it('a shard that says i/of not matching the files given is a problem', () => {
    const s = shards();
    s[1].json.shard = { index: 2, of: 3 };
    const v = verdict({ manifest: manifest(), shards: s });
    assert.ok(v.problems.some((p) => /shard-2\.json says shard 2\/3 but 2 shard files were given/.test(p)), v.problems.join('\n'));
    const t = shards();
    t[1].json.shard = { index: 1, of: 2 };
    const w = verdict({ manifest: manifest(), shards: t });
    assert.ok(w.problems.some((p) => /shard 1\/2 appears twice \(shard-1\.json, shard-2\.json\) and shard 2\/2 never/.test(p)), w.problems.join('\n'));
  });
  it('a repo in a shard but not in the manifest is a problem (stale shard against a newer manifest)', () => {
    const s = shards();
    s[0].json.repos.push(row('koa', 'ffff6666', 0, { ceiling: 0 }));
    const v = verdict({ manifest: manifest(), shards: s });
    assert.ok(v.problems.some((p) => /koa is in shard-1\.json but not in the manifest/.test(p)), v.problems.join('\n'));
  });
  it('an empty manifest or no shard files is a problem, never a green over nothing', () => {
    assert.ok(verdict({ manifest: { repos: [] }, shards: shards() }).problems.some((p) => /manifest has no repos/.test(p)));
    const v = verdict({ manifest: manifest(), shards: [] });
    assert.equal(v.ok, false);
    assert.ok(v.problems.some((p) => /no shard file was given/.test(p)));
    assert.equal(v.rows.filter((r) => r.state === 'NOT CHECKED').length, 5);
  });
});

describe('precision-verdict: the CLI', () => {
  const io = () => { const out = []; const err = []; return { out, err, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } }; };
  const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'precision-verdict-'));

  it('readShard: a missing or non-JSON file comes back with json null and the error, a real one parsed', () => {
    const dir = tmpdir();
    const missing = readShard(path.join(dir, 'nope.json'));
    assert.equal(missing.json, null);
    assert.match(missing.error, /ENOENT/);
    fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
    const bad = readShard(path.join(dir, 'bad.json'));
    assert.equal(bad.json, null);
    assert.match(bad.error, /JSON/);
    fs.writeFileSync(path.join(dir, 'ok.json'), '{"shard":{"index":1,"of":1}}');
    assert.deepEqual(readShard(path.join(dir, 'ok.json')).json, { shard: { index: 1, of: 1 } });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('exit 0 and the table on a green set; exit 1 on a red one; exit 2 for usage or an unreadable manifest', () => {
    const dir = tmpdir();
    const m = path.join(dir, 'real-world.json');
    fs.writeFileSync(m, JSON.stringify(manifest()));
    const files = shards().map((s) => { const f = path.join(dir, s.file); fs.writeFileSync(f, JSON.stringify(s.json)); return f; });
    let c = io();
    assert.equal(main(['--manifest', m, ...files], c.io), 0, c.err.join('\n'));
    assert.match(c.out.join('\n'), /PRECISION VERDICT: GREEN/);
    // red: shard 2 removed
    fs.rmSync(files[1]);
    c = io();
    assert.equal(main(['--manifest', m, ...files], c.io), 1);
    assert.match(c.out.join('\n'), /NOT CHECKED \(3\)[\s\S]*shard-2\.json could not be read[\s\S]*gin was not measured by any shard — no readable shard expected it \(shard-2\.json could not be read\)[\s\S]*PRECISION VERDICT: RED — 0 FAIL, 2 NOT CHECKED \(3 of 5 repos measured\)/);
    // usage
    c = io();
    assert.equal(main(['--manifest', m], c.io), 2);
    assert.match(c.err.join('\n'), /usage/);
    c = io();
    assert.equal(main(['--manifest'], c.io), 2);
    c = io();
    assert.equal(main(['--manifest', path.join(dir, 'missing.json'), files[0]], c.io), 2);
    assert.match(c.err.join('\n'), /cannot read manifest/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('--not-checked-file appends one `<area>: <sentence>` line per NOT CHECKED (the e2e nightly\'s file shape), nothing on a green set', () => {
    const dir = tmpdir();
    const m = path.join(dir, 'real-world.json');
    fs.writeFileSync(m, JSON.stringify(manifest()));
    const files = shards().map((s) => { const f = path.join(dir, s.file); fs.writeFileSync(f, JSON.stringify(s.json)); return f; });
    const nc = path.join(dir, 'not-checked.txt');
    fs.writeFileSync(nc, 'install: earlier line\n');
    let c = io();
    assert.equal(main(['--manifest', m, '--not-checked-file', nc, ...files], c.io), 0);
    assert.equal(fs.readFileSync(nc, 'utf8'), 'install: earlier line\n', 'a green set appends nothing');
    // a FAIL is not a NOT CHECKED: nothing appended, exit 1
    const red = shards({ gin: row('gin', 'bbbb2222', 1, { ceiling: 0 }, { ok: false }) });
    fs.writeFileSync(files[1], JSON.stringify(red[1].json));
    c = io();
    assert.equal(main(['--manifest', m, '--not-checked-file', nc, ...files], c.io), 1);
    assert.equal(fs.readFileSync(nc, 'utf8'), 'install: earlier line\n', 'a FAIL appends nothing');
    // a missing shard: its lines are appended after the earlier one
    fs.rmSync(files[1]);
    c = io();
    assert.equal(main(['--not-checked-file', nc, '--manifest', m, ...files], c.io), 1, 'the options may come in any order');
    const lines = fs.readFileSync(nc, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines[0], 'install: earlier line');
    assert.match(lines[1], /^shard: shard-2\.json could not be read/);
    assert.match(lines[2], /^repo: gin was not measured by any shard/);
    assert.match(lines[3], /^repo: nest was not measured by any shard/);
    assert.equal(lines.length, 4);
    c = io();
    assert.equal(main(['--manifest', m, files[0], '--not-checked-file'], c.io), 2);
    assert.match(c.err.join('\n'), /usage/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the default manifest is the repo\'s reliability-corpus/real-world.json (one definition: MANIFEST from real-world-precision.js)', () => {
    const { MANIFEST } = require('../scripts/real-world-precision');
    const { DEFAULT_MANIFEST } = require('../scripts/ops/precision-verdict');
    assert.equal(DEFAULT_MANIFEST, MANIFEST);
  });
});
