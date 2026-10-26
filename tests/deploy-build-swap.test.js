'use strict';

// The deploy builds into website/.next-staging and swaps it in, instead of
// building into the .next the running server serves from. Building in place
// answered HTTP 500 for every /_next/static chunk for the length of the build,
// on every deploy (2026-10-04 live crawl; reproduced locally: 58 of 60
// seconds). These tests run the script's own swap block, with the build
// replaced by a stub, and pin the pieces that keep the tree clean.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts/deploy/deploy-on-box.sh'), 'utf8');

// The commit the checkout is at when the block runs (deploy-on-box.sh's $AFTER).
const AFTER = 'c'.repeat(40);

// From the staging clean-up to the final rename, with the website install,
// prebuild and build (three steps since 2026-10-25) replaced by one stub.
// `step` is the script's marker function; here it only has to exist.
function swapBlock(buildStub) {
  const start = SCRIPT.indexOf('rm -rf website/.next/dev website/.next/types website/.next-staging');
  const end = SCRIPT.indexOf('mv website/.next-staging website/.next', start);
  assert.ok(start !== -1 && end !== -1, 'swap block present in deploy-on-box.sh');
  const block = SCRIPT.slice(start, end + 'mv website/.next-staging website/.next'.length);
  const build = /\(cd website && npm install[^\n]*\)\n[\s\S]*?npm run build --ignore-scripts\)/;
  assert.match(block, build, 'install, prebuild and build lines present');
  // BUILD_NODE / BUILD_NPM: what the toolchain step measured before the build.
  return `step() { :; }\nAFTER=${AFTER}\nBUILD_NODE=v22.22.2\nBUILD_NPM=10.9.7\n${block.replace(build, buildStub)}`;
}

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function run(setup, buildStub) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-swap-'));
  dirs.push(dir);
  {
    fs.mkdirSync(path.join(dir, 'website', 'app', 'data'), { recursive: true });
    // What the build's prebuild stamps — the checkout's commit, as on the box.
    fs.writeFileSync(path.join(dir, 'website/app/data/build-info.json'), JSON.stringify({ commit: AFTER }));
    setup(dir);
    let status = 0;
    try {
      execFileSync('bash', ['-c', `set -euo pipefail\n${swapBlock(buildStub)}`], { cwd: dir, stdio: 'pipe' });
    } catch (e) { status = e.status; }
    const ls = (p) => (fs.existsSync(path.join(dir, p)) ? fs.readdirSync(path.join(dir, p)).sort() : null);
    return { status, dir, ls, read: (p) => fs.readFileSync(path.join(dir, p), 'utf8') };
  }
}

const NEW_BUILD = '(mkdir -p website/.next-staging/static/chunks && echo new > website/.next-staging/BUILD_ID && echo n > website/.next-staging/static/chunks/new-111.js)';

