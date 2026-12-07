'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { VERDICTS, pick } = require('../scripts/generate-pack-specimens');

const ROOT = path.join(__dirname, '..');
const GEN = path.join(ROOT, 'scripts', 'generate-pack-specimens.js');
const FILE = path.join(ROOT, 'website', 'app', 'data', 'pack-specimens.json');
const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const check = (file) => spawnSync(process.execPath, [GEN, '--check', '--file', file], { encoding: 'utf8' });

describe('pack specimens', () => {
  it('committed file passes --check', () => {
    assert.strictEqual(check(FILE).status, 0, check(FILE).stderr);
  });

  it('every row names repo, upstream, sha, verdict in the four-state set, and the file is dated', () => {
    assert.ok(Number.isFinite(Date.parse(data.measuredAt)));
    assert.match(data.gatetestCommit, /^[0-9a-f]{7,40}$/);
    let rows = 0;
    for (const list of Object.values(data.specimens)) {
      assert.ok(list.length <= 3);
      for (const r of list) {
        rows += 1;
        assert.ok(r.repo && /^https:\/\//.test(r.url) && /^[0-9a-f]{7,40}$/.test(r.sha));
        assert.ok(VERDICTS.includes(r.verdict));
        if (r.verdict === 'NOT CHECKED') assert.ok(r.reason, `${r.repo} NOT CHECKED has no reason`);
      }
    }
    assert.ok(rows > 0);
  });

  it('keeps NOT CHECKED rows in view (control: pick never drops the only gap)', () => {
    const row = (repo, verdict, n) => ({ repo, verdict, blocking: n, advisory: 0, filesRead: n });
    const out = pick([row('a', 'BLOCKED', 5), row('b', 'PASSED', 0), row('c', 'BLOCKED', 3), row('d', 'BLOCKED', 2), row('e', 'NOT CHECKED', 0)]);
    assert.strictEqual(out.length, 3);
    assert.ok(out.some((r) => r.verdict === 'NOT CHECKED'));
  });

  it('control: a verdict outside the four-state set, or a gap without a reason, fails --check', () => {
    const tmp = makeTempDir('gt-specimens-');
    const bad = JSON.parse(JSON.stringify(data));
    const id = Object.keys(bad.specimens).find((k) => bad.specimens[k].length);
    bad.specimens[id][0].verdict = 'PROVEN';
    const f1 = path.join(tmp, 'a.json');
    fs.writeFileSync(f1, JSON.stringify(bad));
    assert.strictEqual(check(f1).status, 1);
    const bad2 = JSON.parse(JSON.stringify(data));
    bad2.specimens[id][0].verdict = 'NOT CHECKED';
    delete bad2.specimens[id][0].reason;
    const f2 = path.join(tmp, 'b.json');
    fs.writeFileSync(f2, JSON.stringify(bad2));
    assert.match(check(f2).stderr, /without a reason/);
    const bad3 = JSON.parse(JSON.stringify(data));
    bad3.specimens[id][0].url = 'https://github.com/vercel/next-learn';
    const f3 = path.join(tmp, 'c.json');
    fs.writeFileSync(f3, JSON.stringify(bad3));
    assert.strictEqual(check(f3).status, 1);
    assert.match(check(f3).stderr, /must not name Vercel/);
  });

  it('the page imports the JSON and types no measured figures', () => {
    const page = fs.readFileSync(path.join(ROOT, 'website', 'app', 'packs', 'page.tsx'), 'utf8');
    assert.match(page, /@\/app\/data\/pack-specimens\.json/);
    assert.ok(!/\b(PASSED|BLOCKED|filesRead|seconds)\s*:\s*\d/.test(page));
  });
});
