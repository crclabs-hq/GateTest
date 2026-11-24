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
 *   - CLAUDE.md, docs/DOCTRINE.md, docs/ENGINEERING_STANDARD.md, .claude/agents/*.md and
 *     docs/handoff/pins/*.md ARE scanned since GT-P.2 part 2 (2026-10-26), against the shrink-only
 *     KNOWN_RETIRED allow-list below: a new hit fails. Since GT-P.4a (2026-10-27) the first four of
 *     those are held at ZERO hits (a named test below), CLAUDE.md included; only the pin chat log
 *     (a verbatim transcript) is still listed.
 *   - tests/** — fixtures that need a realistic retired/foreign host (e.g. the
 *     estate unexpected-ip fixture, the legacy env-alias tests).
 *   - config/retired-names.json — the list itself.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { repoFiles, selectFiles } = require('./helpers/repo-files');
const { parseRetiredBlock, renderConfig, SOURCE_PREFIX } = require('../scripts/sync-retired-names');

const REPO = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(REPO, 'config', 'retired-names.json');
const CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

/** This platform's id in the `scope` arrays. */
const PLATFORM = 'gatetest';
// The detector (compile the applicable entries, find hits per line, honour `retired-ok:` and the
// ARCHIVED SNAPSHOT banner) has one home, scripts/ops/doc-truth.js, so the nightly docs audit
// (GT-P.5) runs the same code this test does.
const { retiredTokens: tokensFor, findRetiredHits: findHits, diffAllowList } = require('../scripts/ops/doc-truth');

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
  // Added GT-P.2 part 2: the docs every session reads first.
  ['CLAUDE.md'],
  ['docs/DOCTRINE.md'],
  ['docs/ENGINEERING_STANDARD.md'],
  ['.claude/agents', ['.md']],
  ['docs/handoff/pins', ['.md']],
];

/**
 * Retired names that were already in those docs when they came under the scan (2026-10-26).
 * Shrink-only: one entry per (file, retired id, matched text) with the lines it sits on today
 * (informational; the key is what matches). A hit not listed fails the test; a listed hit that is
 * gone fails it too, so fixing the doc means deleting the entry here. Do not add to this list.
 */
const KNOWN_RETIRED = [
  // GT-P.4a (2026-10-27): CLAUDE.md's three entries were fixed and deleted. The one line there that still
  // names the first protected platform carries `retired-ok:` (tests/integrations.test.js requires the name).
  { file: 'docs/handoff/pins/gatetest-session.chatlog.md', id: 'crontech', text: 'crontech', lines: [3291], reason: 'verbatim chat log' },
];
const hitKey = (h) => `${h.file}|${h.id}|${h.text}`;

const SKIP_DIRS = new Set(['node_modules', '.next', '.git']);

