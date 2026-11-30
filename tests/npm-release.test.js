'use strict';

// =============================================================================
// NPM RELEASE ON GLUECRON — the decisions .gluecron/workflows/publish.yml
// hands to scripts/release/npm-release.js, run against a fake npm.
// =============================================================================
// 2026-10-16: npm releases had no working path. .github/workflows/publish.yml
// authenticates with npm's OIDC trusted publishing, which npm accepts only
// from GitHub Actions and GitLab CI, and GitHub Actions stopped allocating
// runners for this repo on 2026-10-08 (docs/ops/off-github.md). The Gluecron
// port authenticates with a token in Gluecron's secrets instead. What this
// file pins, each with the case that would otherwise ship silently:
//   - only a full release tag (v1.62.0, v1.62.0-rc.1) publishes; the moving
//     Action tag `v1` matches the workflow's `v*` filter (Gluecron's ref glob
//     has no character classes) and must be refused, not published;
//   - a manual run is a dry run unless it says dry_run=false ON a tag;
//   - the token VALUE is never written to disk or argv — the npmrc carries
//     the `${NPM_TOKEN}` reference and npm expands it;
//   - no `--provenance`: npm rejects it outside GitHub/GitLab OIDC;
//   - "already on npm" is a skip only when the registry SAID 404 — a registry
//     that could not be asked is a failure, never a reason to publish blind;
//   - the post-publish check is three-state: ok / failed / not checked.
// The fake npm is the system edge (a child process); everything else is the
// real module.
// =============================================================================

const { describe, it } = require('node:test');
const { makeTempDir } = require('./helpers/tmp-dir');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const rel = require('../scripts/release/npm-release');

// A token-shaped fixture. It is never sent anywhere; it proves the value
// stays out of files and argv.
const FAKE_TOKEN = ['npm', 'FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE'].join('_'); // joined at run time: no token-shaped literal in source

