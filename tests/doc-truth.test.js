'use strict';

/**
 * Doc truth (GT-P.2 part 2, decision D-7): a living doc may not contradict the code it describes.
 *
 * Four checks; the checkers live in scripts/ops/doc-truth.js (one definition, so the nightly docs
 * audit GT-P.5 runs the same code). Expected values are READ from the code each time (workflow
 * `on.schedule`, systemd units, deploy scripts, the tree), never typed here (Doctrine #7).
 *   1. cadence       a doc's "every N min" / "nightly at HH:MM UTC" matches the named workflow or timer
 *   2. bind address  a doc's "binds `host:port`" matches the web unit and tick.sh
 *   3. cited paths   a backticked repo path in a living doc is in the tree
 *   4. retired names the retired list also covers CLAUDE.md, the doctrine docs, agents and pins:
 *                    tests/retired-names.test.js (same shrink-only rule)
 *
 * Every check has a planted-contradiction control (Doctrine #3): the same checker run on text with
 * the lie in it must report it, and the true text beside it must stay quiet. The controls plant
 * their lies from the generated truth, so they cannot rot into typed numbers.
 *
 * Allow-lists are shrink-only: today's real doc bugs are LISTED, not edited from here. A new
 * problem fails; a listed problem that has been fixed also fails until its entry is deleted.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dt = require('../scripts/ops/doc-truth');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* Dated 2026-10-26. Real doc bugs found when the check first ran: for the owner to fix, then delete the entry. */
const KNOWN_STALE = [
  { doc: 'CLAUDE.md', cited: 'website/app/scans/page.tsx', lines: [89, 835], reason: 'the page was deleted in #810; the Sync Rule text still names it as the dated-evidence exclusion' },
  { doc: 'CLAUDE.md', cited: 'gatetest-web.service', lines: [360], reason: 'the repo ships the template scripts/deploy/systemd/gatetest-web@.service; no unit of this name exists in the tree' },
  { doc: 'docs/deploy/PULL-DEPLOY.md', cited: 'app/lib/engine-build.js', lines: [568], reason: 'the file is website/app/lib/engine-build.js; the citation is relative to website/' },
];