describe('deploy: build into staging, then swap', () => {
  it('the new build becomes .next, the old one .next-prev, and old chunks stay servable', () => {
    const r = run((dir) => {
      fs.mkdirSync(path.join(dir, 'website/.next/static/chunks'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'website/.next/BUILD_ID'), 'old');
      fs.writeFileSync(path.join(dir, 'website/.next/static/chunks/old-000.js'), 'o');
    }, NEW_BUILD);
    assert.equal(r.status, 0);
    assert.equal(r.read('website/.next/BUILD_ID').trim(), 'new');
    assert.equal(r.read('website/.next-prev/BUILD_ID').trim(), 'old');
    assert.deepEqual(r.ls('website/.next/static/chunks'), ['new-111.js', 'old-000.js']);
    assert.equal(r.ls('website/.next-staging'), null);
  });

  // 2026-10-25: the marker that says which commit the build ON DISK is from.
  // The checkout cannot say it — the sync phase moves the checkout before the
  // build runs — so the build carries it, and it moves with the build.
  it('a successful build is marked with the commit it was built from, and the marker moves with the swap', () => {
    const r = run((dir) => {
      fs.mkdirSync(path.join(dir, 'website/.next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'website/.next/BUILD_ID'), 'old');
      fs.writeFileSync(path.join(dir, 'website/.next/GATETEST_BUILT_COMMIT'), `${'4'.repeat(40)}\n`);
    }, NEW_BUILD);
    assert.equal(r.status, 0);
    assert.equal(r.read('website/.next/GATETEST_BUILT_COMMIT').trim(), AFTER);
    assert.equal(r.read('website/.next-prev/GATETEST_BUILT_COMMIT').trim(), '4'.repeat(40));
  });

  // 2026-10-25: the build also names the Node and npm that made it (the box
  // builds with its own system Node, which nobody had measured).
  it('a successful build is marked with the Node and npm that built it, and that marker moves with the swap', () => {
    const r = run((dir) => {
      fs.mkdirSync(path.join(dir, 'website/.next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'website/.next/BUILD_ID'), 'old');
      fs.writeFileSync(path.join(dir, 'website/.next/GATETEST_BUILT_TOOLCHAIN'), 'node=v20.18.0\nnpm=10.8.2\n');
    }, NEW_BUILD);
    assert.equal(r.status, 0);
    assert.equal(r.read('website/.next/GATETEST_BUILT_TOOLCHAIN'), 'node=v22.22.2\nnpm=10.9.7\n');
    assert.equal(r.read('website/.next-prev/GATETEST_BUILT_TOOLCHAIN'), 'node=v20.18.0\nnpm=10.8.2\n');
  });

  it('a failed build leaves the serving build AND its marker exactly as they were', () => {
    const r = run((dir) => {
      fs.mkdirSync(path.join(dir, 'website/.next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'website/.next/BUILD_ID'), 'old');
      fs.writeFileSync(path.join(dir, 'website/.next/GATETEST_BUILT_COMMIT'), `${'4'.repeat(40)}\n`);
    }, '(mkdir -p website/.next-staging && exit 1)');
    assert.notEqual(r.status, 0);
    assert.equal(r.read('website/.next/GATETEST_BUILT_COMMIT').trim(), '4'.repeat(40), 'the old build still says it is the old commit');
    assert.equal(fs.existsSync(path.join(r.dir, 'website/.next-staging/GATETEST_BUILT_COMMIT')), false, 'a failed build is never marked');
    assert.equal(fs.existsSync(path.join(r.dir, 'website/.next-staging/GATETEST_BUILT_TOOLCHAIN')), false, 'nor its toolchain');
  });

  it('a build that stamped a different commit than the checkout exits 15 and is not swapped', () => {
    const r = run((dir) => {
      fs.mkdirSync(path.join(dir, 'website/.next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'website/.next/BUILD_ID'), 'old');
      fs.writeFileSync(path.join(dir, 'website/app/data/build-info.json'), JSON.stringify({ commit: 'd'.repeat(40) }));
    }, NEW_BUILD);
    assert.equal(r.status, 15);
    assert.equal(r.read('website/.next/BUILD_ID').trim(), 'old');
    assert.equal(fs.existsSync(path.join(r.dir, 'website/.next-staging/GATETEST_BUILT_COMMIT')), false);
  });

  it('a first deploy (no .next yet) swaps without error', () => {
    const r = run(() => {}, NEW_BUILD);
    assert.equal(r.status, 0);
    assert.equal(r.read('website/.next/BUILD_ID').trim(), 'new');
  });

  it('a build that writes no BUILD_ID never replaces the serving build', () => {
    const r = run((dir) => {
      fs.mkdirSync(path.join(dir, 'website/.next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'website/.next/BUILD_ID'), 'old');
    }, '(mkdir -p website/.next-staging)');
    assert.notEqual(r.status, 0);
    assert.equal(r.read('website/.next/BUILD_ID').trim(), 'old');
  });

  it('a failed build never replaces the serving build', () => {
    const r = run((dir) => {
      fs.mkdirSync(path.join(dir, 'website/.next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'website/.next/BUILD_ID'), 'old');
    }, '(exit 1)');
    assert.notEqual(r.status, 0);
    assert.equal(r.read('website/.next/BUILD_ID').trim(), 'old');
  });
});

describe('deploy: the pieces that keep the tree clean and the build in staging', () => {
  it('the build line sets NEXT_DIST_DIR, and no bare in-place build remains', () => {
    assert.match(SCRIPT, /NEXT_DIST_DIR=\.next-staging npm run build --ignore-scripts/);
    assert.doesNotMatch(SCRIPT.replace(/^\s*#.*$/gm, ''), /&& npm run build\)/);
  });
  it('prebuild runs as its own step, exactly once: `npm run prebuild`, then the build with --ignore-scripts (pre/post hooks off)', () => {
    const code = SCRIPT.replace(/^\s*#.*$/gm, '');
    const pre = code.indexOf('(cd website && npm run prebuild)');
    const build = code.indexOf('NEXT_DIST_DIR=.next-staging npm run build --ignore-scripts');
    assert.ok(pre !== -1 && build > pre, 'prebuild before the build');
    assert.equal((code.match(/npm run prebuild/g) || []).length, 1);
  });
  it('next.config reads NEXT_DIST_DIR with .next as the default', () => {
    assert.match(fs.readFileSync(path.join(ROOT, 'website/next.config.ts'), 'utf8'), /distDir:\s*process\.env\.NEXT_DIST_DIR \|\| "\.next"/);
  });
  it('tsconfig already lists the staging types, so a staging build does not rewrite it', () => {
    const ts = fs.readFileSync(path.join(ROOT, 'website/tsconfig.json'), 'utf8');
    assert.match(ts, /"\.next-staging\/types\/\*\*\/\*\.ts"/);
    assert.match(ts, /"\.next-staging\/dev\/types\/\*\*\/\*\.ts"/);
  });
  it('.next-staging and .next-prev are gitignored', () => {
    const gi = fs.readFileSync(path.join(ROOT, 'website/.gitignore'), 'utf8');
    assert.match(gi, /^\/\.next-staging\/$/m);
    assert.match(gi, /^\/\.next-prev\/$/m);
  });
});
