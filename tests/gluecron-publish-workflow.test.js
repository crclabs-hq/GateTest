'use strict';

// =============================================================================
// .gluecron/workflows/publish.yml — npm releases from a Gluecron tag push.
// =============================================================================
// 2026-10-16: npm releases had no working path. .github/workflows/publish.yml
// publishes through npm's OIDC trusted publishing, which npm accepts only from
// GitHub Actions / GitLab CI, and GitHub Actions has allocated no runners to
// this repo since 2026-10-08 (docs/ops/off-github.md). This file pins the
// Gluecron port's contract, each against the way it would silently go wrong
// on Gluecron's runner (facts: the tag-glob rule in docs/ops/off-github.md
// "What changed on Gluecron since 2026-10-11"; the step-level-env rule in
// Gluecron src/lib/workflow-runner.ts `declaredStepEnv` and
// src/lib/workflow-secrets.ts; the ref glob in workflow-dag.ts):
//   - it fires on a tag push only, with a pattern Gluecron's ref glob can
//     actually match (no `[0-9]+` classes — they are escaped literally there);
//   - the npm secret appears ONLY in a step's own `env:` (job/workflow env is
//     dropped by Gluecron, and a secret in `run:` text lands in argv/logs);
//   - no `--provenance` (npm rejects it outside GitHub/GitLab OIDC);
//   - the publish.yml pre-publish checks run before anything publishes;
//   - a post-publish smoke follows each publish;
//   - a manual run is a dry run unless told otherwise.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const REL = '.gluecron/workflows/publish.yml';

function yamlLib() {
  // js-yaml ships transitively with eslint (root package-lock), as in
  // tests/bot-pr-required-ci.test.js.
  try {
    return require(path.join(ROOT, 'node_modules', 'js-yaml'));
  } catch {
    return require('js-yaml');
  }
}

const raw = fs.readFileSync(path.join(ROOT, REL), 'utf8');
const wf = yamlLib().load(raw);
const jobs = Object.values(wf.jobs || {});
const steps = jobs.flatMap((j) => j.steps || []);
const runOf = (s) => (typeof s.run === 'string' ? s.run : '');
const indexOfRun = (re) => steps.findIndex((s) => re.test(runOf(s)));

/**
 * Gluecron's ref glob (src/lib/workflow-dag.ts refGlobMatch, checked
 * 2026-10-16): `**` crosses segments, `*` stays in one, `?` is one
 * character; every other character — `[`, `]`, `+` included — is literal.
 */
function gluecronGlob(pattern, name) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if (/[.+^${}()|[\]\\]/.test(ch)) re += `\\${ch}`;
    else re += ch;
  }
  return new RegExp(`${re}$`).test(name);
}

describe('trigger — a release tag push, or a manual dry run', () => {
  it('fires on tag pushes only, never on a branch push', () => {
    const push = wf.on && wf.on.push;
    assert.ok(push && Array.isArray(push.tags) && push.tags.length > 0, 'on.push.tags');
    assert.equal(push.branches, undefined, 'a branches filter would fire on branch pushes');
  });

  it('its tag pattern matches release tags under Gluecron\'s glob, which has no character classes', () => {
    for (const tag of ['v1.62.0', 'v1.63.0-rc.1']) {
      assert.ok(wf.on.push.tags.some((p) => gluecronGlob(p, tag)), `${tag} would never fire the workflow`);
    }
    // The GitHub file's pattern, as a control: it is dead on Gluecron.
    assert.equal(gluecronGlob('v[0-9]+.[0-9]+.[0-9]+', 'v1.62.0'), false);
  });

  it('a manual run defaults to a dry run', () => {
    const input = wf.on.workflow_dispatch && wf.on.workflow_dispatch.inputs && wf.on.workflow_dispatch.inputs.dry_run;
    assert.ok(input, 'workflow_dispatch input dry_run');
    assert.equal(input.type, 'boolean');
    assert.equal(input.default, true);
  });
});

