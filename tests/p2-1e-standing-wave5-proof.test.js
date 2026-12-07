'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GoModule = require('../src/modules/go-lang');
const RustModule = require('../src/modules/rust-lang');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.resolve(__dirname, '..');

async function scanSnippetChecks(Mod, filename, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p2-1e-'));
  try {
    fs.writeFileSync(path.join(dir, filename), content, 'utf8');
    const res = new TestResult(filename);
    await new Mod().run(res, new GateTestConfig(dir));
    return (res.checks || [])
      .filter((c) => !c.passed)
      .map((c) => ({ ruleId: ruleIdentity(c), line: c.line }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function scanSnippet(Mod, filename, content) {
  return (await scanSnippetChecks(Mod, filename, content)).map((c) => c.ruleId);
}

describe('P2.1e Wave 5 — Go & Rust FP fixes (Doctrine #3 control pairs)', () => {
  it('go:http-no-timeout stays quiet on struct-field method calls like s.http.ListenAndServe()', async () => {
    const clean = [
      'package server',
      'import ("errors"; "net/http")',
      'type S struct { http *http.Server }',
      'func (s *S) Start() error {',
      '  if err := s.http.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {',
      '    return err',
      '  }',
      '  return nil',
      '}',
    ].join('\n');
    const hits = await scanSnippet(GoModule, 'server.go', clean);
    assert.ok(!hits.includes('go:http-no-timeout'), `unexpected hit on method call: ${hits.join(', ')}`);
  });

  it('CONTROL: go:http-no-timeout still fires on package-level http.ListenAndServe(addr, handler)', async () => {
    const bad = [
      'package main',
      'import ("log"; "net/http")',
      'func main() {',
      '  log.Fatal(http.ListenAndServe(":8080", nil))',
      '}',
    ].join('\n');
    const hits = await scanSnippet(GoModule, 'main.go', bad);
    assert.ok(hits.includes('go:http-no-timeout'), 'package-level http.ListenAndServe must still fire');
  });

  it('rust:unsafe-block accepts case-insensitive // Safety:, opening-line comment, multi-line header, blank-below-comment, and contiguous group', async () => {
    const clean = [
      'pub fn documented(ptr: *const u8) -> u8 {',
      '  // Safety: caller guarantees ptr is valid and aligned.',
      '  let a = unsafe { *ptr };',
      '  // SAFETY: multi-line statement header stays covered.',
      '  let b =',
      '    unsafe { *ptr };',
      '  let c = unsafe {',
      '    // SAFETY: opening line inside unsafe block documents invariant.',
      '    *ptr',
      '  };',
      '  // SAFETY: both contiguous syscalls share the same invariant.',
      '  let d = unsafe { *ptr };',
      '  let e = unsafe { *ptr };',
      '  // SAFETY: blank line directly below comment before any code is allowed.',
      '',
      '  let f = unsafe { *ptr };',
      '  a ^ b ^ c ^ d ^ e ^ f',
      '}',
    ].join('\n');
    const hits = await scanSnippet(RustModule, 'lib.rs', clean);
    assert.ok(!hits.includes('rust:unsafe-block'), `unexpected hit on documented unsafe blocks: ${hits.join(', ')}`);
  });

  it('CONTROL: rust:unsafe-block fires on let b alone immediately after a blank line (no let c), on trailing /* */ comment, and on comment below', async () => {
    const afterBlank = [
      'pub fn undocumented_after_blank(ptr: *const u8) -> u8 {',
      '  // SAFETY: first read is valid.',
      '  let a = unsafe { *ptr };',
      '',
      '  let b = unsafe { *ptr };',
      '  // SAFETY: comment below does not document line above.',
      '  a ^ b',
      '}',
    ].join('\n');
    const blankChecks = (await scanSnippetChecks(RustModule, 'lib.rs', afterBlank))
      .filter((c) => c.ruleId === 'rust:unsafe-block');
    assert.deepEqual(
      blankChecks,
      [{ ruleId: 'rust:unsafe-block', line: 5 }],
      `let b alone after blank line must fire rust:unsafe-block on line 5 (got ${JSON.stringify(blankChecks)})`,
    );

    const trailingBlockComment = [
      'pub fn trailing_comment(ptr: *const u8) -> u8 {',
      '  // SAFETY: only covers setup.',
      '  let _setup = 1u8; /* trailing block comment after semicolon */',
      '  let b = unsafe { *ptr };',
      '  b',
      '}',
    ].join('\n');
    const trailingChecks = (await scanSnippetChecks(RustModule, 'lib.rs', trailingBlockComment))
      .filter((c) => c.ruleId === 'rust:unsafe-block');
    assert.deepEqual(
      trailingChecks,
      [{ ruleId: 'rust:unsafe-block', line: 4 }],
      `trailing /* */ comment after semicolon must not turn completed statement into open header (got ${JSON.stringify(trailingChecks)})`,
    );
  });
});

describe('P2.1e Wave 5 — real-world OSS standing proof', () => {
  it('promotes go:http-no-timeout and rust:unsafe-block with disjoint OSS repos and honest FP retention', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/real-world-oss-2026-12-05-wave5.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1e-real-world-oss-2026-12-05.json'), 'utf8'));
    const standing = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8'));
    const mirror = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'));

    assert.deepEqual(standing, mirror, 'lib/rule-standing.json mirror must match website/app/data/rule-standing.json');

    const norm = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    const excluded = new Set();
    for (const rel of ['reliability-corpus/holdout/list.json', 'reliability-corpus/real-world.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repos || doc)) excluded.add(norm(r.url || r.repo || r.fullName || r));
    }
    for (const rel of ['docs/proofs/p2-1-real-world-oss-2026-12-03.json', 'docs/proofs/p2-1b-real-world-oss-2026-12-04.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repositories || [])) excluded.add(norm(r.url || r.repo || r.fullName));
    }

    assert.ok(proofDoc.repositories.length >= 100, 'Wave 5 must span >=100 fresh public OSS repos');
    for (const r of proofDoc.repositories) {
      const slug = norm(r.url || r.repo);
      assert.ok(!excluded.has(slug), `Wave 5 repo overlaps prior corpus: ${slug}`);
      assert.ok(!slug.startsWith('ccantynz/') && !slug.startsWith('crclabs-hq/'), `builder-owned repo forbidden: ${slug}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${slug}`);
    }

    // Verify MAX_PER_REPO <= 5 TPs per (rule, repo) and honest FP retention
    const perRuleRepo = new Map();
    let fpCount = 0;
    for (const v of verdictsDoc.verdicts) {
      if (v.verdict === 'false-positive') { fpCount += 1; continue; }
      const k = `${v.rule}|${v.repo}`;
      perRuleRepo.set(k, (perRuleRepo.get(k) || 0) + 1);
    }
    for (const [k, n] of perRuleRepo) {
      assert.ok(n <= 5, `MAX_PER_REPO violated for ${k}: ${n}`);
    }
    assert.ok(fpCount >= 2, 'Wave 5 must retain the 2 borderline rust:unsafe-block FPs honestly');

    for (const ruleId of ['go:http-no-timeout', 'rust:unsafe-block']) {
      const entry = standing.rules.find((r) => r.ruleId === ruleId);
      assert.ok(entry, `${ruleId} must appear in rule-standing.json`);
      assert.equal(entry.standing, 'proven', `${ruleId} must reach proven standing`);
      assert.ok(entry.lowerBound >= 0.95, `${ruleId} lowerBound must be >= 0.95 (got ${entry.lowerBound})`);
    }
  });
});