/** A package dir with a package.json, in the OS temp dir. */
function pkgDir(name, version) {
  const dir = makeTempDir('gt-npm-release-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  return dir;
}

/**
 * A scripted npm. `script` maps the first two argv words ("view", "publish",
 * "whoami") to a function returning { code, stdout, stderr }. Every call is
 * recorded with the argv and the npmrc contents npm would have read.
 */
function fakeNpm(script) {
  const calls = [];
  const exec = async (args, opts) => {
    const userconfig = opts.env.NPM_CONFIG_USERCONFIG;
    const npmrc = userconfig && fs.existsSync(userconfig) ? fs.readFileSync(userconfig, 'utf8') : null;
    calls.push({ args, npmrc, env: opts.env });
    const handler = script[args[0]];
    if (!handler) return { code: 1, stdout: '', stderr: `fake npm: no script for ${args[0]}` };
    return handler(args, calls.filter((c) => c.args[0] === args[0]).length);
  };
  return { exec, calls };
}

const quiet = () => {};
const E404 = { code: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@gatetest%2fcli - Not found' };

describe('parseReleaseTag — only a full version tag is a release', () => {
  it('accepts vX.Y.Z and vX.Y.Z-pre under refs/tags/', () => {
    assert.deepEqual(rel.parseReleaseTag('refs/tags/v1.62.0'), { tag: 'v1.62.0', version: '1.62.0', prerelease: false });
    assert.deepEqual(rel.parseReleaseTag('refs/tags/v1.63.0-rc.1'), { tag: 'v1.63.0-rc.1', version: '1.63.0-rc.1', prerelease: true });
  });

  it('refuses the moving Action tag, branches, and near-misses', () => {
    for (const ref of ['refs/tags/v1', 'refs/tags/v1.62', 'refs/tags/1.62.0', 'refs/tags/v1.62.0.1', 'refs/heads/v1.62.0', 'v1.62.0', '', undefined]) {
      assert.equal(rel.parseReleaseTag(ref), null, String(ref));
    }
  });
});

describe('decideMode — what this run is allowed to do', () => {
  it('a release tag push publishes', () => {
    const d = rel.decideMode({ eventName: 'push', ref: 'refs/tags/v1.62.0' });
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'publish');
    assert.equal(d.release.version, '1.62.0');
  });

  it('a push of the moving `v1` tag is refused with the reason, not published', () => {
    const d = rel.decideMode({ eventName: 'push', ref: 'refs/tags/v1' });
    assert.equal(d.ok, false);
    assert.match(d.reason, /not a release tag/);
    assert.match(d.reason, /GitHub mirror/);
  });

  it('a manual run is a dry run by default and when dry_run is anything but "false"', () => {
    for (const dryRunInput of [undefined, '', 'true', 'TRUE', 'yes']) {
      const d = rel.decideMode({ eventName: 'workflow_dispatch', ref: 'refs/heads/main', dryRunInput });
      assert.equal(d.ok, true, String(dryRunInput));
      assert.equal(d.mode, 'dry-run', String(dryRunInput));
      assert.equal(d.release, null);
    }
  });

  it('a manual dry run on a tag still checks that tag', () => {
    const d = rel.decideMode({ eventName: 'workflow_dispatch', ref: 'refs/tags/v1.62.0', dryRunInput: 'true' });
    assert.equal(d.mode, 'dry-run');
    assert.equal(d.release.version, '1.62.0');
  });

  it('a manual real publish needs a release tag ref', () => {
    const onTag = rel.decideMode({ eventName: 'workflow_dispatch', ref: 'refs/tags/v1.62.0', dryRunInput: 'false' });
    assert.equal(onTag.ok, true);
    assert.equal(onTag.mode, 'publish');
    const onBranch = rel.decideMode({ eventName: 'workflow_dispatch', ref: 'refs/heads/main', dryRunInput: 'false' });
    assert.equal(onBranch.ok, false);
    assert.match(onBranch.reason, /release tag/);
  });

  // Review of Gluecron #6518 (2026-10-17): Gluecron's Run button queues
  // event "manual" (default branch, no inputs) and Re-run queues "rerun"
  // (original ref); only the REST / MCP dispatch is "workflow_dispatch".
  it('the Run button ("manual", default branch) is a dry run — the documented proof that the token works', () => {
    for (const ref of ['refs/heads/main', 'refs/tags/v1.62.0']) {
      const d = rel.decideMode({ eventName: 'manual', ref });
      assert.equal(d.ok, true, ref);
      assert.equal(d.mode, 'dry-run', ref);
    }
    assert.equal(rel.decideMode({ eventName: 'manual', ref: 'refs/heads/main' }).release, null);
  });

  it('a manual run never publishes, whatever its inputs claim (it has none)', () => {
    const d = rel.decideMode({ eventName: 'manual', ref: 'refs/tags/v1.62.0', dryRunInput: 'false' });
    assert.equal(d.mode, 'dry-run');
  });

  it('Re-run of a tag push (no inputs, release tag) publishes what is missing', () => {
    const d = rel.decideMode({ eventName: 'rerun', ref: 'refs/tags/v1.62.0' });
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'publish');
    assert.equal(d.release.version, '1.62.0');
  });

  it('Re-run of a tag push on the moving Action tag is refused, like the push it repeats', () => {
    const d = rel.decideMode({ eventName: 'rerun', ref: 'refs/tags/v1' });
    assert.equal(d.ok, false);
    assert.match(d.reason, /not a release tag/);
  });

  it('Re-run of a manual run (no inputs, a branch) is still a dry run, never a refusal and never a publish', () => {
    const d = rel.decideMode({ eventName: 'rerun', ref: 'refs/heads/main' });
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'dry-run');
  });

  it('Re-run of a dispatch keeps the dispatch rules: dry_run=false publishes on a tag only', () => {
    assert.equal(rel.decideMode({ eventName: 'rerun', ref: 'refs/tags/v1.62.0', dryRunInput: 'false' }).mode, 'publish');
    assert.equal(rel.decideMode({ eventName: 'rerun', ref: 'refs/tags/v1.62.0', dryRunInput: 'true' }).mode, 'publish');
    assert.equal(rel.decideMode({ eventName: 'rerun', ref: 'refs/heads/main', dryRunInput: 'false' }).ok, false);
  });

  // Measured 2026-11-06, Gluecron run 9ae1e470: a re-run of the v1.63.0 tag push
  // carried the dispatch input default (dry_run "true") and logged dry-run.
  it('Re-run on a release tag publishes even when Gluecron fills dry_run "true" into it', () => {
    const d = rel.decideMode({ eventName: 'rerun', ref: 'refs/tags/v1.63.0', dryRunInput: 'true' });
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'publish');
    assert.equal(rel.decideMode({ eventName: 'rerun', ref: 'refs/tags/v1', dryRunInput: 'true' }).ok, false);
  });

  it('control: Re-run on a branch with dry_run "true" and a dispatch on the tag with "true" stay dry runs', () => {
    assert.equal(rel.decideMode({ eventName: 'rerun', ref: 'refs/heads/main', dryRunInput: 'true' }).mode, 'dry-run');
    assert.equal(rel.decideMode({ eventName: 'workflow_dispatch', ref: 'refs/tags/v1.63.0', dryRunInput: 'true' }).mode, 'dry-run');
  });

  it('any other event is refused', () => {
    for (const eventName of ['schedule', 'pull_request', '', undefined]) {
      assert.equal(rel.decideMode({ eventName, ref: 'refs/tags/v1.62.0' }).ok, false, String(eventName));
    }
  });
});

