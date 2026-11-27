'use strict';

// =============================================================================
// The nightly docs audit (GT-P.5, Craig 2026-10-26, decision D-3)
// =============================================================================
// scripts/ops/docs-audit.js runs every doc-truth checker over the real tree and lists the
// living docs nobody has touched in 30 days; .gluecron/workflows/blocking-on-craig.yml runs it
// and `blocking-on-craig.js --sync-issue --append` puts the section in the one "Blocking on
// Craig" issue. Deterministic, no AI call.
//
// Doctrine #1: three states. A clean tree exits 0, a contradiction 1, anything that could not be
// checked 2 and says so. Doctrine #3: each state has a positive control, and the planted
// contradictions are put into a temp copy of the real docs, so a checker mutated to pass
// everything turns the planted-lie tests red.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const audit = require('../scripts/ops/docs-audit');
const dt = require('../scripts/ops/doc-truth');
const boc = require('../scripts/ops/blocking-on-craig');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ops', 'docs-audit.js');
const WORKFLOW = path.join(ROOT, '.gluecron', 'workflows', 'blocking-on-craig.yml');

const cli = (args, cwd = ROOT) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

const sec = (id, title, o = {}) => ({ id, title, checked: 0, unit: 'claim', findings: [], notChecked: [], ...o });

/* ------------------------------------------------------------------ renderAudit */