/* Dated 2026-10-26. Not stale, not checkable here: another repo's file, a file the reader is told to create, a deleted file named as history, an illustration. */
const NOT_IN_THIS_TREE = [
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/workflow-token.ts:437', lines: [52], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md:264', lines: [52], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/run-timeouts.ts:29', lines: [53], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md:77', lines: [54, 152], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/local-composite-actions.ts:99', lines: [54, 152], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/__tests__/actions-runtime-compat.test.ts', lines: [55], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md', lines: [56, 128], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/repo-tokens.ts', lines: [57], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/uses-dispatch.ts:20', lines: [64, 152], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/workflow-dag.ts:41', lines: [71], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/push-workflow-sync.ts:285', lines: [72], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'scripts/run.sh', lines: [79], reason: 'the thin action in the Gluecron mirror repo' },
  { doc: 'docs/ops/off-github.md', cited: 'medic-heartbeat.yml', lines: [127], reason: 'a deleted workflow, named as history' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md:69', lines: [151], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/handoff/2026-10-14-gluecron-overnight.md:45', lines: [153], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/workflow-run-webhook.ts', lines: [153], reason: 'other repo (Gluecron)' },
  { doc: 'docs/deploy/PULL-DEPLOY.md', cited: 'src/lib/deploy-token-api.ts', lines: [108], reason: 'other repo (Gluecron)' },
  { doc: 'docs/deploy/PULL-DEPLOY.md', cited: 'gatetest-web.service', lines: [315], reason: 'the legacy single unit on the box, named as what is being migrated from' },
  { doc: 'docs/deploy/PULL-DEPLOY.md', cited: 'scripts/deploy/RECOVER_REQUEST', lines: [606], reason: 'a file the operator is told to commit to request a recovery' },
  { doc: 'integrations/marketplace/listing.md', cited: 'docs/GITHUB-MARKETPLACE-LISTING.md', lines: [4], reason: 'a deleted draft, named as history' },
  { doc: 'integrations/marketplace/listing.md', cited: 'docs/marketplace-listing.md', lines: [5], reason: 'a deleted draft, named as history' },
  { doc: 'integrations/marketplace/listing.md', cited: 'docs/marketplace/listing-draft.md', lines: [5], reason: 'a deleted draft, named as history' },
  { doc: 'docs/ops/WORK-CLAIMS.md', cited: 'src/lib/agent-multiplayer.ts', lines: [21], reason: 'other repo (Gluecron)' },
  { doc: 'CLAUDE.md', cited: 'docs/BUILD_BIBLE.md', lines: [384], reason: 'other repo (Vapron)' },
  { doc: 'CLAUDE.md', cited: 'src/hooks/post-receive.ts', lines: [385], reason: 'other repo (Gluecron.com)' },
  { doc: 'CLAUDE.md', cited: '.github/workflows/gatetest-gate.yml', lines: [407], reason: 'what the installer writes into a PROTECTED repo' },
  { doc: 'docs/DOCTRINE.md', cited: 'src/index.html', lines: [91], reason: 'an illustration of a substring false match' },
  { doc: 'docs/DOCTRINE.md', cited: 'src/latest/', lines: [106], reason: 'an illustration of a substring false match' },
];

const LISTS = [['KNOWN_STALE', KNOWN_STALE], ['NOT_IN_THIS_TREE', NOT_IN_THIS_TREE]];
const allowed = LISTS.flatMap(([, list]) => list).map((e) => ({ key: `${e.doc}|${e.cited}`, count: e.lines.length }));
const citeKey = (c) => `${c.doc}|${c.cited}`;

const LIVING_PATHS = JSON.parse(read('docs/LIVING-DOCS.json')).docs.map((d) => d.path);
const CITE_DOCS = [...new Set([...LIVING_PATHS, 'CLAUDE.md', 'docs/DOCTRINE.md', 'docs/ENGINEERING_STANDARD.md'])];
const CADENCE_DOCS = ['docs/ops/off-github.md', 'CLAUDE.md'];
const BIND_DOCS = ['CLAUDE.md', 'docs/ops/TALLRIG-ONBOARDING-MANIFEST.md', 'docs/deploy/PULL-DEPLOY.md'];

/* ------------------------------------------------------------------ 1. workflow cadences */

describe('doc truth 1: cadences claimed in docs match on.schedule / the systemd timers', () => {
  const truth = dt.cadenceTruth(ROOT);
  const workflows = [...truth].filter(([n, t]) => n.endsWith('.yml') && t.crons.length);
  const timers = [...truth].filter(([, t]) => t.timerMin);
  const row = (name, phrase) => `| \`${name}\` | **moved** | \`.gluecron/workflows/${name}\` | — | ${phrase}`;
  const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')} UTC`;
  const unfired = (fires) => { let m = (fires[0] + 1) % 1440; while (fires.includes(m)) m = (m + 1) % 1440; return m; };

  it('the truth is read from the tree: workflows with a schedule, one without, and timers', () => {
    assert.ok(workflows.length > 0, 'no .gluecron workflow has an on.schedule: the reader is broken');
    assert.ok([...truth].some(([n, t]) => n.endsWith('.yml') && !t.crons.length), 'no workflow without a schedule to test against');
    assert.ok(timers.length > 0, 'no systemd timer with OnUnitActiveSec was read');
  });

  for (const doc of CADENCE_DOCS) {
    it(`${doc}: every cadence claim about a workflow or timer is backed by it`, () => {
      const r = dt.cadenceProblems(doc, read(doc), truth);
      assert.deepEqual(r.problems.map((p) => p.message), []);
      assert.ok(r.checked > 0, `${doc}: no cadence claim was checked (the extractor found nothing to compare)`);
    });
  }

  it('positive control: the claims the docs really make are found and bound to the right file', () => {
    const off = dt.cadenceProblems('off', read('docs/ops/off-github.md'), truth);
    for (const must of ['estate-probe.yml', 'e2e.yml', 'precision.yml', 'trainer-nightly.yml', 'flywheel-train.yml']) {
      assert.ok(off.subjects.includes(must), `no cadence claim was bound to ${must}`);
    }
    const bible = dt.cadenceProblems('bible', read('CLAUDE.md'), truth);
    for (const must of ['precision.yml', 'gatetest-tick.timer', 'gatetest-watches.timer']) {
      assert.ok(bible.subjects.includes(must), `no cadence claim was bound to ${must}`);
    }
  });

  it('control pair, per scheduled workflow: the true time passes, an unscheduled minute is caught', () => {
    for (const [name, t] of workflows) {
      const fires = t.crons[0].fires;
      const ok = dt.cadenceProblems('d', row(name, `Runs at ${hhmm(fires[0])}.`), truth);
      assert.equal(ok.checked, 1, `${name}: the true claim was not even checked`);
      assert.deepEqual(ok.problems, [], name);
      const lie = dt.cadenceProblems('d', row(name, `Runs at ${hhmm(unfired(fires))}.`), truth);
      assert.equal(lie.problems.length, 1, `${name}: a planted wrong time was not caught`);
      assert.equal(lie.problems[0].subject, name);
    }
  });

  it('control pair, per even interval: "every N min" passes, "every N+1 min" is caught', () => {
    const even = [...workflows.filter(([, t]) => t.crons.some((c) => c.intervalMin && c.intervalMin < 1440)).map(([n, t]) => [n, t.crons.find((c) => c.intervalMin).intervalMin]),
      ...timers.map(([n, t]) => [n, t.timerMin])];
    assert.ok(even.length > 0);
    for (const [name, n] of even) {
      const prefix = name.endsWith('.timer') ? 'scripts/deploy/systemd/' : '.gluecron/workflows/';
      const say = (k) => `The box runs \`${prefix}${name}\`, every ${k} min, as its driver.`;
      assert.deepEqual(dt.cadenceProblems('d', say(n), truth).problems, [], `${name} every ${n}`);
      assert.equal(dt.cadenceProblems('d', say(n + 1), truth).problems.length, 1, `${name} every ${n + 1} was not caught`);
    }
  });

  it('control: a cadence claimed for a workflow with no on.schedule is caught', () => {
    const [name] = [...truth].find(([n, t]) => n.endsWith('.yml') && !t.crons.length);
    const r = dt.cadenceProblems('d', row(name, 'Runs nightly.'), truth);
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0].message, /no schedule/);
  });

  it('control: a planted lie in the REAL doc is caught (every 30 min -> every 31 min)', () => {
    const real = read('docs/ops/off-github.md');
    const at = real.indexOf('every 30 min');
    assert.ok(at > 0, 'the estate-probe row no longer says "every 30 min": point this control at another claim');
    const lie = real.slice(0, at) + 'every 31 min' + real.slice(at + 'every 30 min'.length);
    const r = dt.cadenceProblems('off', lie, truth);
    assert.ok(r.problems.some((p) => p.claim === 'every 31 min'), 'the planted cadence lie was not reported');
  });

  it('control: history wording and a removal are not claims (a removed schedule is not a contradiction)', () => {
    const name = [...truth].find(([n, t]) => n.endsWith('.yml') && !t.crons.length)[0];
    for (const phrase of ['The weekly schedule is removed.', 'It ran hourly until 2026-10-26.']) {
      const r = dt.cadenceProblems('d', row(name, phrase), truth);
      assert.deepEqual(r.problems, [], phrase);
      assert.ok(r.skipped > 0, `${phrase}: not reported as skipped`);
    }
  });

  it('cron parsing: a list, a step and a weekday mean what cron means', () => {
    assert.equal(dt.cronCadence('11,41 * * * *').intervalMin, 30);
    assert.equal(dt.cronCadence('*/5 * * * *').intervalMin, 5);
    assert.deepEqual(dt.cronCadence('2 6 * * *').fires, [6 * 60 + 2]);
    assert.ok(dt.cronCadence('0 8 * * 1').weekdays.has(1));
    assert.equal(dt.cronCadence('0 8 * * 1').everyDay, false);
    assert.equal(dt.cronCadence('not a cron'), null);
  });
});

