'use strict';

// =============================================================================
// ONE RULE, ONE SEVERITY — the CLI, /playground, the preview and the PR comment
// (onboarding audit 2026-10-08, docs/onboarding-audit/05-synthesis.md §7 PR 12)
// =============================================================================
// Measured on expressjs/express: one console.log was an ERROR in the CLI, a
// WARNING on /playground and INFO on /scan/preview; secrets found 0 on
// /playground and 3 on the preview. Cause: /playground ran a second,
// in-memory scanner and stamped every finding with its MODULE's severity
// (website/app/lib/scan-grade.js `SEVERITY_BY_MODULE`), and it read different
// files from the preview.
//
// The proof the synthesis asks for, run on one fixture through the shipped
// code paths (only the git-host read and the viewer's session are doubled):
//   1. the CLI (`GateTest.runSuite` + `buildJsonOutput`, the two calls
//      `gatetest --format json` makes),
//   2. /playground (the real POST /api/playground/scan/stream handler),
//   3. the preview API (the real POST /api/scan/preview handler),
//   4. the PR comment (`buildMarkdownComment` over the hosted engine's
//      findings, as the worker posts it)
// give every finding the same band; and the secrets count and the band counts
// are the same on /playground and the preview.
//
// Control (Doctrine #3): the fixture must DISCRIMINATE — at least two of its
// findings have a band the old per-module table would have got wrong, so a
// regression to that table cannot pass this file.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadRoute, loadStreamPost, readSse, installTsRequire, ROOT } = require('./helpers/route-harness');
const severityMap = require('../src/core/severity-map');
const { SEVERITY_BANDS, BAND_ORDER, bandOf, bandLabel, countBands, bandCountsOfResult } = severityMap;
const { GateTest } = require('../src/index');
const { buildJsonOutput } = require('../src/core/json-output');
const { buildMarkdownComment } = require('../website/app/lib/github-callback');
const freeSuite = require('../website/app/lib/free-suite');

installTsRequire();
const dispatch = require(path.join(ROOT, 'website/app/lib/scan-engine-dispatch.ts'));

// ---------------------------------------------------------------------------
// The fixture: express-shaped. A published package (main → lib/), a demo in
// examples/, a config-only .npmrc and a .gitignore without the secret
// patterns. Every line is ordinary — there is no credential in it.
// ---------------------------------------------------------------------------
const FIXTURE = [
  { path: 'package.json', content: JSON.stringify({ name: 'express-like', version: '1.0.0', main: 'index.js', files: ['index.js', 'lib/'] }, null, 2) + '\n' },
  { path: 'index.js', content: "'use strict';\nmodule.exports = require('./lib/app');\n" },
  { path: 'lib/app.js', content: "'use strict';\nfunction listen(port) {\n  console.log('listening on ' + port);\n  return port;\n}\nmodule.exports = { listen };\n" },
  { path: 'examples/auth/index.js', content: "'use strict';\nconst app = require('../../');\napp.listen(3000);\nconsole.log('Express started on port 3000');\n" },
  // A hard-coded cloud key: a protected family, so it keeps blocking under standing (console.log no longer blocks
  // since the judged verdicts, and the control below needs a blocking finding). Built at runtime: no literal key.
  { path: 'lib/cloud.js', content: "'use strict';\nmodule.exports = { stripeKey: '" + 'sk_live_' + 'Zq8vN3xK7mP2wR5tY9bC4dFg' + "' };\n" },
  { path: '.npmrc', content: 'package-lock=false\nignore-scripts=true\n' },
  { path: '.gitignore', content: 'node_modules\n' },
];

/** The modules the free suite runs — the dispatcher's own answer, never typed. */
const FREE_SUITE_MODULES = dispatch.hostedModulesForTier('quick');

/** One finding's identity on every surface: module, place and message. */
const keyOf = (f) => `${f.module}|${f.file || ''}|${f.line || ''}|${String(f.message || '').trim()}`;

