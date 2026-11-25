// =============================================================================
// MEDIC BRANCH GUARD — website/app/lib/medic/propose.js
// =============================================================================
// ADR-028 Stage 1a. The medic writes only to `medic/...` branches. The token's
// scope is not the control (it is the owner's, `main` is not protected), so the
// code is. Control pair (Doctrine 3), counted in host calls: `medic/surgeon/x`
// makes them; `main`, `master`, `fix/x`, `medic/../main` and the default branch
// by its resolved name make NONE. A walk fails when any file under lib/medic or
// lib/heal other than propose.js reaches the host client's write surface.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { proposeDraftPr, checkMedicBranch } = require('../website/app/lib/medic/propose');

const ROOT = path.resolve(__dirname, '..');
const PATCH = '--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n';
const REPO = { owner: 'o', repo: 'r', slug: 'o/r' };

function recordingHost(defaultBranch = 'main') {
  const calls = [];
  const ok = (name, data) => async (...args) => { calls.push({ name, branch: args.find((a) => typeof a === 'string' && /\//.test(a) && name === 'createBranch') }); return { status: 201, data }; };
  const client = {
    createBranch: ok('createBranch'),
    fetchFileSha: async () => { calls.push({ name: 'fetchFileSha' }); return null; },
    upsertFile: ok('upsertFile'),
    openPullRequest: ok('openPullRequest', { html_url: 'https://example.test/pr/1' }),
    webBase: 'https://example.test',
  };
  return { host: { client, token: 't', baseSha: 'abc', defaultBranch }, calls };
}

const propose = (host, branch) => proposeDraftPr(host, REPO, {
  repoPath: 'f.txt', content: 'a\n', patch: PATCH, branch, title: 't', commitMessage: 'm', body: 'b',
});

describe('the medic branch guard counts host calls', () => {
  it('control: a medic/ branch makes every host write', async () => {
    const { host, calls } = recordingHost();
    const r = await propose(host, 'medic/surgeon/x');
    assert.equal(r.ok, true);
    assert.deepEqual(calls.map((c) => c.name), ['createBranch', 'fetchFileSha', 'upsertFile', 'openPullRequest']);
  });

  for (const branch of ['main', 'master', 'fix/x', 'medic/../main', 'medic/a b', 'medic/a\nb', 'medic/', 'medic', '', undefined, null, 'Medic/x',
    'medic/x.lock', 'medic/@{x}', 'medic/x~1', 'medic/a^b', 'medic/a:b', 'medic/a?', 'medic/a*', 'medic/a[b', 'medic/a\\b', 'medic//x', 'medic/x/', 'medic/x.', 'medic/.hid', 'medic/ok.lock/x']) {
    it(`refuses ${JSON.stringify(branch)} and makes no host call at all`, async () => {
      const { host, calls } = recordingHost();
      const r = await propose(host, branch);
      assert.equal(r.ok, false);
      assert.match(r.reason, /refused/);
      assert.deepEqual(calls, []);
    });
  }

  it('refuses the default branch by its resolved name, even under a medic/ name', async () => {
    const { host, calls } = recordingHost('medic/live');
    const r = await propose(host, 'medic/live');
    assert.equal(r.ok, false);
    assert.match(r.reason, /default branch/);
    assert.deepEqual(calls, []);
  });

  it('control: names git accepts, dots and digits included, are not refused by the ref rules', () => {
    for (const ok of ['medic/surgeon/12-x', 'medic/fixer/3-a.b', 'medic/a-b_c/1.2']) assert.equal(checkMedicBranch(ok, 'main').ok, true, ok);
  });

  it('the pure check agrees', () => {
    assert.equal(checkMedicBranch('medic/fixer/12-x', 'main').ok, true);
    assert.equal(checkMedicBranch('main', 'main').ok, false);
    assert.equal(checkMedicBranch('medic/ok', 'medic/ok').ok, false);
  });

  it('the guard runs again before the commit and before the PR: a host that swaps the branch is refused', async () => {
    const { host, calls } = recordingHost();
    let reads = 0;
    // A default branch that "becomes" the medic branch after the first check.
    Object.defineProperty(host, 'defaultBranch', { get: () => (reads++ < 1 ? 'main' : 'medic/late') });
    const r = await propose(host, 'medic/late');
    assert.equal(r.ok, false);
    assert.deepEqual(calls.map((c) => c.name), ['createBranch']);
  });
});

describe('the branch generators never emit a trailing dash', () => {
  const { slugFor } = require('../website/app/lib/medic/surgeon');
  it('an empty or hostile error type and file still give a non-empty slug the guard accepts', () => {
    for (const row of [{}, { errorType: '', filePath: '' }, { errorType: '!!!', filePath: '///' }, { errorType: 'é', filePath: 'a/b/' }, { errorType: 'x'.repeat(200), filePath: 'f.js' }]) {
      const slug = slugFor(row);
      assert.ok(slug.length > 0 && !slug.endsWith('-') && !slug.startsWith('-'), JSON.stringify(slug));
      assert.equal(checkMedicBranch(`medic/surgeon/12-${slug}`, 'main').ok, true);
    }
  });
});

describe('only propose.js reaches the host client write surface', () => {
  const DIRS = ['website/app/lib/medic', 'website/app/lib/heal'];
  const files = DIRS.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`));
  const code = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
  const WRITE = /\b(createBranch|upsertFile|openPullRequest)\b/;
  const CLIENT_IMPORT = /(?:require\(|from\s+)['"][^'"]*(?:gluecron-client|gluecron-bridge|github-bridge|host-bridge)/; // retired-ok: real module file names

  it('control: the walk sees propose.js, the surgeon, the fixer and the heal store', () => {
    for (const f of ['propose', 'surgeon', 'fixer', 'run']) assert.ok(files.includes(`website/app/lib/medic/${f}.js`), f);
    assert.ok(files.includes('website/app/lib/heal/store.js'));
  });

  it('control: propose.js itself does name the write calls (the pattern is live)', () => {
    assert.ok(WRITE.test(code('website/app/lib/medic/propose.js')));
  });

  for (const rel of files.filter((f) => !f.endsWith('/medic/propose.js'))) {
    it(`${rel} names no host write call and imports no host client`, () => {
      const src = code(rel);
      assert.deepEqual(src.split('\n').filter((l) => WRITE.test(l) || CLIENT_IMPORT.test(l)), []);
    });
  }

  it('positive control: the patterns catch every shape they name', () => {
    for (const s of ['await client.createBranch(a)', 'upsertFile(x)', 'openPullRequest(', "require('../gluecron-client')", "import { x } from '@/app/lib/gluecron-bridge'", "require('../../../src/core/github-bridge.js')"]) { // retired-ok: real module file names
      assert.ok(WRITE.test(s) || CLIENT_IMPORT.test(s), s);
    }
    assert.ok(!WRITE.test('const createBranchName = 1'), 'a longer identifier is not a call');
  });
});
