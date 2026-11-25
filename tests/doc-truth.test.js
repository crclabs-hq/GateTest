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
 * Allow-lists (in scripts/ops/doc-truth.js) are shrink-only: today's real doc bugs are LISTED, not edited from here. A new
 * problem fails; a listed problem that has been fixed also fails until its entry is deleted.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dt = require('../scripts/ops/doc-truth');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// The docs each checker reads and the dated, shrink-only allow-lists have one home, scripts/ops/doc-truth.js,
// so the nightly audit (scripts/ops/docs-audit.js) and this file apply the same lists.
const { KNOWN_STALE, NOT_IN_THIS_TREE, CADENCE_DOCS, BIND_DOCS, citeKey } = dt;
const LISTS = [['KNOWN_STALE', KNOWN_STALE], ['NOT_IN_THIS_TREE', NOT_IN_THIS_TREE]];
const allowed = dt.allowedCitations();

const LIVING_PATHS = dt.livingPaths(ROOT);
const CITE_DOCS = dt.citeDocs(ROOT);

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

  it('control: a planted lie in the REAL doc is caught (every 3 hours -> every 4 hours)', () => {
    const real = read('docs/ops/off-github.md');
    const at = real.indexOf('every 3 hours');
    assert.ok(at > 0, 'the estate-probe row no longer says "every 3 hours": point this control at another claim');
    const lie = real.slice(0, at) + 'every 4 hours' + real.slice(at + 'every 3 hours'.length);
    const r = dt.cadenceProblems('off', lie, truth);
    assert.ok(r.problems.some((p) => p.claim === 'every 4 hours'), 'the planted cadence lie was not reported');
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
  // An address that is not the unit's, whatever the unit binds: every planted lie below is this one.
  const LIE_HOST = truth.unitHost === '10.9.9.9' ? '10.9.9.8' : '10.9.9.9';

  // A throwaway tree holding one extra shell default, so the scanner's positive control does not depend on what the real scripts happen to default.
  const fixtureTruth = ({ conflict = false } = {}) => {
    const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gt-bind-truth-'));
    for (const rel of ['infra/systemd/gatetest-web.service', 'scripts/deploy/tick.sh']) {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(tmp, rel));
    }
    fs.writeFileSync(path.join(tmp, 'scripts/deploy/fixture.sh'), `FIXTURE_WEB_HOST="\${FIXTURE_WEB_HOST:-${truth.unitHost}}"\n`);
    if (conflict) fs.writeFileSync(path.join(tmp, 'scripts/deploy/fixture.js'), `const b = env.GATETEST_TICK_BASE || 'http://${LIE_HOST}:3000';\n`);
    try { return dt.bindTruth(tmp); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  };

  it('the code agrees with itself: the web unit, tick.sh and every *_HOST script default bind one host', () => {
    assert.match(String(truth.unitHost), /^\d+\.\d+\.\d+\.\d+$/, 'no -H <ip> in the gatetest-web unit');
    assert.equal(truth.tickHost, truth.unitHost, 'tick.sh hits a different host than the unit binds');
    assert.ok(Object.keys(truth.defaults).length > 0, 'no *_HOST default was read from scripts/deploy');
    for (const [name, host] of Object.entries(truth.defaults)) assert.equal(host, truth.unitHost, `${name} default differs from the unit`);
  });

  it('positive control: the default scanner reads the drain scripts, a shell default and a conflict', () => {
    assert.equal(truth.defaults.GATETEST_TICK_BASE, truth.unitHost, 'tick.sh, queue-drain.js and deploy-drain.js default one host');
    assert.equal(fixtureTruth().defaults.FIXTURE_WEB_HOST, truth.unitHost);
    assert.match(fixtureTruth({ conflict: true }).defaults.GATETEST_TICK_BASE, /\|/, 'two different defaults for one name read as a conflict, never as the last one');
  });

  it('the unit binds loopback, never a public or interior address (the retired box 161 bound 10.0.1.1)', () => {
    assert.equal(truth.unitHost, '127.0.0.1');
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
    assert.equal(dt.bindProblems('d', say(`${LIE_HOST}:${truth.tickPort}`), truth).length, 1, 'a planted bind was not caught');
    assert.equal(dt.bindProblems('d', say(`${truth.unitHost}:${Number(truth.tickPort) + 7}`), truth).length, 1, 'a planted port was not caught');
  });

  it('control pair: a target ("bind 127.0.0.1 only") is not a claim; a wrapped line still is', () => {
    assert.deepEqual(dt.bindProblems('d', 'Target: bind 127.0.0.1 only. Never bind 0.0.0.0.', truth), []);
    const wrapped = `Today it binds the interior address\n\`${LIE_HOST}\``;
    assert.equal(dt.bindProblems('d', wrapped, truth).length, 1);
  });

  it('control pairs: "listens on", "bound to", an unbackticked "binds" and a -H flag are claims too (GT-P.5)', () => {
    const hp = `${truth.unitHost}:${truth.tickPort}`;
    const lie = `${LIE_HOST}:${truth.tickPort}`;
    const phrasings = {
      'listens on `ip:port`': (v) => `The site listens on \`${v}\` behind the gateway.`,
      'listening on `ip:port`': (v) => `It is listening on \`${v}\` today.`,
      'bound to ip:port': (v) => `The web unit is bound to ${v} on the box.`,
      'binds ip:port, unbackticked': (v) => `Today the service binds ${v} and nothing else.`,
      'a -H flag': (v) => `Start it with \`next start -H ${v.split(':')[0]}\` on the box.`,
    };
    for (const [name, say] of Object.entries(phrasings)) {
      assert.equal(dt.bindClaims(say(hp)).length, 1, `${name}: the true statement was not even extracted`);
      assert.deepEqual(dt.bindProblems('d', say(hp), truth), [], `${name}: the true address was reported`);
      assert.equal(dt.bindProblems('d', say(lie), truth).length, 1, `${name}: a planted address was not caught`);
    }
    // The port is compared when the phrasing carries one.
    assert.equal(dt.bindProblems('d', `Bound to ${truth.unitHost}:${Number(truth.tickPort) + 7}.`, truth).length, 1);
  });

  it('control pair: a rule or a target is not a claim (negated verb, "bind", "binding")', () => {
    for (const rule of [
      'The proxy must not be bound to 0.0.0.0 on this box.',
      'The service never listens on `0.0.0.0`.',
      'Never bind 0.0.0.0, never bind ports 80/443.',
      'Runtime: systemd service on shared bare metal, binding **127.0.0.1 only**.',
    ]) {
      assert.deepEqual(dt.bindClaims(rule), [], rule);
    }
    // ...and the claim beside a rule in the same text is still found.
    assert.equal(dt.bindClaims('Never bind 0.0.0.0. Today it binds 127.0.0.1:3000.').length, 1);
  });

  it('control pair: a documented *_HOST default must equal the script default', () => {
    const ft = fixtureTruth();
    const name = 'FIXTURE_WEB_HOST';
    const host = ft.defaults[name];
    assert.deepEqual(dt.bindProblems('d', `| \`${name}\` | \`${host}\` | the bind host |`, ft), []);
    assert.equal(dt.bindProblems('d', `| \`${name}\` | \`${LIE_HOST}\` | the bind host |`, ft).length, 1);
    // A documented default for a variable no script defaults is a finding, never silence.
    assert.equal(dt.bindProblems('d', `| \`NO_SUCH_HOST\` | \`${host}\` | x |`, ft).length, 1);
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

  it('control pair: a markdown link to a repo path is a citation; a broken one is caught (GT-P.5)', () => {
    const here = (doc, text) => dt.brokenCitations(doc, text, { root: ROOT, topLevel });
    const real = LIVING_PATHS[0];
    assert.deepEqual(here('CLAUDE.md', `See [the inventory](${real}).`), [], 'a link to a real path was reported');
    assert.deepEqual(here('CLAUDE.md', `![shot](${real} "a title") and [again](<${real}#section>)`), []);
    const bad = here('CLAUDE.md', 'See [the plan](docs/ops/no-such-doc-3c7e.md) and [more](docs/ops/no-such-dir-3c7e/).');
    assert.deepEqual(bad.map((b) => b.cited), ['docs/ops/no-such-doc-3c7e.md', 'docs/ops/no-such-dir-3c7e/']);
    assert.match(bad[0].message, /cites `docs\/ops\/no-such-doc-3c7e\.md`/);
    // A relative link resolves against the doc's own directory, as a renderer does.
    const sibling = path.posix.basename(real);
    assert.deepEqual(here(real, `[next to it](./${sibling}) and [up](../../CLAUDE.md)`), []);
    assert.deepEqual(here(real, '[gone](./no-such-sibling-3c7e.md)').map((b) => b.cited), ['./no-such-sibling-3c7e.md']);
    // A path cited both ways on one line is one citation.
    assert.equal(dt.citedPaths(`[\`${real}\`](${real})`, topLevel).length, 1);
  });

  it('control pair: URLs, anchors, mail, site routes, fenced links and paths that leave the repo are not citations', () => {
    const text = [
      '[site](https://gatetest.io/docs/x.md) [anchor](#how-it-works) [mail](mailto:support@gatetest.io)',
      '[route](/api/scan/fix) [up](../../../outside/x.md) [empty]() [ph](docs/releases/vX.Y.Z.md)',
      '```', '[in a fence](docs/ops/only-in-a-fence-4d2a.md)', '```',
    ].join('\n');
    assert.deepEqual(dt.brokenCitations('docs/ops/x.md', text, { root: ROOT, topLevel }), []);
  });

  it('control pair: a one-segment file name with a known extension is a citation (found by name, like a unit)', () => {
    const here = (text) => dt.brokenCitations('d', text, { root: ROOT, topLevel });
    assert.deepEqual(here('See `package.json`, `CLAUDE.md` and `deploy-on-box.sh`.'), [], 'a real root file or script was reported');
    assert.deepEqual(here('See `no-such-root-file-5e1b.json` and `NOPE_5E1B.md:12`.').map((b) => b.cited), ['no-such-root-file-5e1b.json', 'NOPE_5E1B.md:12']);
    // An extension alone, a dotted word and a domain are not file names.
    assert.deepEqual(here('The `.md` and `.js` extensions, `Next.js`, `gatetest.io`.'), []);
    assert.deepEqual(dt.citedPaths('`package.json`', topLevel).map((c) => c.path), ['package.json']);
  });

  it('control: a line-number suffix is stripped; a bare unit name is found by name, a template instance by its template', () => {
    const { brokenCitations } = dt;
    const here = (t) => brokenCitations('d', t, { root: ROOT, topLevel });
    assert.deepEqual(here(`\`${LIVING_PATHS[0]}:12\` and \`${LIVING_PATHS[0]}:3-9\``), []);
    assert.deepEqual(here('`gatetest-tick.timer`'), []);
    assert.deepEqual(here('`gatetest-scan-job@1.service`'), []);
    assert.deepEqual(here('`gatetest-web-no-such-unit.service`').map((b) => b.cited), ['gatetest-web-no-such-unit.service']);
  });
});

// Review of PR 7170: a correct statement about ANOTHER service on another port must stay quiet;
// the same port mismatch on a line that names the web service is still a finding.
describe('doc truth 2b: a line naming another service is not a bind claim about the web service', () => {
  const dt = require('../scripts/ops/doc-truth');
  const truth = dt.bindTruth();
  it('"Postgres listens on `127.0.0.1:5432`" and "Redis bound to 127.0.0.1:6379" stay quiet', () => {
    const text = 'PostgreSQL listens on `127.0.0.1:5432` on the box.\nRedis is bound to 127.0.0.1:6379 locally.\n';
    assert.deepEqual(dt.bindProblems('X.md', text, truth), []);
  });
  it('control: the web service named with a wrong port is still caught', () => {
    const text = `The gatetest-web service binds \`${truth.unitHost}:5432\` now.\n`;
    assert.equal(dt.bindProblems('X.md', text, truth).length, 1);
  });
  it('control: a wrong port with no service named is still caught', () => {
    const text = `It listens on \`${truth.unitHost}:5432\`.\n`;
    assert.equal(dt.bindProblems('X.md', text, truth).length, 1);
  });
  it('control: a wrong host on the web port is still caught with no service named', () => {
    const text = `It listens on \`127.0.0.1:${truth.tickPort}\`.\n`;
    assert.equal(dt.bindProblems('X.md', text, truth).length, truth.unitHost === '127.0.0.1' ? 0 : 1);
  });
});
