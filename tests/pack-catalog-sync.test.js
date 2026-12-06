'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const GEN = path.join(ROOT, 'scripts', 'generate-pack-catalog.js');
const CATALOG = path.join(ROOT, 'website', 'app', 'data', 'pack-catalog.json');
const run = (...args) => spawnSync(process.execPath, [GEN, ...args], { encoding: 'utf8' });

describe('pack catalog sync', () => {
  it('committed catalog matches packs/*/pack.json (--check)', () => {
    const r = run('--check');
    assert.strictEqual(r.status, 0, r.stderr);
  });

  it('lists every pack directory except _sdk', () => {
    const ids = JSON.parse(fs.readFileSync(CATALOG, 'utf8')).packs.map((p) => p.id);
    const dirs = fs.readdirSync(path.join(ROOT, 'packs'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== '_sdk').map((d) => d.name).sort();
    assert.deepStrictEqual(ids, dirs);
  });

  it('never carries standing, verdict or proven claims', () => {
    const text = fs.readFileSync(CATALOG, 'utf8');
    for (const word of ['proven', 'standing', 'defaultVerdict']) {
      assert.ok(!text.includes(word), `catalog contains "${word}"`);
    }
  });

  it('generated JSON carries none of the unsold-claim words', () => {
    const text = fs.readFileSync(CATALOG, 'utf8');
    for (const word of ['SOC 2', 'certif', 'prov', 'mathematical', 'guarantee', 'Enterprise', 'Universal']) {
      assert.ok(!text.includes(word), 'catalog contains "' + word + '"');
    }
  });

  it('control: an altered pack.json description fails --check naming the pack', () => {
    const tmp = makeTempDir('gt-packcat-desc-');
    const src = path.join(ROOT, 'packs');
    fs.mkdirSync(path.join(tmp, 'packs'));
    const dirs = fs.readdirSync(src, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== '_sdk').map((d) => d.name);
    for (const d of dirs) {
      fs.mkdirSync(path.join(tmp, 'packs', d));
      const j = JSON.parse(fs.readFileSync(path.join(src, d, 'pack.json'), 'utf8'));
      if (d === 'wordpress-agency') j.description += ' Edited.';
      fs.writeFileSync(path.join(tmp, 'packs', d, 'pack.json'), JSON.stringify(j));
    }
    const r = run('--check', '--root', tmp);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /wordpress-agency.*pack\.json name or description changed; review its public copy/);
  });

  it('control: a root with one pack removed makes --check fail', () => {
    const tmp = makeTempDir('gt-packcat-');
    fs.mkdirSync(path.join(tmp, 'packs'));
    const dirs = fs.readdirSync(path.join(ROOT, 'packs'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== '_sdk').map((d) => d.name).sort();
    for (const d of dirs.slice(1)) {
      fs.mkdirSync(path.join(tmp, 'packs', d));
      fs.copyFileSync(path.join(ROOT, 'packs', d, 'pack.json'), path.join(tmp, 'packs', d, 'pack.json'));
    }
    const r = run('--check', '--root', tmp);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /differs/);
  });
});
