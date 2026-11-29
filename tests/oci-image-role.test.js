'use strict';

/**
 * Control pairs for src/core/oci-image-role.js (the one definition of Dockerfile vs ignore file, and of
 * dev/test vs production images), measured on the shapes that fired in modelcontextprotocol/servers,
 * spring-petclinic, wp-super-cache and woocommerce-gateway-stripe (2026-11-29).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { auditOciBuildDir } = require('../src/core/oci-hardening-attestor');
const { scanDockerfile } = require('../src/core/k8s-iac-prover');
const role = require('../src/core/oci-image-role');

const PIN = `0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`;
const NO_USER = `FROM alpine:3.20@sha256:${PIN}\nCOPY app /app\nENTRYPOINT ["/app"]\n`;

function tree(t, files) {
  const dir = makeTempDir('gt-oci-role-');
  t.after(() => removeTempDir(dir));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}
const rules = (res, ruleId) => res.findings.filter((f) => f.ruleId === ruleId);

describe('file classification: <Dockerfile>.dockerignore is an ignore file', () => {
  it('control pair: Dockerfile, Dockerfile.dev and app.Dockerfile are Dockerfiles; their .dockerignore files are not', () => {
    for (const name of ['Dockerfile', 'Dockerfile.dev', 'app.Dockerfile', 'dockerfile']) assert.equal(role.classifyOciFileName(name), 'dockerfile', name);
    for (const name of ['Dockerfile.dockerignore', 'app.Dockerfile.dockerignore', '.dockerignore']) assert.equal(role.classifyOciFileName(name), 'dockerignore', name);
    assert.equal(role.classifyOciFileName('compose.yml'), 'compose');
    assert.equal(role.classifyOciFileName('Dockerfile.dockerignore.bak'), 'dockerfile', 'only the exact suffix is an ignore file');
  });

  it('servers shape: Dockerfile.dockerignore is not audited as a Dockerfile and the sibling Dockerfile has an ignore file', (t) => {
    const dir = tree(t, { 'src/everything/Dockerfile': NO_USER.replace('COPY app /app', 'COPY . /app'), 'src/everything/Dockerfile.dockerignore': '.git\nnode_modules\n' });
    const res = auditOciBuildDir(dir);
    assert.equal(res.summary.dockerfiles, 1, 'only Dockerfile counts as a Dockerfile');
    assert.deepEqual(res.files.map((f) => `${f.kind}:${f.path}`).sort(), ['dockerfile:src/everything/Dockerfile', 'dockerignore:src/everything/Dockerfile.dockerignore']);
    assert.equal(rules(res, 'oci:missing-dockerignore').length, 0);
    assert.equal(res.findings.filter((f) => f.file.endsWith('.dockerignore')).length, 0);
  });

  it('control: a Dockerfile that copies the whole context with no ignore file of either name still fires missing-dockerignore', (t) => {
    for (const copy of ['COPY . /app', 'ADD ./ /app', 'COPY --chown=1:1 * /app']) {
      const dir = tree(t, { 'svc/Dockerfile': NO_USER.replace('COPY app /app', copy) });
      assert.equal(rules(auditOciBuildDir(dir), 'oci:missing-dockerignore').length, 1, copy);
    }
  });

  it('quiet pair: a Dockerfile that copies named files, or nothing, or only another stage, has nothing for an ignore file to hold back', (t) => {
    for (const body of ['COPY requirements.txt dsvw.py /s/', 'RUN true', 'COPY --from=build /out /app']) {
      const dir = tree(t, { 'svc/Dockerfile': NO_USER.replace('COPY app /app', body) });
      assert.equal(rules(auditOciBuildDir(dir), 'oci:missing-dockerignore').length, 0, body);
    }
  });

  it('control: the ignore file of ANOTHER Dockerfile does not cover this one', (t) => {
    const whole = NO_USER.replace('COPY app /app', 'COPY . /app');
    const dir = tree(t, { 'svc/Dockerfile': whole, 'svc/Dockerfile.dev': whole, 'svc/Dockerfile.dev.dockerignore': '.git\n' });
    const missing = rules(auditOciBuildDir(dir), 'oci:missing-dockerignore').map((f) => f.file);
    assert.deepEqual(missing, ['svc/Dockerfile']);
  });
});

describe('image role: development and test images are not judged for a missing USER', () => {
  it('devcontainer image without USER is quiet and recorded; production final stage without USER fires', (t) => {
    const dir = tree(t, { '.devcontainer/Dockerfile': NO_USER, 'Dockerfile': NO_USER, '.dockerignore': '.git\n', '.devcontainer/.dockerignore': '.git\n' });
    const res = auditOciBuildDir(dir);
    const users = rules(res, 'oci:root-runtime-user').map((f) => f.file);
    assert.deepEqual(users, ['Dockerfile'], 'only the production image fires');
    assert.deepEqual(res.nonProduction, [{ path: '.devcontainer/Dockerfile', reason: 'under .devcontainer/' }]);
    assert.match(res.markdownReport, /Non-production images/);
  });

  it('final stage named dev/test/xdebug is quiet; the same image with a production stage name fires', () => {
    const base = (alias) => `FROM alpine:3.20@sha256:${PIN} AS build\nRUN true\nFROM alpine:3.20@sha256:${PIN} AS ${alias}\nCOPY --from=build /x /x\n`;
    for (const alias of ['dev', 'test', 'xdebug', 'e2e-runner']) {
      const r = scanDockerfile(base(alias), 'svc/Dockerfile');
      assert.equal(r.findings.length, 0, alias);
      assert.ok(r.nonProduction, alias);
    }
    for (const alias of ['runtime', 'prod', 'final', 'contest']) {
      const r = scanDockerfile(base(alias), 'svc/Dockerfile');
      assert.equal(r.findings.length, 1, `${alias} must still fire`);
      assert.equal(r.nonProduction, null);
    }
  });

  it('multi-stage: a dev stage in the MIDDLE does not exempt a production final stage', () => {
    const src = `FROM alpine:3.20@sha256:${PIN} AS dev\nRUN true\nFROM alpine:3.20@sha256:${PIN} AS runtime\nENTRYPOINT ["/x"]\n`;
    assert.equal(scanDockerfile(src, 'svc/Dockerfile').findings.length, 1);
  });

  it('path tokens are whole tokens: tests/e2e and wordpress_xdebug are non-production; "latest" and "contest" dirs are not', () => {
    assert.ok(role.nonProductionReason('tests/e2e/Dockerfile', null));
    assert.ok(role.nonProductionReason('docker/wordpress_xdebug/Dockerfile', null));
    assert.ok(role.nonProductionReason('svc/Dockerfile.dev', null));
    assert.equal(role.nonProductionReason('contest/Dockerfile', null), null);
    assert.equal(role.nonProductionReason('devops/Dockerfile', null), null);
    assert.equal(role.nonProductionReason('svc/Dockerfile', null), null);
  });

  it('compose: an image built only by a test/e2e service is non-production; one a production service also builds fires', (t) => {
    const only = tree(t, {
      'app/Dockerfile.runner': NO_USER, 'app/.dockerignore': '.git\n',
      'docker-compose.e2e.yml': 'services:\n  runner:\n    build:\n      context: ./app\n      dockerfile: Dockerfile.runner\n',
    });
    const a = auditOciBuildDir(only);
    assert.equal(rules(a, 'oci:root-runtime-user').length, 0);
    assert.equal(a.nonProduction[0].reason, 'built only by test/e2e compose services');

    const shared = tree(t, {
      'app/Dockerfile': NO_USER, 'app/.dockerignore': '.git\n',
      'docker-compose.e2e.yml': 'services:\n  e2e:\n    build: ./app\n',
      'compose.yml': 'services:\n  web:\n    build: ./app\n',
    });
    assert.equal(rules(auditOciBuildDir(shared), 'oci:root-runtime-user').length, 1, 'a production service builds it too');
  });

  it('the role is read from the file, never the repository: a repo directory named like a dev tool changes nothing', (t) => {
    const dir = tree(t, { 'Dockerfile': NO_USER, '.dockerignore': '.git\n' });
    assert.equal(rules(auditOciBuildDir(dir), 'oci:root-runtime-user').length, 1);
  });
});
