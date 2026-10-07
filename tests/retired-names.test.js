'use strict';

/**
 * Retired platform names must not creep back into living docs or runtime code.
 *
 * Owner ruling (Craig, 2026-10-07): crontech.ai is RETIRED, and so is the old
 * Vapron box 149.28.119.158. The platform went Crontech → Vapron (2026-06-12)
 * → Tallrig (2026-09-14). Current facts live in ONE place,
 * website/app/lib/platform-config.js (tallrig.com / api.tallrig.com).
 *
 * vapron.ai is NOT retired: vapron.ai / api.vapron.ai are a live legacy alias,
 * deliberately still served from box B so existing links and the
 * api.vapron.ai / vapron_* MCP integrations keep working. It is not asserted
 * here — just prefer tallrig.com in new text.
 *
 * What this checks — kept deliberately simple so it can later be swapped for
 * (or fed from) Tallrig's docs/CURRENT.md check:
 *   1. Every file under LIVING (runtime code + living docs) is free of the
 *      RETIRED patterns.
 *   2. The empire smoke no longer has a `crontech-redirect` probe.
 *
 * What it deliberately does NOT scan (and why):
 *   - Dated records — docs/HISTORY.md, docs/proofs/**, docs/benchmarks/**,
 *     docs/trainer/**, reliability-corpus/**, docs/HANDOFF.md (dated
 *     addenda), docs/ROADMAP.md (dated known-issue ledger), docs/LAUNCH_BOARD.md
 *     (dated DONE evidence), LAUNCH_READY.md, docs/legal/**, docs/pr-*-audit.md,
 *     docs/superiority-plan-2026-06.md and the two archived
 *     docs/crontech-*.md briefs. CLAUDE.md sync rule: never rewrite dated
 *     evidence.
 *   - CLAUDE.md — owner-only file.
 *   - tests/** — fixtures that need a realistic retired/foreign host (e.g. the
 *     estate unexpected-ip fixture, the legacy env-alias tests).
 *
 * Escape hatch, per line: a line that states the retirement itself
 * ("… retired (Craig, 2026-10-07)") or carries the marker `retired-name-ok`
 * (e.g. a dated measurement row inside a living doc) is allowed. Use the
 * marker sparingly and say why next to it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');

/**
 * The retired names. Case-insensitive. (vapron.ai is a live legacy alias —
 * prefer tallrig.com in new text, but it is deliberately not listed here.)
 */
const RETIRED = /crontech\.ai|149\.28\.119\.158/i;

/** Lines allowed to name a retired host (see header). */
const ALLOWED_LINE = /retired \(Craig, 2026-10-07\)|retired-name-ok/;

/**
 * Living files: [root (file or dir), extensions to read inside a dir].
 * A directory is walked recursively; node_modules / .next are skipped.
 */
const CODE_EXT = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.json', '.yml', '.yaml', '.sh'];
const LIVING = [
  // Runtime code
  ['src', CODE_EXT],
  ['bin', CODE_EXT],
  ['scripts', CODE_EXT],
  ['integrations', [...CODE_EXT, '.md']],
  ['integrations/husky/pre-push'],
  ['website/app', CODE_EXT],
  ['website/proxy.ts'],
  ['website/next.config.ts'],
  ['.github/workflows', ['.yml', '.yaml']],
  ['.env.example'],
  ['website/.env.example'],
  // Living docs
  ['README.md'],
  ['website/README.md'],
  ['docs/ARCHITECTURE.md'],
  ['docs/PLATFORM_STATUS.md'],
  ['docs/cross-promo-copy.md'],
  ['docs/integration-platform-2026-plan.md'],
  ['docs/ops', ['.md']],
  ['docs/deploy', ['.md']],
  ['docs/integrations', ['.md']],
  ['docs/launch', ['.md']],
];

const SKIP_DIRS = new Set(['node_modules', '.next', '.git']);

function walk(rel, exts, out) {
  const abs = path.join(REPO, rel);
  let st;
  try {
    st = fs.statSync(abs);
  } catch { // error-ok — an optional living path that does not exist in this checkout has nothing to scan
    return;
  }
  if (st.isFile()) {
    out.push(rel);
    return;
  }
  for (const name of fs.readdirSync(abs)) {
    if (SKIP_DIRS.has(name)) continue;
    const child = path.join(rel, name);
    const childAbs = path.join(REPO, child);
    if (fs.statSync(childAbs).isDirectory()) walk(child, exts, out);
    else if (!exts || exts.includes(path.extname(name))) out.push(child);
  }
}

function livingFiles() {
  const out = [];
  for (const [rel, exts] of LIVING) walk(rel, exts, out);
  return [...new Set(out)];
}

describe('retired platform names (Craig, 2026-10-07)', () => {
  const files = livingFiles();

  it('scans a real set of living files', () => {
    // Guard against a refactor that silently empties the list.
    assert.ok(files.length > 200, `only ${files.length} living files found`);
    for (const must of ['website/app/lib/platform-config.js', 'integrations/smoke/empire-smoke.js', 'README.md']) {
      assert.ok(files.includes(path.normalize(must)), `${must} is not in the scanned set`);
    }
  });

  it('no living doc or runtime file names crontech.ai or 149.28.119.158', () => {
    const offenders = [];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
      if (!RETIRED.test(text)) continue;
      text.split('\n').forEach((line, i) => {
        if (RETIRED.test(line) && !ALLOWED_LINE.test(line)) {
          offenders.push(`${rel.split(path.sep).join('/')}:${i + 1}: ${line.trim().slice(0, 140)}`);
        }
      });
    }
    assert.deepEqual(
      offenders,
      [],
      'Retired platform host found. Use the current value from website/app/lib/platform-config.js ' +
        '(Tallrig), or — for a dated record inside a living doc — add `retired-name-ok` with the reason.',
    );
  });

  it('the empire smoke has no crontech probe', () => {
    const { DEFAULT_URLS } = require('../integrations/smoke/empire-smoke');
    assert.deepEqual(
      Object.entries(DEFAULT_URLS).filter(([, v]) => typeof v === 'string' && /crontech/i.test(v)),
      [],
    );
    const src = fs.readFileSync(path.join(REPO, 'integrations/smoke/empire-smoke.js'), 'utf8');
    assert.doesNotMatch(src, /runProbe\(\s*['"]crontech/);
    assert.doesNotMatch(src, /crontechRedirect\s*:/);
  });
});