/** Git-host double: serves the fixture through the route's own filter and cap. */
function gitHostDouble() {
  return {
    withoutServerCredential: (_host, _supplied, fn) => fn(),
    resolveBaseBranchSha: async () => ({ sha: 'a'.repeat(40), defaultBranch: 'main', source: 'github' }),
    loadRepoFiles: async (_owner, _repo, _ref, _token, opts = {}) => {
      const keep = FIXTURE.filter((f) => (typeof opts.filter === 'function' ? opts.filter(f.path) : true));
      const capped = keep.slice(0, opts.maxFiles || keep.length);
      return { paths: keep.map((f) => f.path), fileContents: capped, source: 'archive', truncated: capped.length < keep.length };
    },
  };
}

// No git repository: none of the free suite's modules reads history, and each
// git spawn costs seconds on a loaded Windows box (measured 23.7 s for a seed).
function writeFixture(dir) {
  for (const f of FIXTURE) {
    fs.mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
    fs.writeFileSync(path.join(dir, f.path), f.content);
  }
}

const surfaces = {};
let tmp;

before(async () => {
  assert.ok(Array.isArray(FREE_SUITE_MODULES) && FREE_SUITE_MODULES.length > 0, 'the engine is on disk and the free suite has modules');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-one-severity-'));
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  writeFixture(repoDir);
  const prevExit = process.exitCode;

  // 1. The CLI: the free suite's modules, nothing else, on the same files.
  const engineSuite = require('../website/app/lib/module-suites').loadSuites().quick;
  const skip = engineSuite.filter((m) => !FREE_SUITE_MODULES.includes(m));
  const summary = await // Standing is enforced on the hosted legs (ADR-021 Stage 1 default), so the CLI leg enforces it too: the
  // test compares one severity map, not a local run with standing off against a hosted run with it on.
  new GateTest(repoDir, { silent: true, enforceStanding: true }).init().runSuite('quick', { skipModules: skip });
  process.exitCode = prevExit;
  surfaces.cli = buildJsonOutput(summary, { projectRoot: repoDir, suite: 'quick', exitCode: 0 }).issues;

  // 2. /playground — the real stream handler. The dispatcher is the REAL one;
  // the pass-through only keeps a copy of what it returned, for leg 4. (A
  // route that does not call the dispatcher at all — /playground before
  // 2026-10-15 ran its own in-memory scanner — gets no double, and fails the
  // assertions below on what it printed rather than here.)
  let engine = null;
  const streamUsesDispatcher = fs.readFileSync(path.join(ROOT, 'website/app/api/playground/scan/stream/route.ts'), 'utf8')
    .includes('@/app/lib/scan-engine-dispatch');
  const streamPost = loadStreamPost({
    ...(streamUsesDispatcher ? {
      '@/app/lib/scan-engine-dispatch': {
        ...dispatch,
        runEngineForTier: async (input) => { engine = await dispatch.runEngineForTier(input); return engine; },
      },
    } : {}),
    '@/app/lib/gluecron-client': gitHostDouble(),
    '@/app/lib/free-scan-viewer': { resolveFreeScanViewer: async () => ({ signedIn: false, canSignIn: false, login: null, canFix: false }) },
    '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_customer' },
    '@/app/lib/password-auth-http': { csrfOk: () => true },
  });
  const events = await readSse(await streamPost({
    json: async () => ({ repo_url: 'https://github.com/expressjs/express' }),
    cookies: { get: () => undefined },
  }));
  const complete = events.find((e) => e.event === 'complete');
  assert.ok(complete, `the stream completed: ${JSON.stringify(events.filter((e) => e.event === 'error'))}`);
  surfaces.playground = complete.data;
  surfaces.playgroundModuleEnds = events.filter((e) => e.event === 'module:end').map((e) => e.data);
  process.exitCode = prevExit;

  // The dispatcher's result: the one /playground's run produced, or its own run when /playground made none.
  if (!engine) {
    engine = await dispatch.runEngineForTier({ tier: 'quick', owner: 'expressjs', repo: 'express', files: FIXTURE.map((f) => f.path), fileContents: FIXTURE });
    process.exitCode = prevExit;
  }

  // 3. The preview API — enqueue-and-poll (GT-F.116): the worker's runScan result (the dispatcher's, as runScan returns it)
  // is shaped by the real shaper the poll route uses, so the polled body is what the preview shows.
  const { shapePreviewResult } = loadRoute('website/app/lib/preview-result-shape.ts', {});
  const shaped = shapePreviewResult({ status: 'complete', engine: engine.engineUsed, modules: engine.modules, findings: engine.findings, totalIssues: engine.totalIssues, duration: 1 }, 'expressjs/express');
  assert.equal(shaped.status, 200);
  surfaces.preview = shaped.body;
  process.exitCode = prevExit;

  // 4. The PR comment — the worker's path: the dispatcher's result, then the renderer.
  surfaces.prComment = buildMarkdownComment('expressjs/express', 'a'.repeat(40), {
    status: 'complete', engine: engine.engineUsed, modules: engine.modules, totalIssues: engine.totalIssues,
    duration: 1, findings: engine.findings, findingSummary: engine.findingSummary,
  }, null, 'strict');
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/** word → band, from the map itself. */
const BAND_BY_WORD = new Map(BAND_ORDER.map((b) => [SEVERITY_BANDS[b].word, b]));

/** The band the PR comment printed for the line carrying `message`. */
function prCommentBand(body, message) {
  const line = body.split('\n').find((l) => l.startsWith('- ') && l.includes(message));
  assert.ok(line, `the PR comment lists "${message}"`);
  const m = /^- (\S) (.+?) \*\*/.exec(line);
  assert.ok(m, `the PR comment line starts with a glyph and a word: ${line}`);
  const band = BAND_BY_WORD.get(m[2]);
  assert.ok(band, `"${m[2]}" is a severity-map word`);
  assert.equal(m[1], SEVERITY_BANDS[band].glyph, `the glyph matches the word on: ${line}`);
  return band;
}

describe('one rule, one severity: the same fixture through every surface', () => {
  it('control: the fixture discriminates — the old per-module table would have mis-banded at least two findings', () => {
    // The table this PR deleted (scan-grade.js until 2026-10-15).
    const OLD_MODULE_TABLE = { secrets: 'blocking', syntax: 'blocking', lint: 'warning', codeQuality: 'warning' };
    const wrong = surfaces.cli.filter((f) => (OLD_MODULE_TABLE[f.module] || 'warning') !== bandOf(f));
    assert.ok(wrong.length >= 2, `expected the old table to disagree with the CLI on 2+ findings, got ${JSON.stringify(wrong.map(keyOf))}`);
    const bands = new Set(surfaces.cli.map((f) => bandOf(f)));
    // No 'blocking' band is required: since the grace ended (2026-11-29) only a proven rule blocks and none has earned it
    // on this fixture; the fixture still discriminates (the old table called the secret blocking, the map calls it a warning).
    for (const b of ['warning', 'info']) assert.ok(bands.has(b), `the fixture yields a ${b} finding: ${JSON.stringify(surfaces.cli.map((f) => [keyOf(f), bandOf(f)]))}`);
  });

  it('the CLI stamps each finding with the severity map\'s band', () => {
    assert.ok(surfaces.cli.length >= 3, `the CLI found the fixture's findings: ${surfaces.cli.length}`);
    for (const f of surfaces.cli) assert.equal(f.band, bandOf(f), `CLI band for ${keyOf(f)}`);
  });

  it('/playground gives every finding the CLI\'s band', () => {
    const shown = surfaces.playground.topFindings;
    assert.equal(surfaces.playground.engine, 'cli', '/playground ran the engine, not a second scanner');
    assert.ok(shown.length >= Math.min(surfaces.cli.length, 8), 'every CLI finding fits the shown list on this fixture');
    const byKey = new Map(shown.map((f) => [keyOf(f), f.band]));
    // The expected band is the map applied to the CLI's own two facts.
    for (const f of surfaces.cli) assert.equal(byKey.get(keyOf(f)), bandOf(f), `/playground band for ${keyOf(f)}`);
  });

  it('the preview gives every finding it shows the CLI\'s band', () => {
    assert.equal(surfaces.preview.ok, true, JSON.stringify(surfaces.preview));
    assert.equal(surfaces.preview.engine, 'cli');
    const cliBand = new Map(surfaces.cli.map((f) => [keyOf(f), bandOf(f)]));
    assert.ok(surfaces.preview.findings.length > 0);
    for (const f of surfaces.preview.findings) {
      assert.ok(cliBand.has(keyOf(f)), `the CLI reported ${keyOf(f)} too`);
      assert.equal(f.band, cliBand.get(keyOf(f)), `preview band for ${keyOf(f)}`);
    }
  });

  it('the PR comment prints every finding with the CLI\'s band, as shape and word', () => {
    assert.doesNotMatch(surfaces.prComment, /🔴|🟠|🟡 \*\*|🔵/, 'no coloured-dot severity');
    for (const f of surfaces.cli.slice(0, 5)) {
      assert.equal(prCommentBand(surfaces.prComment, f.message), bandOf(f), `PR comment band for ${keyOf(f)}`);
    }
  });

  it('secrets: the same count on /playground and the preview, and the same band counts overall', () => {
    const pgSecrets = surfaces.playground.modules.find((m) => m.name === 'secrets');
    const pvSecrets = surfaces.preview.moduleSummary.find((m) => m.module === 'secrets');
    assert.ok(pgSecrets && pvSecrets, 'both ran secrets');
    assert.equal(pgSecrets.issues, pvSecrets.issues, `secrets: /playground ${pgSecrets.issues} vs preview ${pvSecrets.issues}`);
    assert.ok(pgSecrets.issues > 0, 'positive control: the .gitignore without .env is reported');
    assert.deepEqual(surfaces.playground.counts, surfaces.preview.counts, 'band counts agree');
    const cliCounts = countBands(surfaces.cli.map((f) => ({ severity: f.severity, blocking: f.blocking })));
    assert.deepEqual(surfaces.preview.counts, { blocking: cliCounts.blocking, held: cliCounts.held, warning: cliCounts.warning, info: cliCounts.info }, 'and they are the CLI\'s counts');
  });

  it('progress events carry the engine\'s own per-module band counts', () => {
    const ended = surfaces.playgroundModuleEnds.map((m) => m.name).sort();
    assert.deepEqual(ended, [...FREE_SUITE_MODULES].sort(), 'one module:end per free-suite module');
    for (const m of surfaces.playgroundModuleEnds) assert.ok(m.bands, `${m.name} carries bands`);
    const total = surfaces.playgroundModuleEnds.reduce((n, m) => n + m.bands.blocking + m.bands.held + m.bands.warning + m.bands.info, 0);
    assert.equal(total, surfaces.cli.length, 'the streamed counts add up to the findings');
  });

  it('a module that ran clean is "passed", never "skipped" (it was checked)', () => {
    for (const m of surfaces.playground.modules) {
      if (m.issues === 0 && m.checks > 0) assert.equal(m.status, 'passed', `${m.name}: ${JSON.stringify(m)}`);
    }
    const syntax = surfaces.playground.modules.find((m) => m.name === 'syntax');
    assert.ok(syntax && syntax.checks > 0 && syntax.status === 'passed', `syntax ran over the fixture's JS: ${JSON.stringify(syntax)}`);
  });

  it('the free suite is called the free suite; "quick" is not shown as its name', () => {
    assert.equal(surfaces.playground.suite, freeSuite.FREE_SUITE_LABEL);
    assert.equal(surfaces.preview.suite, freeSuite.FREE_SUITE_LABEL);
    assert.doesNotMatch(surfaces.playground.upgradeNote, /\bquick\b/i);
  });
});

describe('the severity map — control pairs', () => {
  it('an error is blocking only when the engine said blocking; a missing flag is never enforcement', () => {
    assert.equal(bandOf({ severity: 'error', blocking: true }), 'blocking');
    assert.equal(bandOf({ severity: 'error', blocking: false }), 'held');
    assert.equal(bandOf({ severity: 'error' }), 'held');
    assert.equal(bandOf({ severity: 'ERROR', blocking: true }), 'blocking', 'case is normalised as the registry does');
  });

  it('warning and info are themselves; anything unknown is info, as the registry normalises it', () => {
    assert.equal(bandOf({ severity: 'warning', blocking: true }), 'warning', 'blocking never upgrades a warning');
    assert.equal(bandOf({ severity: 'info' }), 'info');
    assert.equal(bandOf({ severity: 'critical' }), 'info');
    assert.equal(bandOf(null), 'info');
  });

  it('every band has a distinct glyph and word, and no glyph stands alone', () => {
    const glyphs = BAND_ORDER.map((b) => SEVERITY_BANDS[b].glyph);
    const words = BAND_ORDER.map((b) => SEVERITY_BANDS[b].word);
    assert.equal(new Set(glyphs).size, 4);
    assert.equal(new Set(words).size, 4);
    for (const b of BAND_ORDER) assert.match(bandLabel(b), new RegExp(`^${SEVERITY_BANDS[b].glyph} \\p{L}`, 'u'));
  });

  it('a held error reads the same on every surface: CLI JSON, free suite, PR comment', () => {
    const held = { id: 'm:r', module: 'security', rule: 'security:r', severity: 'error', confidence: 0.4, blocking: false, file: 'src/a.js', line: 3, message: 'weak signal', suggestion: null, ignoreLine: null, duplicateOf: null };
    const cli = buildJsonOutput({ results: [], findings: [held] }, { projectRoot: ROOT, suite: 'quick', exitCode: 0 }).issues[0];
    assert.equal(cli.band, 'held');
    assert.equal(freeSuite.freeSuiteFindings([held])[0].band, 'held');
    assert.equal(freeSuite.freeSuiteFindings([held])[0].severity, 'warning', 'its 3-value projection is never "error"');
    const body = buildMarkdownComment('o/r', 'b'.repeat(40), { status: 'complete', engine: 'cli', modules: [], totalIssues: 1, duration: 1, findings: [held] }, null, 'strict');
    assert.equal(prCommentBand(body, 'weak signal'), 'held');
  });

  it('per-module counts come from the runner\'s own classification', () => {
    assert.deepEqual(bandCountsOfResult({ errors: 3, blockingErrors: 2, warnings: 4, infoFindings: 1 }), { blocking: 2, held: 1, warning: 4, info: 1 });
    assert.deepEqual(bandCountsOfResult({}), { blocking: 0, held: 0, warning: 0, info: 0 });
  });
});

describe('one definition, imported (Doctrine #4)', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  it('the website severity map is the engine\'s file, re-exported', () => {
    assert.equal(require('../website/app/lib/severity-map'), severityMap);
  });

  it('no surface keeps a private severity vocabulary', () => {
    assert.doesNotMatch(read('website/app/lib/github-callback.js'), /🔴|🟠|🔵/, 'the PR comment has no coloured-dot severity');
    for (const rel of ['website/app/playground/page.tsx', 'website/app/scan/preview/PreviewResults.tsx']) {
      const src = read(rel);
      assert.match(src, /require\("@\/app\/lib\/severity-map"\)/, `${rel} reads the severity map`);
      assert.doesNotMatch(src, /SEVERITY_STYLE|SEV_TERM/, `${rel} has no private severity table`);
    }
  });

  it('/playground runs the engine through the one dispatcher, on the free suite\'s files', () => {
    const src = read('website/app/api/playground/scan/stream/route.ts');
    assert.match(src, /runEngineForTier\(\{/);
    assert.doesNotMatch(src, /\brunTier\(/, '/playground must not run a second scanner');
    assert.match(src, /filter: freeSuite\.isFreeSuiteSource/);
    assert.match(src, /maxFiles: freeSuite\.FREE_SUITE_MAX_FILES/);
  });

  it('the free suite reads files by segment, not substring (Doctrine #5)', () => {
    assert.equal(freeSuite.isFreeSuiteSource('node_modules/x/index.js'), false);
    assert.equal(freeSuite.isFreeSuiteSource('dist/app.js'), false);
    assert.equal(freeSuite.isFreeSuiteSource('xdist/app.js'), true, '`dist/` must not exclude `xdist/`');
    assert.equal(freeSuite.isFreeSuiteSource('docs/my_node_modules_notes.md'), true);
    assert.equal(freeSuite.isFreeSuiteSource('.npmrc'), true);
    assert.equal(freeSuite.isFreeSuiteSource('image.png'), false);
  });
});