describe('checkTagMatchesVersion — the tag names the version package.json ships', () => {
  it('passes on equality and explains the fix on a mismatch', () => {
    assert.equal(rel.checkTagMatchesVersion({ tag: 'v1.62.0', version: '1.62.0' }, '1.62.0').ok, true);
    const bad = rel.checkTagMatchesVersion({ tag: 'v1.63.0', version: '1.63.0' }, '1.62.0');
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /npm version 1\.63\.0 --no-git-tag-version/);
  });
});

describe('the token — present or not, never written out', () => {
  it('treats an empty value and Gluecron\'s unsubstituted literal as unset', () => {
    assert.equal(rel.tokenState(undefined), 'unset');
    assert.equal(rel.tokenState(''), 'unset');
    assert.equal(rel.tokenState('${{ secrets.NPM_TOKEN }}'), 'unset');
    assert.equal(rel.tokenState(FAKE_TOKEN), 'set');
  });

  it('the npmrc names the env reference, not the value', () => {
    assert.equal(rel.NPMRC_AUTH_LINE, '//registry.npmjs.org/:_authToken=${NPM_TOKEN}');
    assert.ok(!rel.NPMRC_AUTH_LINE.includes(FAKE_TOKEN));
  });
});

describe('publishArgs — what `npm publish` is asked to do', () => {
  it('never carries --provenance (npm accepts it only under GitHub/GitLab OIDC)', () => {
    for (const dryRun of [true, false]) {
      for (const prerelease of [true, false]) {
        assert.ok(!rel.publishArgs({ dryRun, prerelease }).includes('--provenance'));
      }
    }
  });

  it('public access to npmjs named explicitly; a pre-release goes to `next`, never `latest`; dry run says so', () => {
    const base = ['publish', '--access', 'public', '--registry', 'https://registry.npmjs.org/'];
    assert.deepEqual(rel.publishArgs({ dryRun: false, prerelease: false }), base);
    assert.deepEqual(rel.publishArgs({ dryRun: false, prerelease: true }), [...base, '--tag', 'next']);
    assert.deepEqual(rel.publishArgs({ dryRun: true, prerelease: false }), [...base, '--dry-run']);
  });
});