function walk(rel, exts, out) {
  // The repository's own files (tests/helpers/repo-files.js), never a git
  // worktree left inside the checkout. A listed path that is not one of them
  // (absent in this checkout) has nothing to scan.
  if (repoFiles(REPO).files.includes(rel)) {
    out.push(rel);
    return;
  }
  out.push(...selectFiles({ root: REPO, under: rel, exts: exts ? new Set(exts) : null, skipDirs: SKIP_DIRS }));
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

  const observed = () => files.flatMap((rel) =>
    findHits(rel.split(path.sep).join('/'), fs.readFileSync(path.join(REPO, rel), 'utf8'), TOKENS));
  const allowed = KNOWN_RETIRED.map((e) => ({ key: hitKey(e), count: e.lines.length }));

  it('no living doc or runtime file names a retired thing, beyond the shrink-only KNOWN_RETIRED list', () => {
    const hits = observed();
    const { unlisted } = diffAllowList(hits.map(hitKey), allowed);
    const offenders = hits
      .filter((h) => unlisted.some((u) => u.startsWith(`${hitKey(h)} (`)))
      .map((h) => `${h.file}:${h.line} [${h.id}] "${h.text}" -> use: ${h.replacement} | ${h.src}`);
    assert.deepEqual(
      offenders,
      [],
      'Retired name found (list: config/retired-names.json, from Tallrig docs/CURRENT.md). Say the current ' +
        'thing — platform values come from website/app/lib/platform-config.js — or, for a line that is ' +
        'deliberately about the retirement or a dated record, add `retired-ok: <reason>` to that line.',
    );
  });

  it('KNOWN_RETIRED only shrinks: every entry is still a hit (fixed a doc? delete its entry)', () => {
    assert.deepEqual(diffAllowList(observed().map(hitKey), allowed).stale, []);
  });

  it('the docs read first are in the scanned set', () => {
    for (const must of ['CLAUDE.md', 'docs/DOCTRINE.md', 'docs/ENGINEERING_STANDARD.md', '.claude/agents/builder.md', 'docs/handoff/pins/gatetest-session.md']) {
      assert.ok(files.includes(path.normalize(must)), `${must} is not in the scanned set`);
    }
  });

  it('the docs every session reads first are held at ZERO hits: no KNOWN_RETIRED entry may name them (GT-P.4a)', () => {
    const readFirst = (f) => f === 'CLAUDE.md' || f === 'docs/DOCTRINE.md' || f === 'docs/ENGINEERING_STANDARD.md' || f.startsWith('.claude/agents/');
    assert.deepEqual(KNOWN_RETIRED.filter((e) => readFirst(e.file)).map((e) => e.file), []);
    // Positive control: the predicate does select those files, so an empty answer above is not a quiet filter.
    for (const f of ['CLAUDE.md', 'docs/DOCTRINE.md', 'docs/ENGINEERING_STANDARD.md', '.claude/agents/builder.md']) assert.ok(readFirst(f), f);
    assert.equal(readFirst('docs/handoff/pins/gatetest-session.chatlog.md'), false);
    // And the scanner really reads every agent file, not just builder.md.
    for (const f of fs.readdirSync(path.join(REPO, '.claude', 'agents')).filter((n) => n.endsWith('.md'))) {
      assert.ok(files.includes(path.normalize(`.claude/agents/${f}`)), `.claude/agents/${f} is not in the scanned set`);
    }
  });

  it('agent definitions name no retired tool: repo work goes through Gluecron, never gh (GT-P.4a)', () => {
    // `gh` followed by a subcommand is a command an agent would run; the bare word in prose ("gh is retired") is not.
    const GH_COMMAND = /(^|[\s`(])gh\s+(?:pr|issue|api|run|repo|workflow|release|auth|search)\b/;
    const dir = path.join(REPO, '.claude', 'agents');
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.md'));
    assert.ok(names.length >= 4, `only ${names.length} agent files found`);
    for (const n of names) {
      const src = fs.readFileSync(path.join(dir, n), 'utf8');
      assert.doesNotMatch(src, GH_COMMAND, `.claude/agents/${n} tells the agent to run gh`);
      assert.doesNotMatch(src, /\borigin\/main\b/, `.claude/agents/${n} diffs against the frozen GitHub origin; use the Gluecron remote`);
    }
    // Controls: the detector catches the old instruction and stays quiet about prose.
    assert.match('open the PR with `gh pr create` (body', GH_COMMAND);
    assert.match('`gh ... view/list` are fine, `gh api x`', /gh\s+api\b/);
    assert.doesNotMatch('gh is retired for repo work; use Gluecron', GH_COMMAND);
    assert.doesNotMatch('the high-ghz box', GH_COMMAND);
  });

  it('control: a retired name planted in a newly covered doc is caught; a listed one is not; a fixed one frees its entry', () => {
    const planted = findHits('CLAUDE.md', 'The box moved to Hetzner last week.\n', TOKENS).map(hitKey);
    assert.deepEqual(planted, ['CLAUDE.md|hetzner|Hetzner']);
    const grown = diffAllowList([...planted, 'CLAUDE.md|crontech|Crontech'], [{ key: 'CLAUDE.md|crontech|Crontech', count: 1 }]);
    assert.deepEqual(grown, { unlisted: ['CLAUDE.md|hetzner|Hetzner (x1)'], stale: [] });
    const fixed = diffAllowList([], [{ key: 'CLAUDE.md|crontech|Crontech', count: 1 }]);
    assert.deepEqual(fixed, { unlisted: [], stale: ['CLAUDE.md|crontech|Crontech (x1)'] });
    // The same count that is listed passes both ways.
    assert.deepEqual(diffAllowList(['k', 'k'], [{ key: 'k', count: 2 }]), { unlisted: [], stale: [] });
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

// Customer-visible copy on the sign-in and connect pages names the host Merjax (renamed 2026-11-10).
// The route ids, env names and file names that still say gluecron are compatibility names; what a
// visitor READS (a label, a note, an error sentence, a page title) must not.
describe('customer-visible sign-in copy never says the retired host name', () => {
  const providers = require('../website/app/lib/sign-in-providers.js');
  const visible = [
    ...providers.OAUTH_PROVIDERS.map((p) => p.label),
    ...providers.UNAVAILABLE.flatMap((u) => [u.label, u.note]),
    ...Object.values(providers.ERROR_COPY),
    providers.GENERIC_ERROR,
    ...providers.signInProviders({ available: {} }).flatMap((e) => [e.label, e.note || '']),
  ];
  it('labels, notes and error sentences', () => {
    for (const s of visible) assert.doesNotMatch(s, /gluecron/i, s);
  });
  it('control: the detector does fire on the old name', () => {
    assert.match('Sign in with Gluecron', /gluecron/i);
    assert.ok(visible.some((s) => /Merjax/.test(s)), 'the new name is present');
  });
  it('the connect page title and the redirect', () => {
    const merjax = fs.readFileSync(path.join(REPO, 'website/app/connect/merjax/page.tsx'), 'utf8');
    assert.match(merjax, /title: "GateTest on Merjax/);
    const old = fs.readFileSync(path.join(REPO, 'website/app/connect/gluecron/page.tsx'), 'utf8');
    // The redirect target is the one door path (lib/gluecron-door.ts), never a second literal.
    const door = fs.readFileSync(path.join(REPO, 'website/app/lib/gluecron-door.ts'), 'utf8');
    assert.match(door, /GLUECRON_DOOR_PATH = "\/connect\/merjax"/);
    assert.match(old, /permanentRedirect\((GLUECRON_DOOR_PATH|"\/connect\/merjax")\)/);
    assert.doesNotMatch('permanentRedirect("/connect/gluecron")', /permanentRedirect\((GLUECRON_DOOR_PATH|"\/connect\/merjax")\)/, 'control: a redirect to the old route is rejected');
  });
});

// The Merjax rename ratchet (Craig 2026-11-10: "full sweep rename to merjax.com").
// STRICT for the old host name in every living tracked file: a new mention, or a file whose count
// rises, fails; only an increase in a change's own diff fails. A literal
// compatibility identifier carries `retired-ok` on its line; dated history is exempt
// (config/merjax-rename.json `exempt`). One detector: scripts/ops/merjax-rename.js.
describe('the old host name is ratcheted down (a diff ratchet, scripts/ops/merjax-rename.js)', () => {
  const rename = require('../scripts/ops/merjax-rename');
  const config = rename.loadConfig();
  const OLD = ['glue', 'cron'].join(''); // built at runtime so this file's own count stays honest

  it('this change adds no mention: no file has a higher count than on the merge-base with main', (t) => {
    const v = rename.judge();
    if (v.state === 'not_checked') return t.skip(`NOT CHECKED: ${v.reason}`); // never a pass without history
    assert.deepEqual(v.bad, [], `new mentions of the old host name in this change (rename to merjax, or mark a literal compatibility identifier with retired-ok): ${JSON.stringify(v.bad)}`);
  });

  it('control: with no base to compare against the verdict is not_checked, never a pass', () => {
    assert.equal(rename.judge(() => null).state, 'not_checked');
    assert.equal(rename.judge(() => ({ ref: 'x' })).state, 'not_checked');
    assert.equal(rename.judge(() => { throw new Error('no git'); }).state, 'not_checked');
    assert.equal(rename.judge(() => ({ ref: 'nope', mergeBase: '0'.repeat(40) })).state, 'not_checked');
  });

  it('control: someone else\'s mention arriving by merge is not this change\'s (the base moves with it); a rename keeps its count', () => {
    // the base already holds 5; HEAD has 5 (inherited), 2 in a moved file that had 2, and 0 in a file that shrank
    assert.deepEqual(rename.compare({ 'a.md': 5, 'new/b.md': 2 }, { 'a.md': 5, 'old/b.md': 2, 'c.md': 3 }, { 'new/b.md': 'old/b.md' }), []);
    // but a moved file that GAINED one, and an untouched file that gained one, fail
    assert.deepEqual(rename.compare({ 'new/b.md': 3, 'a.md': 6 }, { 'a.md': 5, 'old/b.md': 2 }, { 'new/b.md': 'old/b.md' }),
      [{ file: 'new/b.md', was: 2, now: 3 }, { file: 'a.md', was: 5, now: 6 }]);
  });

  // Merge-train run #3301 (2026-11-24): the shared checkout's origin/main was 16e1e12c4, one merge behind
  // the batch's base 20f9b5e0a (#9945), so #9945's ADR-030 mention was charged to #10205 and the train
  // stalled. A batch run judges its last merge against HEAD^1; nothing a commit says can switch that on.
  describe('a merge-train batch is judged against its first parent, and only a batch (run #3301)', () => {
    const { execFileSync } = require('child_process');
    const { makeTempDir } = require('./helpers/tmp-dir');
    const PR = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/heads/feature' };
    const BATCH = { GITHUB_EVENT_NAME: 'merge_group', GITHUB_REF: `refs/${OLD}-train/main/batch` };
    const dir = makeTempDir('gt-rename-train-');
    const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const write = (f, text) => fs.writeFileSync(path.join(dir, f), text);
    g('init', '-q', '-b', 'main');
    write('README.md', 'hello\n'); g('add', '.'); g('commit', '-q', '-m', 'base');
    const stale = g('rev-parse', 'HEAD'); // what a stale origin/main points at
    write('main.md', `see ${OLD}.com\n`); g('add', '.'); g('commit', '-q', '-m', 'Merge pull request #9: main gains a mention');
    const mainTip = g('rev-parse', 'HEAD');
    g('checkout', '-q', '-b', 'feature', stale);
    write('pr.md', `see ${OLD}.com\n`); g('add', '.'); g('commit', '-q', '-m', 'the PR adds a mention');
    g('commit', '-q', '--allow-empty', '-m', 'Merge pull request #1 x'); // the spoof: a mainline subject, one parent
    const spoof = g('rev-parse', 'HEAD');
    g('merge', '-q', '--no-ff', '-m', 'Merge pull request #2 y', 'main'); // a real two-parent merge on the PR branch
    const prMerge = g('rev-parse', 'HEAD');
    g('checkout', '-q', 'main');
    g('merge', '-q', '--no-ff', '-m', 'Merge pull request #3: the batch', 'feature');
    const batch = g('rev-parse', 'HEAD');
    const mentionsAt = (rev, f) => { try { return rename.countMentions(g('show', `${rev}:${f}`), config); } catch { return 0; } }; // error-ok: absent file has none
    const pick = (head, env) => rename.mainlineParentBase(stale, { head, env, cwd: dir });

    it('control: on a PR run an empty commit with a mainline subject keeps the resolved base, and the PR\'s mention still fails', () => {
      assert.equal(pick(spoof, PR), null);
      const from = pick(spoof, PR) || stale;
      assert.deepEqual(rename.compare({ 'pr.md': mentionsAt(spoof, 'pr.md') }, { 'pr.md': mentionsAt(from, 'pr.md') }), [{ file: 'pr.md', was: 0, now: 1 }]);
    });

    it('control: on a PR run a real two-parent "Merge pull request" commit keeps the resolved base', () => {
      assert.equal(pick(prMerge, PR), null);
      assert.equal(mentionsAt(prMerge, 'pr.md') > mentionsAt(stale, 'pr.md'), true, 'the mention is still judged against the base');
    });

    it('control: even on a batch run a single-parent spoof is not a merge', () => {
      assert.equal(pick(spoof, BATCH), null);
    });

    it('a batch run with a real merge takes HEAD^1, so main\'s own mention is not charged to the batch', () => {
      assert.equal(pick(batch, BATCH), mainTip);
      assert.equal(mentionsAt(mainTip, 'main.md'), mentionsAt(batch, 'main.md'), 'main.md is unchanged against HEAD^1');
      assert.equal(mentionsAt(stale, 'main.md') < mentionsAt(batch, 'main.md'), true, 'against the stale base it would have been charged');
    });

    it('control: the batch path needs both the merge_group event and the train ref', () => {
      assert.equal(pick(batch, PR), null);
      assert.equal(pick(batch, { ...BATCH, GITHUB_EVENT_NAME: 'pull_request' }), null);
      assert.equal(pick(batch, { ...BATCH, GITHUB_REF: 'refs/heads/main' }), null);
      assert.equal(pick(batch, {}), null);
      assert.equal(rename.mainlineParentBase(mainTip, { head: batch, env: BATCH, cwd: dir }), null, 'no newer parent: the resolved base stands');
    });
  });

  it('control: the judge uses the mainline parent when it is given one, and says so', () => {
    const head = require('child_process').execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO }).toString().trim();
    const v = rename.judge(() => ({ ref: 'origin/main', mergeBase: head }), () => head);
    assert.equal(v.state, 'checked');
    assert.deepEqual(v.bad, []);
    assert.match(v.base, /^HEAD\^1 \(/);
    assert.equal(rename.judge(() => ({ ref: 'origin/main', mergeBase: head }), () => null).base, 'origin/main');
  });

  it('control: a new mention fails, in a new file and in a file whose count rises', () => {
    const text = `see https://${OLD}.com/x\n`;
    assert.equal(rename.countMentions(text, config), 1);
    assert.deepEqual(rename.compare({ 'docs/new.md': 1 }, {}), [{ file: 'docs/new.md', was: 0, now: 1 }]);
    assert.deepEqual(rename.compare({ 'a.md': 3 }, { 'a.md': 2 }), [{ file: 'a.md', was: 2, now: 3 }]);
  });

  it('control: a marked compatibility identifier, a fall, and a clean file pass', () => {
    const marked = `const ENV = '${OLD.toUpperCase()}_TOKEN'; // retired-ok: compatibility env name\n`;
    assert.equal(rename.countMentions(marked, config), 0);
    assert.deepEqual(rename.compare({ 'a.md': 1 }, { 'a.md': 2 }), []);
    assert.equal(rename.countMentions('Merjax and merjax.com only\n', config), 0);
  });

  it('control: dated history is exempt, living docs and code are not', () => {
    for (const f of ['docs/HISTORY.md', 'docs/handoff/x.chatlog.md', 'docs/proofs/a.md', 'docs/benchmarks/b.md', 'docs/trainer/c.md', 'reliability-corpus/real-world.json', 'docs/plans/GROWTH-PLAN-2026-10-27.md', 'docs/marketing/copy-2026-09-26.md']) {
      assert.equal(rename.isExempt(f, config), true, f);
    }
    for (const f of ['docs/handoff/LEDGER.json', 'src/core/registry.js', 'docs/ops/off-github.md', 'website/app/page.tsx', 'tests/x.test.js']) {
      assert.equal(rename.isExempt(f, config), false, f);
    }
  });
});