/* ------------------------------------------------------------------ 2. bind address */

describe('doc truth 2: the bind address docs state is the one the code uses', () => {
  const truth = dt.bindTruth(ROOT);

  it('the code agrees with itself: the web unit, tick.sh and every *_HOST script default bind one host', () => {
    assert.match(String(truth.unitHost), /^\d+\.\d+\.\d+\.\d+$/, 'no -H <ip> in the gatetest-web unit');
    assert.equal(truth.tickHost, truth.unitHost, 'tick.sh hits a different host than the unit binds');
    assert.ok(Object.keys(truth.defaults).length > 0, 'no *_HOST default was read from scripts/deploy');
    for (const [name, host] of Object.entries(truth.defaults)) assert.equal(host, truth.unitHost, `${name} default differs from the unit`);
  });

  for (const doc of BIND_DOCS) {
    it(`${doc}: every "binds \`host:port\`" and *_HOST default it states matches the code`, () => {
      assert.deepEqual(dt.bindProblems(doc, read(doc), truth).map((p) => p.message), []);
    });
  }

  it('positive control: the docs really do state the bind address, so the check has something to compare', () => {
    const claims = BIND_DOCS.flatMap((d) => dt.bindClaims(read(d)).map((c) => ({ ...c, d })));
    assert.ok(claims.some((c) => c.d === 'CLAUDE.md'), 'CLAUDE.md states no bind address');
    assert.ok(claims.length >= BIND_DOCS.length - 1, 'fewer bind statements than docs: the extractor is missing phrasings');
    assert.ok(BIND_DOCS.flatMap((d) => dt.bindDefaultClaims(read(d))).length > 0, 'no documented *_HOST default was found');
  });

  it('control pair: the true address passes; a planted address or port is caught', () => {
    const say = (hp) => `Public site on the app port (currently binds \`${hp}\`).`;
    assert.deepEqual(dt.bindProblems('d', say(`${truth.unitHost}:${truth.tickPort}`), truth), []);
    assert.deepEqual(dt.bindProblems('d', say(truth.unitHost), truth), []);
    assert.equal(dt.bindProblems('d', say(`127.0.0.1:${truth.tickPort}`), truth).length, 1, 'a planted loopback bind was not caught');
    assert.equal(dt.bindProblems('d', say(`${truth.unitHost}:${Number(truth.tickPort) + 7}`), truth).length, 1, 'a planted port was not caught');
  });

  it('control pair: a target ("bind 127.0.0.1 only") is not a claim; a wrapped line still is', () => {
    assert.deepEqual(dt.bindProblems('d', 'Target: bind 127.0.0.1 only. Never bind 0.0.0.0.', truth), []);
    const wrapped = `Today it binds the interior address\n\`127.0.0.1\``;
    assert.equal(dt.bindProblems('d', wrapped, truth).length, 1);
  });

  it('control pair: a documented *_HOST default must equal the script default', () => {
    const [name, host] = Object.entries(truth.defaults)[0];
    assert.deepEqual(dt.bindProblems('d', `| \`${name}\` | \`${host}\` | the bind host |`, truth), []);
    assert.equal(dt.bindProblems('d', `| \`${name}\` | \`127.0.0.1\` | the bind host |`, truth).length, 1);
  });
});