describe('the npm token — step env only, never in run text', () => {
  it('no workflow- or job-level env names a secret', () => {
    assert.ok(!JSON.stringify(wf.env || {}).includes('secrets.'), 'workflow env');
    for (const j of jobs) assert.ok(!JSON.stringify(j.env || {}).includes('secrets.'), 'job env');
  });

  it('no run: script names a secret', () => {
    for (const s of steps) assert.ok(!runOf(s).includes('secrets.'), `step "${s.name}" names a secret in run:`);
  });

  it('every secret reference in the file is a step env value, and only NPM_TOKEN is used', () => {
    const code = raw.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    const refs = code.match(/\$\{\{\s*secrets\.[A-Z0-9_]+\s*\}\}/g) || [];
    const inStepEnv = steps.flatMap((s) => Object.values(s.env || {})).filter((v) => /secrets\./.test(String(v)));
    assert.ok(refs.length > 0, 'the publish steps must receive NPM_TOKEN');
    assert.equal(refs.length, inStepEnv.length, 'a secret reference outside a step env');
    for (const v of inStepEnv) assert.equal(String(v).replace(/\s+/g, ' '), '${{ secrets.NPM_TOKEN }}');
  });

  it('the token reaches the publish steps and nothing else', () => {
    for (const s of steps) {
      const has = Object.values(s.env || {}).some((v) => /secrets\./.test(String(v)));
      if (has) assert.match(runOf(s), /npm-release\.js publish\b/, `step "${s.name}" holds the token`);
    }
  });
});

describe('publish — no provenance, checks first, smoke after', () => {
  it('nothing in the file asks for --provenance', () => {
    const code = raw.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.ok(!/--provenance/.test(code));
    assert.ok(!steps.some((s) => /--provenance/.test(runOf(s))));
  });

  it('runs only plain run: steps on Gluecron\'s shared runner, with a job budget', () => {
    for (const j of jobs) {
      assert.equal(j['runs-on'], 'self');
      assert.ok(Number(j['timeout-minutes']) > 10, 'without timeout-minutes each step is capped at 10 minutes');
    }
    assert.ok(steps.every((s) => typeof s.run === 'string' && !s.uses), 'uses: steps are skipped on Gluecron');
  });

  it('runs publish.yml\'s pre-publish checks, in order, before the first publish', () => {
    const order = [
      /npm-release\.js preflight\b/,
      /scripts\/install-workspaces\.sh/,
      /bin\/gatetest\.js --list/,
      /scripts\/run-tests\.js --timeout \d+ tests\/\*\.test\.js/,
      /npm run build:dist[\s\S]*npm-release\.js audit\b/,
    ].map(indexOfRun);
    const firstPublish = indexOfRun(/npm-release\.js publish\b/);
    assert.ok(order.every((i) => i >= 0), `missing a check: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'checks out of order');
    assert.ok(firstPublish > order[order.length - 1], 'publish before the suite');
  });

  it('publishes @gatetest/cli then @gatetest/mcp-server, each followed by its post-publish smoke', () => {
    const pairs = [
      { publish: /npm-release\.js publish\s*$/m, verify: /npm-release\.js verify\s*$/m },
      { publish: /npm-release\.js publish --dir packages\/mcp-server/, verify: /npm-release\.js verify --dir packages\/mcp-server/ },
    ];
    for (const p of pairs) {
      const pub = indexOfRun(p.publish);
      const ver = indexOfRun(p.verify);
      assert.ok(pub >= 0, `publish step ${p.publish}`);
      assert.ok(ver > pub, `smoke step ${p.verify} must follow its publish`);
    }
  });

  it('publishes both packages before verifying either: a slow-propagating CLI must not block the MCP publish', () => {
    const cliPub = indexOfRun(/npm-release\.js publish\s*$/m);
    const mcpPub = indexOfRun(/npm-release\.js publish --dir packages\/mcp-server/);
    const cliVer = indexOfRun(/npm-release\.js verify\s*$/m);
    const mcpVer = indexOfRun(/npm-release\.js verify --dir packages\/mcp-server/);
    assert.ok(cliPub >= 0 && mcpPub > cliPub, 'cli publish, then mcp publish');
    assert.ok(cliVer > mcpPub && mcpVer > cliVer, 'both publishes, then the cli smoke, then the mcp smoke');
  });

  it('every script the workflow calls exists', () => {
    for (const rel of ['scripts/release/npm-release.js', 'scripts/install-workspaces.sh', 'scripts/run-tests.js', 'packages/mcp-server/package.json']) {
      assert.ok(fs.existsSync(path.join(ROOT, rel)), rel);
    }
  });
});
