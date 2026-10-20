'use strict';

/**
 * tests/docker-builder-prebuild.test.js — the Docker image's builder stage
 * can run the website `prebuild`.
 *
 * Defect (review of Gluecron PR #6530, 2026-10-16): the prebuild gained
 * `node ../scripts/generate-fp-ledger-stats.js --website-only`, but the
 * Dockerfile builder stage COPYs only the two older prebuild scripts, and
 * .dockerignore drops docs/ — where the ledger that script reads lives. The
 * image build failed with "Cannot find module .../generate-fp-ledger-stats.js",
 * then ENOENT on docs/precision/retractions.json. tests/dockerfile.test.js
 * (the scanner module's own tests) passed, and the image build workflow runs
 * nowhere the Gluecron gate looks.
 *
 * So this test does not list what the prebuild needs (that list is what went
 * stale). It READS the Dockerfile's builder stage and .dockerignore, rebuilds
 * that stage's /app file layout in a temp dir — only what the COPY lines
 * would put there, after .dockerignore — and runs the real prebuild command
 * from website/package.json in it. Whatever the prebuild reaches for that the
 * image would not have fails here. No docker daemon needed.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

/** Instructions of one stage, continuation lines joined, comments dropped. */
function stageInstructions(dockerfile, stageName) {
  const lines = dockerfile.replace(/\\\r?\n/g, ' ').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const out = [];
  let inStage = false;
  for (const line of lines) {
    const from = line.match(/^FROM\s+\S+(?:\s+AS\s+(\S+))?/i);
    if (from) { inStage = Boolean(from[1]) && from[1].toLowerCase() === stageName; continue; }
    if (inStage) out.push(line);
  }
  return out;
}

/**
 * The builder stage's COPY lines that read the build context (not --from),
 * as { sources, dest } with dest relative to WORKDIR /app.
 */
function contextCopies(instructions) {
  const copies = [];
  let workdir = '/';
  for (const line of instructions) {
    const wd = line.match(/^WORKDIR\s+(\S+)/i);
    if (wd) { workdir = path.posix.resolve(workdir, wd[1]); continue; }
    const m = line.match(/^(?:COPY|ADD)\s+(.*)$/i);
    if (!m) continue;
    const args = m[1].split(/\s+/);
    if (args.some((a) => /^--from=/i.test(a))) continue;
    const parts = args.filter((a) => !a.startsWith('--'));
    const rawDest = parts.pop();
    const dest = path.posix.resolve(workdir, rawDest);
    assert.ok(dest === '/app' || dest.startsWith('/app/'), `COPY outside /app is not modelled: ${line}`);
    copies.push({ sources: parts, dest: path.posix.relative('/app', dest), destIsDir: parts.length > 1 || rawDest.endsWith('/') });
  }
  return copies;
}

/** .dockerignore as a predicate: Docker's rules (last match wins, `!` re-includes, a pattern also matches every path under a matched directory). */
function dockerignoreMatcher(text) {
  const toRe = (glob) => new RegExp('^' + glob.split(/(\*\*|\*|\?)/).map((tok) => {
    if (tok === '**') return '.*';
    if (tok === '*') return '[^/]*';
    if (tok === '?') return '[^/]';
    return tok.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }).join('') + '$');
  const rules = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const negate = l.startsWith('!');
    const glob = path.posix.normalize((negate ? l.slice(1) : l).replace(/^\/+/, ''));
    return { negate, re: toRe(glob) };
  });
  return (rel) => {
    const segs = rel.split('/');
    const prefixes = segs.map((_, i) => segs.slice(0, i + 1).join('/'));
    let excluded = false;
    for (const r of rules) if (prefixes.some((p) => r.re.test(p))) excluded = !r.negate;
    return excluded;
  };
}

function listFiles(absDir, relDir) {
  return fs.readdirSync(absDir, { withFileTypes: true }).flatMap((d) => {
    const rel = `${relDir}/${d.name}`;
    if (d.isDirectory()) return listFiles(path.join(absDir, d.name), rel);
    return d.isFile() ? [rel] : [];
  });
}

/** Copy what the stage's COPY lines would put under /app into `appDir`. Returns the count of files copied. */
function materialiseStage(copies, isIgnored, appDir) {
  let count = 0;
  for (const { sources, dest, destIsDir } of copies) {
    for (const src of sources) {
      const abs = path.join(ROOT, src);
      assert.ok(fs.existsSync(abs), `COPY source does not exist in the checkout: ${src}`);
      const srcRel = path.posix.normalize(src).replace(/\/$/, '');
      const files = fs.statSync(abs).isDirectory()
        ? listFiles(abs, srcRel).map((f) => [f, path.posix.join(dest, f.slice(srcRel.length + 1))])
        : [[srcRel, destIsDir ? path.posix.join(dest, path.posix.basename(srcRel)) : dest]];
      for (const [from, to] of files) {
        if (isIgnored(from)) continue; // the daemon never receives it
        const target = path.join(appDir, to);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(ROOT, from), target);
        count++;
      }
    }
  }
  return count;
}

describe('Dockerfile builder stage — the website prebuild runs in the image layout', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const isIgnored = dockerignoreMatcher(fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8'));

  it('dockerignore matcher: a directory pattern drops its files, a later ! re-includes one (control pair)', () => {
    const m = dockerignoreMatcher('docs\n!docs/keep/one.json\n*.log\nwebsite/.env.*\n!website/.env.example\n');
    assert.equal(m('docs/a.md'), true);
    assert.equal(m('docs/keep/two.json'), true);
    assert.equal(m('docs/keep/one.json'), false);
    assert.equal(m('src/a.log'), false, '*.log matches the root level only, as in Docker');
    assert.equal(m('x.log'), true);
    assert.equal(m('website/.env.local'), true);
    assert.equal(m('website/.env.example'), false);
    assert.equal(m('documentation/a.md'), false, 'docs must not match documentation/');
  });

  it('`npm run prebuild` succeeds with only what the builder stage COPYs', () => {
    const copies = contextCopies(stageInstructions(dockerfile, 'builder'));
    assert.ok(copies.length > 0, 'no builder stage COPY lines found — the parser no longer matches the Dockerfile');
    const prebuild = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'package.json'), 'utf8')).scripts.prebuild;
    assert.ok(prebuild, 'website/package.json has no prebuild');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-docker-builder-'));
    try {
      const appDir = path.join(tmp, 'app');
      const copied = materialiseStage(copies, isIgnored, appDir);
      assert.ok(copied > 0, 'nothing copied');
      try {
        execSync(prebuild, {
          cwd: path.join(appDir, 'website'),
          // As in the image: the SHA comes from the build-arg, there is no .git.
          env: { ...process.env, GIT_COMMIT: 'docker-builder-test', GIT_CEILING_DIRECTORIES: tmp },
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
        });
      } catch (err) {
        assert.fail(`the website prebuild fails in the Docker builder layout (exit ${err.status}):\n${String(err.stderr || err.message).slice(0, 1500)}`);
      }
      // The image ships the counter the ledger says, not whatever was committed.
      const stats = path.join(appDir, 'website', 'app', 'data', 'fp-ledger-stats.json');
      assert.ok(fs.existsSync(stats), 'the prebuild did not write fp-ledger-stats.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
