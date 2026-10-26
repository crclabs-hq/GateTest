'use strict';

// =============================================================================
// .gluecron/workflows/docker-build.yml — the image-build gate, ported to Gluecron
// =============================================================================
// Docker steps are opt-in on Gluecron and need rootless podman on the runner,
// which is not installed yet. So the port must FAIL LOUDLY (a job pinned to a
// runner labelled `docker` that does not exist, or a runner whose docker
// refuses with "docker is not enabled for this job") and must never pass green
// without building. Each rule is a predicate so the control can run it on a
// mutated copy of the real file: a probe that reports silence needs a positive
// control first (Doctrine #3).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** The file with comment lines dropped: header comments name what the rules forbid. */
const code = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

describe('.gluecron/workflows/docker-build.yml: loud when docker is not enabled', () => {
  const raw = fs.readFileSync(path.join(ROOT, '.gluecron/workflows/docker-build.yml'), 'utf8').replace(/\r\n/g, '\n');
  const yml = code('.gluecron/workflows/docker-build.yml');

  /** The rules, as predicates, so the control can run them on a mutated copy. */
  const violations = (text) => {
    const found = [];
    if (!/runs-on: \[self-hosted, docker\]/.test(text)) found.push('not on a self-hosted runner with the docker label');
    if (/continue-on-error/.test(text)) found.push('continue-on-error would turn a refusal into a pass');
    if (/if:\s*false|if:\s*\$\{\{\s*false/.test(text)) found.push('a disabled job reads as skipped');
    if (/docker push|--push|push:\s*true|docker\/login-action/.test(text)) found.push('this workflow never pushes (docker-publish.yml is not ported)');
    if (/\bghcr\.io\b|secrets\./.test(text)) found.push('no registry, no secrets');
    return found;
  };

  it('has no violation', () => {
    assert.deepEqual(violations(yml), []);
  });

  it('control: the predicates fire on the real wrong lines', () => {
    assert.ok(violations(yml.replace('runs-on: [self-hosted, docker]', 'runs-on: self')).length >= 1);
    assert.ok(violations(`${yml}\n        continue-on-error: true`).some((v) => /continue-on-error/.test(v)));
    assert.ok(violations(`${yml}\n      - run: docker push gatetest:ci`).some((v) => /never pushes/.test(v)));
    assert.ok(violations(`${yml}\n        env:\n          T: \${{ secrets.X }}`).some((v) => /no secrets/.test(v)));
  });

  it('builds with the commit, runs the image and smoke-tests :3000/api/health, failing with the logs', () => {
    assert.match(yml, /docker build[^\n]*--build-arg GIT_COMMIT="\$\{GITHUB_SHA[^"]*"[^\n]*-t gatetest:ci/);
    assert.match(yml, /docker run -d --name gatetest-ci -p 3000:3000 gatetest:ci/);
    assert.match(yml, /curl -fsS http:\/\/127\.0\.0\.1:3000\/api\/health/);
    assert.match(yml, /docker logs gatetest-ci\n\s+exit 1/);
  });

  it('runs on demand only: no pull_request trigger and no schedule until a docker runner exists', () => {
    // Against the comment-stripped text: the header prose names the GitHub file it was ported from.
    assert.doesNotMatch(yml, /pull_request/, 'a job no runner can take must not sit on PR heads: Gluecron blocks the merge on it');
    assert.doesNotMatch(yml, /schedule:|cron:/, 'a job that is red by design on every run must not be scheduled (GT-0.1)');
    assert.match(yml, /\n  workflow_dispatch/);
    assert.match(raw, /NO pull_request TRIGGER YET[\s\S]*restore the GitHub file's pull_request paths/, 'the header says why and how to turn it back on');
  });

  it('says in its header what was not ported (docker compose config) rather than dropping it silently', () => {
    assert.match(raw, /NOT PORTED[^\n]*docker compose config/i);
  });
});