describe('renderAudit: clean, findings and not-checked results (pure)', () => {
  const clean = { date: '2026-10-27', sections: [sec('cadence', 'Cadences claimed in docs', { checked: 28 }), sec('stale', 'Stale living docs', { checked: 6, unit: 'doc' })] };
  const found = {
    date: '2026-10-27',
    sections: [
      sec('cadence', 'Cadences claimed in docs', { checked: 28 }),
      sec('bind', 'Bind address claimed in docs', { checked: 5, findings: ['CLAUDE.md:359 says the service binds 10.0.1.1:3000; the unit binds 127.0.0.1'] }),
      sec('stale', 'Stale living docs', { checked: 6, unit: 'doc', findings: ['docs/ops/x.md was last changed 2026-08-01, 87 days ago; the limit is 30'] }),
    ],
  };
  const unchecked = {
    date: '2026-10-27',
    sections: [sec('cadence', 'Cadences claimed in docs', { checked: 28 }), sec('cited-paths', 'Paths and links cited in docs', { notChecked: ['could not run: ENOENT'] })],
  };

  it('clean: the dated heading, a "Clean" verdict, every section named, exit 0', () => {
    const md = audit.renderAudit(clean);
    assert.match(md, /^## Docs audit \(2026-10-27\)\n/);
    assert.match(md, /\*\*Clean\*\*/);
    assert.match(md, /### Cadences claimed in docs: clean\n\nChecked 28 claims\./);
    assert.match(md, /Checked 6 docs\./);
    assert.doesNotMatch(md, /NOT CHECKED|finding/);
    assert.equal(audit.auditExit(clean), 0);
  });

  it('findings: each one listed under its checker, stale docs last, the count in the verdict, exit 1', () => {
    const md = audit.renderAudit(found);
    assert.match(md, /\*\*2 findings\*\* in 2 sections of 3\./);
    assert.match(md, /### Bind address claimed in docs: 1 finding\n\nChecked 5 claims\.\n\n- CLAUDE\.md:359 says the service binds 10\.0\.1\.1:3000/);
    assert.ok(md.indexOf('Bind address claimed') < md.indexOf('Stale living docs'), 'stale docs come after the checkers');
    assert.match(md, /### Stale living docs: 1 finding[\s\S]*- docs\/ops\/x\.md was last changed 2026-08-01/);
    assert.doesNotMatch(md, /\*\*Clean\*\*/);
    assert.equal(audit.auditExit(found), 1);
  });

  it('not checked: said in the verdict and in the section, never "Clean", exit 2', () => {
    const md = audit.renderAudit(unchecked);
    assert.match(md, /\*\*NOT CHECKED\*\* — 1 thing could not be judged/);
    assert.match(md, /### Paths and links cited in docs: NOT CHECKED\n\n- NOT CHECKED: could not run: ENOENT/);
    assert.doesNotMatch(md, /\*\*Clean\*\*/);
    assert.equal(audit.auditExit(unchecked), 2);
  });

  it('findings outrank not-checked (exit 1) and the not-checked line is still printed', () => {
    const both = { date: '2026-10-27', sections: [...found.sections, ...unchecked.sections.slice(1)] };
    assert.equal(audit.auditExit(both), 1);
    assert.match(audit.renderAudit(both), /2 findings\*\* in 2 sections of 4; 1 not checked/);
    assert.match(audit.renderAudit(both), /- NOT CHECKED: could not run: ENOENT/);
  });

  it('control: no sections at all is not a pass', () => {
    assert.equal(audit.auditExit({ date: '2026-10-27', sections: [] }), 2);
    assert.match(audit.renderAudit({ date: '2026-10-27', sections: [] }), /NOT CHECKED/);
    assert.equal(audit.auditExit(null), 2);
  });
});

/* ------------------------------------------------------------------ the real tree, end to end */

describe('the CLI on the real tree', () => {
  const FOUR = 'cadence,bind,cited-paths,retired-names';

  it('exits 0 on today\'s tree and prints the section (the four checkers; "stale" depends on git depth)', () => {
    const r = cli(['--today', '2026-10-27', '--only', FOUR]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^## Docs audit \(2026-10-27\)\n\n\*\*Clean\*\*/);
    for (const title of ['Cadences claimed in docs', 'Bind address claimed in docs', 'Paths and links cited in docs', 'Retired names in docs']) {
      assert.match(r.stdout, new RegExp(`### ${title}: clean\\n\\nChecked [1-9]`), `${title} checked nothing`);
    }
  });

  it('the full run exits 0, 1 or 2 and says which: stale docs are dated from git history, which a shallow checkout may not have', () => {
    const r = cli(['--today', '2026-10-27']);
    assert.ok([0, 1, 2].includes(r.code), `exit ${r.code}`);
    assert.match(r.stdout, /### Stale living docs \(no commit in 30 days\): /);
    if (r.code === 0) assert.match(r.stdout, /\*\*Clean\*\*/);
    else assert.doesNotMatch(r.stdout, /\*\*Clean\*\*/);
  });

  it('a bad flag, an unknown section or a bad date exits 2 and prints nothing to stdout', () => {
    for (const args of [['--nope'], ['--only', 'no-such-section'], ['--today', '2026-13-40']]) {
      const r = cli(args);
      assert.equal(r.code, 2, args.join(' '));
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /docs-audit:/);
    }
  });

  it('control: a tree the checkers cannot read is NOT CHECKED (exit 2), never clean', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-audit-empty-'));
    try {
      const r = cli(['--root', empty, '--only', 'cadence,bind,cited-paths']);
      assert.equal(r.code, 2, r.stdout);
      assert.equal((r.stdout.match(/: NOT CHECKED/g) || []).length, 3);
      assert.doesNotMatch(r.stdout, /\*\*Clean\*\*/);
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });
});

/* ------------------------------------------------------------------ planted contradictions in a temp copy */

const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' };
const git = (cwd, args, env = {}) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, ...env } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A git repo holding a copy of the docs and code the cadence and bind checkers read. */
function copyOfTree(into) {
  const files = new Set(['docs/LIVING-DOCS.json', ...dt.CADENCE_DOCS, ...dt.BIND_DOCS, ...dt.livingPaths(ROOT)]);
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(into, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(into, f));
  }
  for (const dir of ['.gluecron/workflows', 'scripts/deploy', 'infra/systemd']) fs.cpSync(path.join(ROOT, dir), path.join(into, dir), { recursive: true });
  git(into, ['init', '-q']);
  git(into, ['add', '-A']);
  git(into, ['commit', '-q', '-m', 'copy']);
}

describe('a planted contradiction in a temp copy of the real docs turns the audit red', () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-audit-plant-')); copyOfTree(tmp); });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const SECTIONS = 'cadence,bind,stale';
  const plant = (rel, from, to) => {
    const file = path.join(tmp, rel);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(from), `${rel} no longer contains ${JSON.stringify(from)}: point this control at another claim`);
    return { restore: () => fs.writeFileSync(file, text), apply: () => fs.writeFileSync(file, text.replace(from, to)) };
  };

  it('control: the untouched copy exits 0 (so the red below is the planted line, not the copy)', () => {
    const r = cli(['--root', tmp, '--only', SECTIONS]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\*\*Clean\*\*/);
  });

  it('planted bind address in CLAUDE.md: exit 1, the finding names the doc and the true address', () => {
    const p = plant('CLAUDE.md', 'binds `127.0.0.1:3000`', 'binds `10.0.1.1:3000`');
    p.apply();
    try {
      const r = cli(['--root', tmp, '--only', SECTIONS]);
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /### Bind address claimed in docs: 1 finding/);
      assert.match(r.stdout, /- CLAUDE\.md:\d+ says the service binds 10\.0\.1\.1:3000; the unit binds 127\.0\.0\.1/);
    } finally { p.restore(); }
  });

  it('planted "listens on" and "-H" phrasings are caught the same way (the widened checker)', () => {
    const p = plant('CLAUDE.md', 'binds `127.0.0.1:3000`', 'listens on `127.0.0.1:3000`, started with -H 10.0.1.1,');
    p.apply();
    try {
      const r = cli(['--root', tmp, '--only', 'bind']);
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /says the service binds 10\.0\.1\.1;/);
    } finally { p.restore(); }
  });

  it('planted cadence in off-github.md (every 3 hours -> every 4 hours): exit 1', () => {
    const p = plant('docs/ops/off-github.md', 'every 3 hours', 'every 4 hours');
    p.apply();
    try {
      const r = cli(['--root', tmp, '--only', SECTIONS]);
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /### Cadences claimed in docs: 1 finding/);
      assert.match(r.stdout, /says "every 4 hours" of estate-probe\.yml/);
    } finally { p.restore(); }
  });

  it('after the plant is restored the copy is clean again', () => {
    assert.equal(cli(['--root', tmp, '--only', SECTIONS]).code, 0);
  });
});

/* ------------------------------------------------------------------ stale living docs */

describe('stale living docs: dated from git history, three states', () => {
  let tmp;
  const day = (n) => new Date(Date.parse('2026-10-27T12:00:00Z') - n * 86400000).toISOString();
  const commit = (cwd, file, text, when) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', `touch ${file}`], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when });
  };
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-audit-stale-'));
    git(tmp, ['init', '-q']);
    const living = ['docs/old.md', 'docs/fresh.md', 'docs/edge.md'].map((p) => ({ path: p, covers: ['x/**'], why: 'test' }));
    commit(tmp, 'docs/LIVING-DOCS.json', JSON.stringify({ docs: living }), day(100));
    commit(tmp, 'docs/old.md', 'old', day(90));
    commit(tmp, 'docs/edge.md', 'edge', day(30));
    commit(tmp, 'docs/fresh.md', 'fresh', day(2));
  });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('a doc 90 days old is a finding; 30 days is not (the limit is "more than 30"); 2 days is not', () => {
    const s = audit.auditStale(tmp, '2026-10-27');
    assert.deepEqual(s.findings.map((f) => f.split(' ')[0]), ['docs/old.md']);
    assert.match(s.findings[0], /docs\/old\.md was last changed 2026-07-29, 90 days ago; the limit is 30/);
    assert.deepEqual(s.notChecked, []);
    assert.equal(s.checked, 3);
  });

  it('control: the same docs a month later are all stale, so the check is not just "nothing is old"', () => {
    const s = audit.auditStale(tmp, '2026-12-01');
    assert.deepEqual(s.findings.map((f) => f.split(' ')[0]), ['docs/old.md', 'docs/fresh.md', 'docs/edge.md']);
  });

  it('a doc listed in LIVING-DOCS.json that is not in the tree is a finding', () => {
    fs.rmSync(path.join(tmp, 'docs/fresh.md'));
    try {
      assert.ok(audit.auditStale(tmp, '2026-10-27').findings.includes('docs/fresh.md is listed in docs/LIVING-DOCS.json and is not in the tree'));
    } finally { fs.writeFileSync(path.join(tmp, 'docs/fresh.md'), 'fresh'); }
  });

  it('a doc git has no commit for is NOT CHECKED, not fresh', () => {
    const list = path.join(tmp, 'docs/LIVING-DOCS.json');
    const before = fs.readFileSync(list, 'utf8');
    fs.writeFileSync(list, JSON.stringify({ docs: [{ path: 'docs/untracked.md', covers: ['x/**'], why: 'test' }] }));
    fs.writeFileSync(path.join(tmp, 'docs/untracked.md'), 'never committed');
    try {
      const s = audit.auditStale(tmp, '2026-10-27');
      assert.deepEqual(s.findings, []);
      assert.ok(s.notChecked.some((n) => n.startsWith('docs/untracked.md: git has no commit')), s.notChecked.join('|'));
      assert.equal(audit.auditExit({ date: 'd', sections: [s] }), 2);
    } finally { fs.writeFileSync(list, before); fs.rmSync(path.join(tmp, 'docs/untracked.md')); }
  });

  it('a shallow clone never makes a doc look fresh: unknown age is NOT CHECKED, a boundary already past the limit is stale', () => {
    const shallow = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-audit-shallow-'));
    try {
      const url = `file://${tmp}`;
      assert.equal(spawnSync('git', ['clone', '-q', '--depth', '1', url, shallow], { encoding: 'utf8' }).status, 0);
      assert.equal(git(shallow, ['rev-parse', '--is-shallow-repository']), 'true');
      // Every doc's visible history is the boundary commit, which is only 2 days old: the real age is unknown.
      const unknown = audit.auditStale(shallow, '2026-10-27');
      assert.deepEqual(unknown.findings, [], 'a shallow clone reported a stale doc it could not date');
      assert.equal(unknown.notChecked.length, 3, unknown.notChecked.join('|'));
      assert.match(unknown.notChecked[0], /shallow-clone boundary/);
      assert.equal(audit.auditExit({ date: 'd', sections: [unknown] }), 2);
      // Months later even the boundary is past the limit, so each doc is certainly stale.
      const certain = audit.auditStale(shallow, '2027-03-01');
      assert.equal(certain.findings.length, 3);
      assert.match(certain.findings[0], /or earlier \(shallow clone\)/);
    } finally { fs.rmSync(shallow, { recursive: true, force: true }); }
  });
});