describe('classifyNpmFailure — an auth failure says what the owner fixes', () => {
  it('names EOTP, E401/ENEEDAUTH and E403 separately', () => {
    assert.equal(rel.classifyNpmFailure('npm error code EOTP').code, 'EOTP');
    assert.match(rel.classifyNpmFailure('npm error code EOTP').advice, /two-factor/i);
    assert.equal(rel.classifyNpmFailure('npm error code E401').code, 'E401');
    assert.equal(rel.classifyNpmFailure('npm error code ENEEDAUTH').code, 'E401');
    assert.equal(rel.classifyNpmFailure('npm error code E403').code, 'E403');
    assert.equal(rel.classifyNpmFailure('npm error code ECONNRESET').code, 'other');
  });
});

describe('runPublish — against a fake npm', () => {
  it('publishes once: registry 404 -> whoami -> publish, with the token only as an env reference', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({
      view: async () => E404,
      whoami: async () => ({ code: 0, stdout: 'gatetest-release\n', stderr: '' }),
      publish: async () => ({ code: 0, stdout: '+ @gatetest/cli@1.62.0\n', stderr: '' }),
    });
    const r = await rel.runPublish({ dir, mode: 'publish', prerelease: false, env: { NPM_TOKEN: FAKE_TOKEN }, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'published');
    assert.deepEqual(npm.calls.map((c) => c.args[0]), ['view', 'whoami', 'publish']);
    const pub = npm.calls.find((c) => c.args[0] === 'publish');
    assert.equal(pub.npmrc.trim(), rel.NPMRC_AUTH_LINE);
    for (const c of npm.calls) {
      assert.ok(!c.args.join(' ').includes(FAKE_TOKEN), 'token in argv');
      if (c.npmrc) assert.ok(!c.npmrc.includes(FAKE_TOKEN), 'token value written to the npmrc');
    }
    assert.ok(!fs.existsSync(pub.env.NPM_CONFIG_USERCONFIG), 'the temp npmrc is removed afterwards');
  });

  it('a version the registry already has is skipped without asking for auth', async () => {
    const dir = pkgDir('@gatetest/mcp-server', '1.2.1');
    const npm = fakeNpm({ view: async () => ({ code: 0, stdout: '1.2.1\n', stderr: '' }) });
    const r = await rel.runPublish({ dir, mode: 'publish', prerelease: false, env: {}, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'already-on-npm');
    assert.deepEqual(npm.calls.map((c) => c.args[0]), ['view']);
  });

  it('a registry that could not be asked fails the step instead of publishing blind', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({ view: async () => ({ code: 1, stdout: '', stderr: 'npm error code ECONNRESET' }) });
    const r = await rel.runPublish({ dir, mode: 'publish', prerelease: false, env: { NPM_TOKEN: FAKE_TOKEN }, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'failed');
    assert.match(r.reason, /could not ask the registry/);
    assert.ok(!npm.calls.some((c) => c.args[0] === 'publish'));
  });

  it('an unset token fails a real publish before npm is asked to publish', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({ view: async () => E404 });
    const r = await rel.runPublish({ dir, mode: 'publish', prerelease: false, env: { NPM_TOKEN: '${{ secrets.NPM_TOKEN }}' }, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'failed');
    assert.match(r.reason, /NPM_TOKEN is not set/);
    assert.ok(!npm.calls.some((c) => c.args[0] === 'publish'));
  });

  it('a rejected token stops at whoami with the classified advice', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({ view: async () => E404, whoami: async () => ({ code: 1, stdout: '', stderr: 'npm error code E401' }) });
    const r = await rel.runPublish({ dir, mode: 'publish', prerelease: false, env: { NPM_TOKEN: FAKE_TOKEN }, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'failed');
    assert.equal(r.code, 'E401');
    assert.ok(!npm.calls.some((c) => c.args[0] === 'publish'));
  });

  it('a failed publish is a failure, never "published"', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({
      view: async () => E404,
      whoami: async () => ({ code: 0, stdout: 'gatetest-release\n', stderr: '' }),
      publish: async () => ({ code: 1, stdout: '', stderr: 'npm error code EOTP' }),
    });
    const r = await rel.runPublish({ dir, mode: 'publish', prerelease: false, env: { NPM_TOKEN: FAKE_TOKEN }, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'failed');
    assert.equal(r.code, 'EOTP');
  });

  it('a dry run packs with --dry-run and proves the token with whoami', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({
      view: async () => E404,
      whoami: async () => ({ code: 0, stdout: 'gatetest-release\n', stderr: '' }),
      publish: async () => ({ code: 0, stdout: '', stderr: 'npm notice Tarball Contents' }),
    });
    const r = await rel.runPublish({ dir, mode: 'dry-run', prerelease: false, env: { NPM_TOKEN: FAKE_TOKEN }, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'dry-run');
    assert.equal(r.auth, 'ok');
    const pub = npm.calls.find((c) => c.args[0] === 'publish');
    assert.ok(pub.args.includes('--dry-run'));
  });

  // npm 11.16, measured 2026-10-16: `npm publish --dry-run` of a version the
  // registry has fails "You cannot publish over the previously published
  // versions" — main's normal state between releases.
  it('a dry run of a version npm already has packs with `npm pack --dry-run` and says a tag push would skip it', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const lines = [];
    const npm = fakeNpm({
      view: async () => ({ code: 0, stdout: '1.62.0\n', stderr: '' }),
      whoami: async () => ({ code: 0, stdout: 'gatetest-release\n', stderr: '' }),
      run: async () => ({ code: 0, stdout: 'sync-lib: in sync\n', stderr: '' }),
      pack: async () => ({ code: 0, stdout: '', stderr: 'npm notice Tarball Contents' }),
      publish: async () => ({ code: 1, stdout: '', stderr: 'npm error You cannot publish over the previously published versions: 1.62.0.' }),
    });
    const r = await rel.runPublish({ dir, mode: 'dry-run', prerelease: false, env: { NPM_TOKEN: FAKE_TOKEN }, exec: npm.exec, log: (l) => lines.push(l) });
    assert.equal(r.state, 'dry-run');
    assert.equal(r.onNpm, true);
    assert.ok(!npm.calls.some((c) => c.args[0] === 'publish'), 'npm publish --dry-run would refuse this version');
    assert.deepEqual(npm.calls.find((c) => c.args[0] === 'pack').args, ['pack', '--dry-run']);
    assert.deepEqual(npm.calls.find((c) => c.args[0] === 'run').args, ['run', 'prepublishOnly', '--if-present'], 'pack skips the hook a publish runs');
    assert.match(lines.join('\n'), /would skip it/);
  });

  it('that dry run fails when the prepublishOnly hook a real publish runs would fail', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({
      view: async () => ({ code: 0, stdout: '1.62.0\n', stderr: '' }),
      whoami: async () => ({ code: 0, stdout: 'gatetest-release\n', stderr: '' }),
      run: async () => ({ code: 1, stdout: '', stderr: 'lib/ is out of sync' }),
      pack: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    const r = await rel.runPublish({ dir, mode: 'dry-run', prerelease: false, env: { NPM_TOKEN: FAKE_TOKEN }, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'failed');
    assert.match(r.reason, /prepublishOnly/);
  });

  it('a dry run without the token still packs, then FAILS saying a tag push could not publish', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({ view: async () => E404, publish: async () => ({ code: 0, stdout: '', stderr: 'npm notice Tarball Contents' }) });
    const r = await rel.runPublish({ dir, mode: 'dry-run', prerelease: false, env: {}, exec: npm.exec, log: quiet });
    assert.equal(r.state, 'failed');
    assert.match(r.reason, /NPM_TOKEN is not set/);
    assert.ok(npm.calls.some((c) => c.args[0] === 'publish' && c.args.includes('--dry-run')), 'the pack check still ran');
  });
});

// Injected clock: sleep advances it, so no real time passes.
function clock() {
  let t = 0;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

describe('runVerify — the post-publish smoke is three-state', () => {
  it('PASSES when npm answers E404 for several minutes, then serves it inside the default budget', async () => {
    const dir = pkgDir('@gatetest/cli', '1.63.0');
    const c = clock();
    const npm = fakeNpm({
      view: async (args) => {
        if (args[1] !== '@gatetest/cli@1.63.0') return { code: 0, stdout: '1.63.0\n', stderr: '' };
        return c.now() < 300_000 ? E404 : { code: 0, stdout: '1.63.0\n', stderr: '' };
      },
    });
    const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, now: c.now, sleep: c.sleep, log: quiet });
    assert.equal(r.state, 'ok');
    assert.ok(c.now() >= 300_000 && c.now() <= rel.VERIFY_BUDGET_MS);
  });

  it('control: E404 for the whole budget FAILS (never passes on timeout) and the log says how long it waited', async () => {
    const dir = pkgDir('@gatetest/cli', '1.63.0');
    const c = clock();
    const lines = [];
    const npm = fakeNpm({ view: async () => E404 });
    const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, now: c.now, sleep: c.sleep, log: (l) => lines.push(l) });
    assert.equal(r.state, 'failed');
    assert.ok(c.now() <= rel.VERIFY_BUDGET_MS, 'never sleeps past the budget');
    assert.ok(c.now() > rel.VERIFY_BUDGET_MS - 60_000, 'uses nearly all of it');
    assert.match(lines.join('\n'), /FAILED — npm does not serve @gatetest\/cli@1\.63\.0 after \d+ s \(budget 600 s/);
  });

  const err = (stderr) => ({ code: 1, stdout: '', stderr });
  for (const stderr of ['npm error code E503', 'npm error code ETIMEDOUT', 'npm error code ECONNRESET', '']) {
    it(`a transient error (${stderr || 'empty stderr'}) is retried, then passes once served`, async () => {
      const dir = pkgDir('@gatetest/cli', '1.63.0');
      const c = clock();
      let n = 0;
      const npm = fakeNpm({
        view: async (args) => {
          if (args[1] !== '@gatetest/cli@1.63.0') return { code: 0, stdout: '1.63.0\n', stderr: '' };
          return ++n <= 3 ? err(stderr) : { code: 0, stdout: '1.63.0\n', stderr: '' };
        },
      });
      const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, now: c.now, sleep: c.sleep, log: quiet });
      assert.equal(r.state, 'ok');
      assert.equal(c.sleeps.length, 3);
    });
  }

  for (const code of ['E401', 'E403']) {
    it(`${code} fails on attempt 1 without sleeping`, async () => {
      const dir = pkgDir('@gatetest/cli', '1.63.0');
      const c = clock();
      const npm = fakeNpm({ view: async () => err(`npm error code ${code}\nnpm error denied`) });
      const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, now: c.now, sleep: c.sleep, log: quiet });
      assert.equal(r.state, 'failed');
      assert.match(r.reason, new RegExp(code));
      assert.equal(npm.calls.length, 1);
      assert.equal(c.sleeps.length, 0);
    });
  }

  it('a transient error for the whole budget FAILS with the elapsed time', async () => {
    const dir = pkgDir('@gatetest/cli', '1.63.0');
    const c = clock();
    const lines = [];
    const npm = fakeNpm({ view: async () => err('npm error code ETIMEDOUT') });
    const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, now: c.now, sleep: c.sleep, log: (l) => lines.push(l) });
    assert.equal(r.state, 'failed');
    assert.match(lines.join('\n'), /after \d+ s \(budget 600 s; last: npm error code ETIMEDOUT/);
  });

  it('the poll interval backs off and is capped', async () => {
    const dir = pkgDir('@gatetest/cli', '1.63.0');
    const c = clock();
    await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: fakeNpm({ view: async () => E404 }).exec, now: c.now, sleep: c.sleep, log: quiet });
    assert.deepEqual(c.sleeps.slice(0, 3), [10_000, 15_000, 22_500]);
    assert.ok(Math.max(...c.sleeps) <= 60_000);
  });

  it('ok once the registry serves exactly this version (after propagation retries)', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({
      view: async (args, n) => {
        if (args[1] === '@gatetest/cli@1.62.0') return n < 3 ? E404 : { code: 0, stdout: '1.62.0\n', stderr: '' };
        return { code: 0, stdout: '1.62.0\n', stderr: '' }; // dist-tags.latest
      },
    });
    const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, ...clock(), log: quiet });
    assert.equal(r.state, 'ok');
    assert.equal(r.distTag, 'latest');
    assert.equal(r.distTagVersion, '1.62.0');
  });

  it('failed when the registry never serves it', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({ view: async () => E404 });
    const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, ...clock(), budgetMs: 25_000, log: quiet });
    assert.equal(r.state, 'failed');
    assert.equal(npm.calls.length, 3); // t=0, 10 s, 25 s; the next wait (22.5 s) would pass 25 s
  });

  it('failed when the registry answers a different version', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({ view: async () => ({ code: 0, stdout: '1.61.1\n', stderr: '' }) });
    const r = await rel.runVerify({ dir, mode: 'publish', prerelease: false, exec: npm.exec, ...clock(), budgetMs: 20_000, log: quiet });
    assert.equal(r.state, 'failed');
  });

  it('not checked in a dry run — printed, never a pass', async () => {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const npm = fakeNpm({});
    const lines = [];
    const r = await rel.runVerify({ dir, mode: 'dry-run', prerelease: false, exec: npm.exec, ...clock(), log: (l) => lines.push(l) });
    assert.equal(r.state, 'not-checked');
    assert.equal(npm.calls.length, 0);
    assert.match(lines.join('\n'), /NOT CHECKED/);
  });
});

