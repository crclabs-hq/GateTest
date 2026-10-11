'use strict';

/**
 * Retired names must not creep back into living docs or runtime code.
 *
 * WHERE THE LIST COMES FROM (2026-10-08). Tallrig keeps the estate's canonical
 * current facts on one page, docs/CURRENT.md on its Main branch
 * (gluecron.com ccantynz/tallrig); the fenced ```json block on that page is
 * the machine-readable retired list. It is vendored here as
 * config/retired-names.json by scripts/sync-retired-names.js — this test reads
 * only the vendored copy and never touches the network or a sibling checkout.
 *
 * Each entry may carry `scope`: no scope = retired on every platform; a scope
 * that does not include "gatetest" (e.g. Tallrig's own `apps/web`,
 * `GitHub Actions` and Cloudflare-in-path ids) does NOT apply here. Today that
 * leaves crontech, hetzner, box-158, gluecron-vapron-remote and
 * github-code-of-record.
 *
 * vapron.ai is NOT retired: vapron.ai / api.vapron.ai are a live legacy alias,
 * still served from box B so existing links and the vapron_* MCP integrations
 * keep working. It is in no list, and a control below pins that it never
 * matches.
 *
 * Detector semantics match Tallrig's scripts/check-retired-names.ts:
 *   - every regex runs per line with its own flags plus `g`;
 *   - a line containing `retired-ok:` (followed by the reason) is skipped —
 *     for a line that is deliberately ABOUT the retirement or a dated record;
 *   - a file whose FIRST line matches /archived\s+snapshot/i is frozen
 *     history and skipped whole.
 * One deliberate difference: Tallrig ratchets a per-file baseline over its
 * docs; GateTest's path list below is held at zero hits.
 *
 * What it deliberately does NOT scan (and why):
 *   - Dated records — docs/HISTORY.md, docs/proofs/**, docs/benchmarks/**,
 *     docs/trainer/**, reliability-corpus/**, docs/HANDOFF.md (dated
 *     addenda), docs/ROADMAP.md (dated known-issue ledger), docs/LAUNCH_BOARD.md
 *     (dated DONE evidence), LAUNCH_READY.md, docs/legal/**, docs/pr-*-audit.md,
 *     docs/superiority-plan-2026-06.md and the archived first-name briefs.
 *     CLAUDE.md sync rule: never rewrite dated evidence.
 *   - CLAUDE.md — owner-only file.
 *   - tests/** — fixtures that need a realistic retired/foreign host (e.g. the
 *     estate unexpected-ip fixture, the legacy env-alias tests).
 *   - config/retired-names.json — the list itself.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { parseRetiredBlock, renderConfig, SOURCE_PREFIX } = require('../scripts/sync-retired-names');

const REPO = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(REPO, 'config', 'retired-names.json');
const CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

/** This platform's id in the `scope` arrays. */
const PLATFORM = 'gatetest';
/** Tallrig's per-line opt-out marker; the reason follows it. */
const OPT_OUT_MARKER = 'retired-ok:';
/** Tallrig's frozen-history banner, tested against the first line only. */
const ARCHIVED_BANNER = /archived\s+snapshot/i;

/** Compile the entries that apply to `platform` (no scope, or a scope naming it). */
function tokensFor(retired, platform = PLATFORM) {
  return retired
    .filter((e) => !e.scope || e.scope.includes(platform))
    .map((e) => ({ id: e.id, re: new RegExp(e.regex, `${e.flags}g`), replacement: e.replacement }));
}

function isArchivedSnapshot(source) {
  return ARCHIVED_BANNER.test(source.split('\n', 1)[0] || '');
}

/** Every un-opted-out retired token on every line of one file (Tallrig's findHits). */
function findHits(rel, source, tokens) {
  if (isArchivedSnapshot(source)) return [];
  const hits = [];
  source.split(/\r?\n/).forEach((line, i) => {
    if (line.includes(OPT_OUT_MARKER)) return;
    for (const t of tokens) {
      t.re.lastIndex = 0;
      for (const m of line.matchAll(t.re)) {
        hits.push({ file: rel, line: i + 1, id: t.id, text: m[0], replacement: t.replacement, src: line.trim().slice(0, 140) });
      }
    }
  });
  return hits;
}

const TOKENS = tokensFor(CONFIG.retired);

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