/* ------------------------------------------------------------------ the issue body */

describe('blocking-on-craig --sync-issue --append: the audit under the queue, three states', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-audit-issue-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const queue = {
    updated: '2026-10-27',
    items: [{ id: 'alpha-one', title: 'Alpha title', since: '2026-10-20', unblocks: 'u', step: 's', where: 'w', priority: 1, done: false }],
  };
  const SECTION = '## Docs audit (2026-10-27)\n\n**2 findings** in 1 section of 2.\n\n### Bind address claimed in docs: 2 findings\n\n- one\n- two\n\n_docs-audit.js exit code 1 (0 clean, 1 findings, 2 not checked)._\n';

  async function bodyOf(argv) {
    const file = path.join(dir, `q-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify(queue));
    let sent = null;
    const client = {
      ensureLabel: async () => {},
      upsertManagedIssue: async (o) => { sent = o; return { action: 'created', number: 1 }; },
      closeManagedIssue: async () => null,
    };
    const out = { stdout: '', stderr: '' };
    const io = { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } };
    const code = await boc.syncMain(['--sync-issue', '--file', file, '--today', '2026-10-27', ...argv], io, { client, env: { GITHUB_TOKEN: 'x' } });
    assert.equal(code, 0, out.stdout + out.stderr);
    return sent.body;
  }

  it('POSITIVE: the audit file\'s section lands below the queue and above the footer, exit code line included', async () => {
    const f = path.join(dir, 'docs-audit.md');
    fs.writeFileSync(f, SECTION);
    const body = await bodyOf(['--append', f]);
    assert.ok(body.startsWith(boc.ISSUE_MARKER));
    const [q, a, foot] = [body.indexOf('### Alpha title'), body.indexOf('## Docs audit (2026-10-27)'), body.indexOf('_Rendered by the Blocking on Craig workflow')];
    assert.ok(q > 0 && a > q && foot > a, `order queue ${q} < audit ${a} < footer ${foot}`);
    assert.match(body, /- two\n\n_docs-audit\.js exit code 1/);
    assert.doesNotMatch(body, /docs audit: not checked/);
  });

  it('CONTROL: without --append the body is the queue alone, as before', async () => {
    const body = await bodyOf([]);
    assert.doesNotMatch(body, /Docs audit|docs audit/);
    assert.equal(body, boc.issueBody(boc.render(queue, '2026-10-27'), ''));
  });

  it('NOT CHECKED: a missing audit file puts "docs audit: not checked" in the body, still exit 0 for the sync', async () => {
    const body = await bodyOf(['--append', path.join(dir, 'no-such-docs-audit.md')]);
    assert.match(body, /## Docs audit\n\n\*\*docs audit: not checked\*\* — no-such-docs-audit\.md could not be read \(ENOENT\)/);
    assert.ok(body.indexOf('docs audit: not checked') > body.indexOf('### Alpha title'));
  });

  it('NOT CHECKED: an empty file, or one with no audit section (a crashed audit), is not a pass either', () => {
    for (const text of ['', '\n_docs-audit.js exit code 2 (0 clean, 1 findings, 2 not checked)._\n', 'Error: Cannot find module\n']) {
      const f = path.join(dir, 'docs-audit-bad.md');
      fs.writeFileSync(f, text);
      assert.match(boc.auditSection(f), /docs audit: not checked\*\* — docs-audit-bad\.md holds no "Docs audit" section/, JSON.stringify(text));
    }
  });

  it('only the section is taken: text before the heading is dropped, an overlong section is truncated with a pointer', () => {
    const f = path.join(dir, 'docs-audit-long.md');
    fs.writeFileSync(f, `noise from the runner\n${SECTION}`);
    assert.equal(boc.auditSection(f), SECTION.trim());
    fs.writeFileSync(f, `${SECTION}${'- a finding line\n'.repeat(2000)}`);
    const cut = boc.auditSection(f);
    assert.ok(cut.length < 12400, `${cut.length} characters`);
    assert.match(cut, /_Truncated: \d+ more characters\. Run `node scripts\/ops\/docs-audit\.js`/);
    assert.ok(cut.startsWith('## Docs audit (2026-10-27)'));
  });

  it('--append with no file name is a usage error (exit 2), not a silent skip', async () => {
    const out = { stdout: '', stderr: '' };
    const io = { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } };
    assert.equal(await boc.syncMain(['--sync-issue', '--append'], io, { client: {}, env: {} }), 2);
    assert.match(out.stderr, /unknown argument "--append"/);
  });
});

/* ------------------------------------------------------------------ the workflow */

describe('.gluecron/workflows/blocking-on-craig.yml runs the audit without a new schedule', () => {
  const real = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
  const yaml = (text) => require(path.join(ROOT, 'node_modules', 'js-yaml')).load(text);

  /** Rules as predicates over the workflow text; each returns the problems it finds. */
  function violations(text) {
    const found = [];
    const doc = yaml(text);
    const steps = doc.jobs.sync.steps;
    const names = steps.map((s) => s.name);
    const at = (re) => names.findIndex((n) => re.test(n));
    const [audit_, sync, verdict] = [at(/^Docs audit \(/), at(/^Create, update or close/), at(/^Docs audit verdict/)];
    if (audit_ < 0 || sync < 0 || verdict < 0) return [`steps are ${JSON.stringify(names)}`];
    if (!(audit_ < sync && sync < verdict)) found.push('order must be audit, sync, verdict');
    const run = (i) => steps[i].run || '';
    if (!/node scripts\/ops\/docs-audit\.js > docs-audit\.md \|\| rc=\$\?/.test(run(audit_))) found.push('the audit is not run with its failure captured (|| rc=$?)');
    if (!/exit code %s/.test(run(audit_)) || !/>> docs-audit\.md/.test(run(audit_))) found.push('the audit exit code is not written into the section');
    if (!/echo "\$rc" > docs-audit\.exit/.test(run(audit_))) found.push('the audit exit code is not saved for the verdict');
    if (!/blocking-on-craig\.js --sync-issue --append docs-audit\.md/.test(run(sync))) found.push('the sync does not append the audit');
    if (steps[verdict].if !== 'always()' || !/\[ "\$rc" = "0" \]/.test(run(verdict))) found.push('the verdict step is not always() and red on a non-zero audit');
    if (/continue-on-error/.test(text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'))) found.push('continue-on-error would hide a red step');
    // The deepening fetch uses the job token; without contents: read the server says
    // "Repository not found" and every living doc reads NOT CHECKED (run 636f55f2).
    if (/--unshallow/.test(run(audit_)) && !/^(read|write)$/.test(String((doc.permissions || {}).contents))) found.push('the job token cannot read the repo (permissions has no contents: read), so the unshallow fetch fails');
    // The job installs nothing; the cadence checker needs js-yaml (run 4c699da0: "Cannot find module").
    const a = run(audit_);
    const deps = (a.match(/^\s*DEPS="([^"]+)"$/m) || [])[1];
    if (!deps || !a.includes('node scripts/ops/docs-audit-deps.js "$DEPS" js-yaml') || !/\(cd "\$DEPS" && npm ci [^)]*--ignore-scripts/.test(a) || !a.includes('export NODE_PATH="$DEPS/node_modules"')) found.push('the audit step does not provide js-yaml (lockfile hashes via npm ci, scripts off, the same prefix on NODE_PATH)');
    if (/npm install/.test(a)) found.push('npm install does not check package-lock.json hashes; use npm ci in the prefix');
    const fetchAt = a.indexOf('--unshallow');
    const unsetAt = a.search(/unset GITHUB_TOKEN GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0/);
    if (unsetAt < fetchAt || unsetAt > a.indexOf('docs-audit-deps.js')) found.push('the token is not unset between the fetch and the install');
    const crons = (doc.on.schedule || []).map((s) => s.cron);
    if (JSON.stringify(crons) !== JSON.stringify(['0 7 * * *'])) found.push(`schedule is ${JSON.stringify(crons)}: the audit reuses the one daily run`);
    return found;
  }

  it('has no violation', () => {
    assert.deepEqual(violations(real), []);
  });

  it('reuses the one existing schedule, and that schedule is daily (the audit is "nightly" only if it runs at least once a day)', () => {
    const c = dt.cronCadence(yaml(real).on.schedule[0].cron);
    assert.ok(c.everyDay && c.fires.length === 1, 'blocking-on-craig is no longer a once-a-day schedule');
  });

  it('control: each rule fires on the real wrong line', () => {
    assert.ok(violations(real.replace(' > docs-audit.md || rc=$?', ' > docs-audit.md')).some((v) => /failure captured/.test(v)));
    assert.ok(violations(real.replace('--sync-issue --append docs-audit.md', '--sync-issue')).some((v) => /does not append/.test(v)));
    assert.ok(violations(real.replace('        if: always()\n', '')).some((v) => /verdict step/.test(v)));
    assert.ok(violations(real.replace('    runs-on: self\n', '    runs-on: self\n    continue-on-error: true\n')).some((v) => /continue-on-error/.test(v)));
    assert.ok(violations(real.replace("cron: '0 7 * * *'", "cron: '0 7 * * *'\n    - cron: '30 19 * * *'")).some((v) => /schedule is/.test(v)));
    assert.ok(violations(real.replace('Docs audit verdict', 'Docs audit renamed')).some((v) => /steps are/.test(v)));
    assert.ok(violations(real.replace('  contents: read\n', '')).some((v) => /contents: read/.test(v)));
    assert.ok(violations(real.replace(' --ignore-scripts', '')).some((v) => /provide js-yaml/.test(v)));
    assert.ok(violations(real.replace('export NODE_PATH="$DEPS/node_modules"', 'export NODE_PATH="/elsewhere/node_modules"')).some((v) => /provide js-yaml/.test(v)));
    assert.ok(violations(real.replace('npm ci --silent', 'npm install --silent')).some((v) => /npm install does not check/.test(v)));
    assert.ok(violations(real.replace('          unset GITHUB_TOKEN GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0\n', '')).some((v) => /not unset/.test(v)));
  });

  it('the audit step is given only the token it needs to deepen a shallow checkout, and no other step gets a secret it does not use', () => {
    const steps = yaml(real).jobs.sync.steps;
    for (const s of steps) {
      if (/^Validate|verdict/.test(s.name)) assert.equal(s.env, undefined, `${s.name} receives env it does not need`);
    }
  });
});
