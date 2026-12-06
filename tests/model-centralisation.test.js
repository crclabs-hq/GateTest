/**
 * KI #78 — every AI call site must resolve its model through engine-models,
 * so GATETEST_CHEAP_MODEL / GATETEST_FIX_MODEL actually reach it.
 *
 * Before this, ~12 files declared `const MODEL = 'claude-sonnet-5'` and five
 * website routes passed `model: "claude-sonnet-5"` inline. None of them could
 * see the env override, so "engine-models.js is the single source of truth"
 * was true only of the files that already imported it. That matters more than
 * tidiness: earlier in the same audit we found that an Anthropic HTTP error
 * was being reported as "no fix available", so a model retirement would have
 * looked like a quality regression. Being able to repoint every call site
 * with one env var is the mitigation for that.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { walkRepoFiles } = require('./helpers/worktree-skip');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Files converted to read CHEAP_MODEL from engine-models.
const CONVERTED = [
  'src/modules/agentic.js',
  'src/modules/ai-review.js',
  'src/modules/architecture-drift.js',
  'src/modules/intent-verification.js',
  'src/modules/regression-predictor.js',
  'src/core/bidirectional-test-gate.js',
  'lib/ai-ci-fixer-claude.js',
  'website/app/lib/scan-modules/ai.ts',
  'website/app/api/admin/health/route.ts',
  // 2026-10-24 (KI #119 rung a): the sentry-webhook route no longer calls a
  // model at all; its diagnosis moved to this one shared module.
  'website/app/lib/heal/diagnose.js',
  'website/app/api/scan/guidance/route.ts',
  'website/app/api/scan/server-fix/route.ts',
  'website/app/api/watches/tick/route.ts',
];

describe('KI #78 — AI call sites resolve models through engine-models', () => {
  for (const rel of CONVERTED) {
    it(`${rel} imports CHEAP_MODEL`, () => {
      assert.match(read(rel), /CHEAP_MODEL\s*\}\s*=\s*require\(/, 'must pull the model from engine-models');
    });

    it(`${rel} has no hardcoded model literal left`, () => {
      const src = read(rel);
      // Comments may still NAME a model when explaining history; only
      // executable literals are the problem.
      const code = src
        .split(/\r?\n/)
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join('\n');
      assert.ok(
        !/(?:const\s+\w*MODEL\w*\s*=\s*|model:\s*)["']claude-[a-z0-9.-]+["']/.test(code),
        'a literal model id must not come back — route it through engine-models',
      );
    });
  }

  it('the env override reaches engine-models', () => {
    const before = process.env.GATETEST_CHEAP_MODEL;
    try {
      process.env.GATETEST_CHEAP_MODEL = 'claude-override-probe';
      delete require.cache[require.resolve('../src/core/engine-models')];
      const em = require('../src/core/engine-models');
      assert.strictEqual(em.CHEAP_MODEL, 'claude-override-probe');
    } finally {
      if (before === undefined) delete process.env.GATETEST_CHEAP_MODEL;
      else process.env.GATETEST_CHEAP_MODEL = before;
      delete require.cache[require.resolve('../src/core/engine-models')];
      require('../src/core/engine-models');
    }
  });

  it('every converted CommonJS file still loads', () => {
    for (const rel of CONVERTED.filter((f) => f.endsWith('.js') && !f.startsWith('website/app/api/'))) {
      assert.doesNotThrow(() => require(path.join(ROOT, rel)), `${rel} failed to load`);
    }
  });
});

describe('KI #78 / GT-F.45 — FALLBACK_MODEL is wired under spend guard and documented accurately', () => {
  it('production code wires FALLBACK_MODEL in both server-spend-guard and engine paths', () => {
    const users = [];
    // Walk THIS checkout only (tests/helpers/worktree-skip.js): a git worktree
    // an agent or reviewer leaves inside the checkout (`.claude/worktrees/*`,
    // `<repo>/rv-np3/`) is a second copy of this tree, not part of it.
    const SKIP = new Set(['node_modules', '.next', '.git', '.claude', 'dist']);
    for (const rel of walkRepoFiles(ROOT, { relative: true, skipDirs: SKIP, exts: new Set(['.js', '.ts', '.tsx', '.mjs', '.cjs']) })) {
      if (rel.startsWith('tests/') || rel.includes('engine-models')) continue;
      if (/\bFALLBACK_MODEL\b/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) users.push(rel);
    }
    assert.deepStrictEqual(
      users.sort(),
      ['src/core/ai-fix-engine.js', 'website/app/lib/scan-modules/ai.ts', 'website/app/lib/server-spend-guard.js'].sort(),
      'FALLBACK_MODEL must be wired in the exact expected server-spend-guard, ai-fix-engine, and scan-modules/ai paths',
    );
  });

  it('both engine-models twins document that FALLBACK_MODEL is wired and drop the stale unwired warning', () => {
    for (const rel of ['website/app/lib/engine-models.js', 'src/core/engine-models.js']) {
      assert.match(read(rel), /GT-F\.45/, `${rel} should document the GT-F.45 fallback retry wiring`);
      assert.doesNotMatch(read(rel), /DECLARED, NOT WIRED/, `${rel} must not retain the stale unwired notice`);
    }
  });
});
