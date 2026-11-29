'use strict';

// The weekly unseen holdout list (ADR-034 section 2, tier 7): every repository is pinned by a full
// 40-hex commit, no repository is in the corpus or the earlier holdouts, the six languages are all
// there, and each SHA sits on its own line (Merjax's secret scan rejects a 40-hex string on a long
// line). No network: the SHAs were read with `git ls-remote` when the list was written.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { LIST_PATH, LANGUAGES, validateList, readList } = require('../scripts/lib/holdout-list');
const scan = require('../scripts/holdout-scan');

const ROOT = path.join(__dirname, '..');
const list = readList(LIST_PATH);
const norm = (s) => String(s).toLowerCase().replace(/\.git$/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

describe('reliability-corpus/holdout/list.json', () => {
  it('has 30 repositories, each pinned by a full 40-hex SHA', () => {
    assert.equal(list.repos.length, 30);
    for (const r of list.repos) assert.match(r.sha, /^[0-9a-f]{40}$/, r.id);
    assert.equal(new Set(list.repos.map((r) => r.sha)).size, 30);
  });

  it('covers every language family, five repositories each', () => {
    for (const l of LANGUAGES) assert.equal(list.repos.filter((r) => r.language === l).length, 5, l);
  });

  it('is unseen: none of its repositories is in real-world.json or the earlier holdouts', () => {
    const corpus = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8')).repos.map((r) => norm(r.url.replace('https://github.com/', '')));
    const earlier = ['a', 'b'].flatMap((x) => JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'precision', `holdout-${x}-2026-11-25-detail.json`), 'utf8')).findings.map((f) => norm(f.repo)));
    for (const r of list.repos) {
      const id = norm(r.id);
      assert.equal(corpus.includes(id), false, `${r.id} is in real-world.json`);
      assert.equal(earlier.includes(id), false, `${r.id} was in an earlier holdout`);
    }
  });

  it('keeps each SHA on its own line', () => {
    for (const line of fs.readFileSync(LIST_PATH, 'utf8').split('\n')) {
      const hex = line.match(/[0-9a-f]{40}/g) || [];
      if (hex.length) assert.ok(hex.length === 1 && line.length < 90, `long or multi-SHA line: ${line.slice(0, 60)}`);
    }
  });
});

describe('validateList (control pair)', () => {
  const good = { repos: [{ id: 'o_n', url: 'https://github.com/o/n', sha: 'a'.repeat(40), language: 'go' }] };

  it('accepts a well-formed list', () => assert.deepEqual(validateList(good), []));

  it('rejects a short SHA, a branch name, an unknown language, a mismatched id and a retired repo', () => {
    const bad = (patch, extra = {}) => validateList({ ...extra, repos: [{ ...good.repos[0], ...patch }] });
    assert.match(bad({ sha: 'a'.repeat(39) })[0], /40-hex/);
    assert.match(bad({ sha: 'main' })[0], /40-hex/);
    assert.match(bad({ language: 'cobol' })[0], /language/);
    assert.match(bad({ id: 'x_y' })[0], /does not match/);
    assert.match(bad({}, { retired: ['o_n'] })[0], /retired/);
    assert.match(validateList({ repos: [] })[0], /non-empty/);
  });
});

describe('holdout-scan selection', () => {
  const ids = list.repos.map((r) => r.id);

  it('shards partition the list: every repository is in exactly one shard', () => {
    const seen = [1, 2, 3, 4].flatMap((k) => scan.select(list.repos, { repos: null, shard: [k, 4], limit: null }).map((r) => r.id));
    assert.deepEqual([...seen].sort(), [...ids].sort());
  });

  it('refuses an unknown repository instead of scanning nothing', () => {
    assert.throws(() => scan.select(list.repos, { repos: ['nope_nope'], shard: null, limit: null }), /unknown holdout repo/);
  });

  it('rejects a malformed shard and lists the audit packs without the SDK', () => {
    assert.throws(() => scan.parseArgs(['--shard', '5/4']), /--shard/);
    assert.ok(scan.packIds().length >= 10);
    assert.equal(scan.packIds().includes('_sdk'), false);
  });
});