/* ------------------------------------------------------------------ 3. cited paths */

describe('doc truth 3: every backticked repo path in a living doc is in the tree', () => {
  const topLevel = dt.topLevelNames(ROOT);
  const broken = CITE_DOCS.flatMap((doc) => dt.brokenCitations(doc, read(doc), { root: ROOT, topLevel }));

  it('every doc is scanned and cites paths (a scan that finds nothing proves nothing)', () => {
    for (const doc of CITE_DOCS) {
      const n = dt.citedPaths(read(doc), topLevel).length;
      if (doc !== 'docs/ops/WORK-CLAIMS.md') assert.ok(n > 0, `${doc}: no path citation found`);
    }
    assert.ok(CITE_DOCS.length >= LIVING_PATHS.length + 3 - 1);
  });

  it('no citation is broken beyond the dated KNOWN_STALE / NOT_IN_THIS_TREE lists', () => {
    const { unlisted } = dt.diffAllowList(broken.map(citeKey), allowed);
    const report = broken.filter((b) => unlisted.some((u) => u.startsWith(`${citeKey(b)} (`))).map((b) => b.message);
    assert.deepEqual(report, [], 'A living doc cites a path that is not in the tree. Fix the citation (or, if it names another repo or a file the reader creates, add it to NOT_IN_THIS_TREE with the reason).');
  });

  it('the lists only shrink: every entry is still a broken citation (fixed a doc? delete its entry)', () => {
    assert.deepEqual(dt.diffAllowList(broken.map(citeKey), allowed).stale, []);
  });

  it('the lists are well formed: a doc, a citation, the lines, a reason; no entry in both', () => {
    const seen = new Set();
    for (const [label, list] of LISTS) {
      for (const e of list) {
        assert.ok(CITE_DOCS.includes(e.doc), `${label}: ${e.doc} is not a scanned doc`);
        assert.ok(e.lines.length > 0 && e.reason.length > 10, `${label}: ${e.cited} needs lines and a reason`);
        assert.ok(!seen.has(citeKey(e)), `${citeKey(e)} is listed twice`);
        seen.add(citeKey(e));
      }
    }
  });

  it('control pair: a planted broken citation is caught; a real one beside it is not', () => {
    const real = LIVING_PATHS[0];
    const text = `See \`${real}\` and \`docs/ops/this-doc-does-not-exist-9f3a.md:12\` for the rest.`;
    const r = dt.brokenCitations('d', text, { root: ROOT, topLevel });
    assert.deepEqual(r.map((b) => b.cited), ['docs/ops/this-doc-does-not-exist-9f3a.md:12']);
    assert.equal(r[0].line, 1);
  });

  it('control: a planted broken citation in the REAL CLAUDE.md is caught and a new one is not allowed', () => {
    const lie = `${read('CLAUDE.md')}\nSee \`scripts/ops/no-such-script-4c1d.js\`.\n`;
    const found = dt.brokenCitations('CLAUDE.md', lie, { root: ROOT, topLevel }).map(citeKey);
    assert.ok(found.includes('CLAUDE.md|scripts/ops/no-such-script-4c1d.js'));
    assert.deepEqual(dt.diffAllowList(found, allowed).unlisted, ['CLAUDE.md|scripts/ops/no-such-script-4c1d.js (x1)']);
  });

  it('control: examples, URLs, globs, placeholders, fenced code and build output are not citations', () => {
    const text = [
      'A URL `https://example.com/a/b.js`, a glob `src/**/x.js`, a placeholder `docs/releases/vX.Y.Z.md`,',
      'a route `/api/scan/fix`, a home path `~/.gatetest/x.json`, an npm scope `@gatetest/cli`,',
      'a build dir `website/.next/BUILD_ID`, a package `node_modules/.bin/tsc`, a repo slug `ccantynz/gatetest`.',
      '```', 'cat `docs/in-a-fence-only-71aa.md`', '```',
    ].join('\n');
    assert.deepEqual(dt.brokenCitations('d', text, { root: ROOT, topLevel }), []);
  });

  it('control: a line-number suffix is stripped; a bare unit name is found by name, a template instance by its template', () => {
    const { brokenCitations } = dt;
    const here = (t) => brokenCitations('d', t, { root: ROOT, topLevel });
    assert.deepEqual(here(`\`${LIVING_PATHS[0]}:12\` and \`${LIVING_PATHS[0]}:3-9\``), []);
    assert.deepEqual(here('`gatetest-tick.timer`'), []);
    assert.deepEqual(here('`gatetest-web@3000.service`'), []);
    assert.deepEqual(here('`gatetest-web-no-such-unit.service`').map((b) => b.cited), ['gatetest-web-no-such-unit.service']);
  });
});