describe('retired names — the vendored list (config/retired-names.json)', () => {
  it('names the Tallrig commit it was synced from, and when', () => {
    const escaped = SOURCE_PREFIX.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    assert.match(CONFIG.source, new RegExp(`^${escaped} @[0-9a-f]{7,40}$`));
    assert.match(CONFIG.synced, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('is a valid retired list by the same rules the sync script enforces', () => {
    const block = `\`\`\`json\n${JSON.stringify({ retired: CONFIG.retired })}\n\`\`\``;
    assert.deepEqual(parseRetiredBlock(block), CONFIG.retired);
  });

  it('applies unscoped ids and ids scoped to gatetest, and nothing scoped elsewhere', () => {
    const applied = new Set(TOKENS.map((t) => t.id));
    for (const e of CONFIG.retired) {
      const shouldApply = !e.scope || e.scope.includes(PLATFORM);
      assert.equal(applied.has(e.id), shouldApply, `${e.id} (scope ${JSON.stringify(e.scope || 'all')})`);
    }
    // The five Tallrig retired for every platform on 2026-10-08.
    for (const id of ['crontech', 'hetzner', 'box-158', 'gluecron-vapron-remote', 'github-code-of-record']) {
      assert.ok(applied.has(id), `${id} is missing from the applied set`);
    }
  });

  it('each applied token still matches the thing it names (a detector that only says "clean" is not a check)', () => {
    const probes = {
      crontech: 'see crontech.ai',
      hetzner: 'a Hetzner box',
      'box-158': `ssh 149.28.119.${'158'}`,
      'gluecron-vapron-remote': 'https://gluecron.vapron.ai/x.git',
      'github-code-of-record': 'github.com/ccantynz-alt/Vapron',
    };
    for (const [id, text] of Object.entries(probes)) {
      const t = TOKENS.find((x) => x.id === id);
      assert.ok(t, `${id} not applied`);
      assert.ok(findHits('probe', text, [t]).length === 1, `${id} no longer matches "${text}"`);
    }
  });

  it('controls: the live legacy alias and the env-name alias stay quiet', () => {
    // vapron.ai is a live alias, not retired. The oldest env prefix is read
    // silently by platform-config.js for a box that has not renamed its vars;
    // the regex's word boundary does not fire inside an identifier.
    const quiet = [
      'https://vapron.ai/ and https://api.vapron.ai/api/health',
      "const ENV_PREFIXES = Object.freeze(['TALLRIG_', 'VAPRON_', 'CRONTECH_']);",
      'gluecron.com/api/platform-status',
      'https://gluecron.com/ccantynz/tallrig',
      'apps/web-v3 and GitHub Actions behind cloudflare dns', // Tallrig-scoped ids
    ];
    for (const line of quiet) {
      assert.deepEqual(findHits('control', line, TOKENS).map((h) => h.id), [], line);
    }
  });

  it('honours `retired-ok:` per line and the ARCHIVED SNAPSHOT banner per file, as Tallrig does', () => {
    const src = 'crontech.ai is gone\nthe old box was 149.28.119.158 <!-- retired-ok: dated measurement -->\n';
    assert.deepEqual(findHits('f', src, TOKENS).map((h) => [h.line, h.id]), [[1, 'crontech']]);
    assert.deepEqual(findHits('f', `> ARCHIVED SNAPSHOT (2026-10-01)\n${src}`, TOKENS), []);
    // The banner counts only on the first line.
    assert.equal(findHits('f', `intro\n> archived snapshot\n${src}`, TOKENS).length, 1);
  });

  it('the sync script round-trips a CURRENT.md block into this file shape', () => {
    const retired = [
      { id: 'a', regex: '\\ba\\b', flags: 'i', replacement: 'b' },
      { id: 'c', scope: ['tallrig'], regex: 'c', flags: '', replacement: 'd' },
    ];
    const md = `# Current\n\nprose\n\n\`\`\`json\n${JSON.stringify({ retired })}\n\`\`\`\n`;
    const out = JSON.parse(renderConfig(parseRetiredBlock(md), { sha: 'abc1234', synced: '2026-10-08' }));
    assert.equal(out.source, `${SOURCE_PREFIX} @abc1234`);
    assert.equal(out.synced, '2026-10-08');
    assert.deepEqual(out.retired, retired);
    assert.throws(() => parseRetiredBlock('no block here'), /no fenced json block/);
    assert.throws(() => parseRetiredBlock('```json\n{"retired":[{"id":"x","regex":"x","flags":"g","replacement":"y"}]}\n```'), /bad flags/);
  });
});

describe('retired names — living files (Craig, 2026-10-07; list from Tallrig CURRENT.md)', () => {
  const files = livingFiles();

  it('scans a real set of living files', () => {
    // Guard against a refactor that silently empties the list.
    assert.ok(files.length > 200, `only ${files.length} living files found`);
    for (const must of ['website/app/lib/platform-config.js', 'integrations/smoke/empire-smoke.js', 'README.md']) {
      assert.ok(files.includes(path.normalize(must)), `${must} is not in the scanned set`);
    }
  });

  it('no living doc or runtime file names a retired thing', () => {
    const offenders = [];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
      for (const h of findHits(rel.split(path.sep).join('/'), text, TOKENS)) {
        offenders.push(`${h.file}:${h.line} [${h.id}] "${h.text}" -> use: ${h.replacement} | ${h.src}`);
      }
    }
    assert.deepEqual(
      offenders,
      [],
      'Retired name found (list: config/retired-names.json, from Tallrig docs/CURRENT.md). Say the current ' +
        'thing — platform values come from website/app/lib/platform-config.js — or, for a line that is ' +
        'deliberately about the retirement or a dated record, add `retired-ok: <reason>` to that line.',
    );
  });

  it('the empire smoke has no legacy-domain probe', () => {
    const { DEFAULT_URLS } = require('../integrations/smoke/empire-smoke');
    const crontech = TOKENS.find((t) => t.id === 'crontech');
    assert.deepEqual(
      Object.entries(DEFAULT_URLS).filter(([, v]) => {
        if (typeof v !== 'string') return false;
        crontech.re.lastIndex = 0;
        return crontech.re.test(v);
      }),
      [],
    );
    const src = fs.readFileSync(path.join(REPO, 'integrations/smoke/empire-smoke.js'), 'utf8');
    assert.doesNotMatch(src, /runProbe\(\s*['"]crontech/);
    assert.doesNotMatch(src, /crontechRedirect\s*:/);
  });
});