describe('the CLI exit codes', () => {
  it('maps ok/published/already/dry-run/not-checked to 0 and failed to 1', () => {
    for (const state of ['ok', 'published', 'already-on-npm', 'dry-run', 'not-checked']) assert.equal(rel.exitCodeFor(state), 0, state);
    assert.equal(rel.exitCodeFor('failed'), 1);
    assert.equal(rel.exitCodeFor('anything-else'), 1);
  });
});

describe('the CLI reads Gluecron\'s event names from the environment', () => {
  const CLI = path.join(__dirname, '..', 'scripts', 'release', 'npm-release.js');
  /** `preflight` as a step runs it: a clean env carrying only what Gluecron exports. */
  function preflight(env) {
    const dir = pkgDir('@gatetest/cli', '1.62.0');
    const clean = { ...process.env };
    for (const k of Object.keys(clean)) if (/^(GITHUB_|INPUT_)/.test(k)) delete clean[k];
    const r = spawnSync(process.execPath, [CLI, 'preflight', '--dir', dir], { env: { ...clean, ...env }, encoding: 'utf8' });
    fs.rmSync(dir, { recursive: true, force: true });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  it('Run button on main: mode dry-run, exit 0 (INPUT_DRY_RUN unset)', () => {
    const r = preflight({ GITHUB_EVENT_NAME: 'manual', GITHUB_REF: 'refs/heads/main' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /mode: dry-run/);
  });

  it('Re-run of the tag push (INPUT_DRY_RUN unset): mode publish, tag checked against package.json', () => {
    const r = preflight({ GITHUB_EVENT_NAME: 'rerun', GITHUB_REF: 'refs/tags/v1.62.0' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /mode: publish — tag v1\.62\.0 matches package\.json/);
  });

  it('control: the REST / MCP dispatch and a tag push still behave as before', () => {
    assert.match(preflight({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }).out, /mode: dry-run/);
    assert.match(preflight({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.62.0' }).out, /mode: publish/);
    assert.match(preflight({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/tags/v1.62.0', INPUT_DRY_RUN: 'false' }).out, /mode: publish/);
  });

  it('control: a branch push, a pull request and a real publish from a branch are still refused (exit 1)', () => {
    for (const env of [
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
      { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge' },
      { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', INPUT_DRY_RUN: 'false' },
    ]) {
      const r = preflight(env);
      assert.equal(r.code, 1, JSON.stringify(env));
      assert.match(r.out, /REFUSED/);
    }
  });
});
