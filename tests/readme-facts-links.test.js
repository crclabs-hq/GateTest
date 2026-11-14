/**
 * README.md is also the npm package README, so every claim in it has to hold
 * for a reader who has only the tarball and the public internet.
 *
 * Measured 2026-11-13: the GitHub repository the README linked answers 404, and
 * a dozen relative links pointed at files the package does not ship. Each is a
 * link that fails for exactly the reader the README is for.
 *
 * What this pins:
 *   - a relative link resolves to a file inside `npm pack`'s file list;
 *   - nothing links to, or `uses:`, the frozen GitHub repository;
 *   - the Full tier numbers in the README equal the generated site stats
 *     (CLAUDE.md "Generated over typed"), and Full is never "every module".
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const README = read('README.md');

function packedFiles() {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: ROOT, encoding: 'utf8', timeout: 50000 });
  if (r.status !== 0) return null; // not checked: the test says so, never a pass
  return new Set(JSON.parse(r.stdout)[0].files.map((f) => f.path));
}

/** Markdown link targets and HTML href/src values that are not absolute or anchors. */
function relativeTargets(text) {
  const out = [];
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) out.push(m[1]);
  for (const m of text.matchAll(/(?:href|src)="([^"]+)"/g)) out.push(m[1]);
  return out
    .filter((t) => !/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t))
    .map((t) => t.split('#')[0])
    .filter(Boolean);
}

describe('README links hold for a reader with only the npm package', () => {
  it('finds relative links at all, so the check is not vacuous (positive control)', () => {
    assert.ok(relativeTargets(README).includes('LICENSE'), 'the LICENSE link should be found');
    assert.deepStrictEqual(relativeTargets('[a](https://x.io/a) [b](#c) [d](docs/x.md#y)'), ['docs/x.md']);
  });

  it('every relative link resolves inside the npm tarball', () => {
    const files = packedFiles();
    assert.ok(files, 'npm pack --dry-run failed: relative links NOT CHECKED');
    const missing = relativeTargets(README).filter((t) => {
      const clean = t.replace(/\/$/, '');
      return !files.has(clean) && ![...files].some((f) => f.startsWith(`${clean}/`));
    });
    assert.deepStrictEqual(missing, [], 'these links point at files the package does not ship');
  });

  it('nothing in the READMEs or package bugs/homepage points at the frozen GitHub repository', () => {
    const files = ['README.md', 'packages/mcp-server/README.md', 'package.json', 'packages/mcp-server/package.json'];
    const hits = [];
    for (const f of files) {
      const txt = read(f);
      // `repository` is an owner decision (private host or removed): reported, not asserted here.
      const body = f.endsWith('package.json')
        ? JSON.stringify({ bugs: JSON.parse(txt).bugs, homepage: JSON.parse(txt).homepage })
        : txt;
      if (/github\.com\/crclabs-hq/i.test(body) || /uses:\s*crclabs-hq\//i.test(body)) hits.push(f);
    }
    assert.deepStrictEqual(hits, []);
  });
});

describe('README Docker image tag', () => {
  const pins = [...README.matchAll(/ghcr\.io\/crclabs-hq\/gatetest:(\S+)/g)].map((m) => m[1]);
  const cmp = (a, b) => { for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] - b[i]; } return 0; };

  it('pins at least one tag and each is major.minor.patch', () => {
    assert.ok(pins.length > 0);
    for (const p of pins) assert.match(p, /^\d+\.\d+\.\d+$/);
  });

  it('no pinned tag is newer than the CLI version (an image cannot lead the CLI)', () => {
    const cli = require('../package.json').version.split('.').map(Number);
    for (const p of pins) assert.ok(cmp(p.split('.').map(Number), cli) <= 0, `${p} is newer than ${cli.join('.')}`);
  });

  it('the comparison fires on a newer tag (negative control)', () => {
    assert.ok(cmp([1, 64, 0], [1, 63, 0]) > 0);
  });
});

describe('README tier numbers are imported, not typed', () => {
  const stats = require('../website/app/data/site-stats.json');
  const row = README.split('\n').find((l) => l.startsWith('| **Full Scan**'));

  it('the Full Scan row states the generated suite size and module total', () => {
    assert.ok(row, 'Full Scan row not found');
    const m = row.match(/(\d+) of the (\d+)/);
    assert.ok(m, 'the Full row must say "N of the M", never "every module"');
    assert.strictEqual(Number(m[1]), stats.suites.full);
    assert.strictEqual(Number(m[2]), stats.modules.total);
  });

  it('the Full row never claims every module without the "that applies" qualifier', () => {
    assert.ok(!/\ball (?:\d+ )?modules\b|\bevery module\b(?! that applies)/i.test(row));
  });

  it('nothing says there is no subscription', () => {
    assert.ok(!/no subscription/i.test(README));
  });
});
