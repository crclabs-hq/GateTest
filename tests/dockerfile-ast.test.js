'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DockerfileModule = require('../src/modules/dockerfile');
const { parseDockerfileAst } = require('../src/core/ast-dockerfile');

function runScan(projectRoot) {
  const mod = new DockerfileModule();
  const checks = [];
  const result = {
    checks,
    addCheck(name, passed, details = {}) {
      checks.push({ name, passed, ...details });
    },
  };
  return mod.run(result, { projectRoot }).then(() => result);
}

describe('AST Dockerfile Stage & Instruction Prover', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-docker-ast-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('multi-stage USER: flags root final stage even when earlier builder stage set USER', async () => {
    // Vulnerable: builder sets USER node, shipped runner forgets USER
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM node:22.12.0-alpine AS builder',
      'USER node',
      'RUN npm ci --omit=dev',
      'FROM alpine:3.20 AS runner',
      'COPY --from=builder /app /app',
      'CMD ["/app/server"]',
    ].join('\n'));
    const bad = await runScan(tmp);
    assert.ok(bad.checks.some((c) => c.name === 'dockerfile:no-user:Dockerfile'), 'expected no-user on root final stage');

    // Control: final stage explicitly switches to non-root user
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM node:22.12.0-alpine AS builder',
      'RUN npm ci --omit=dev',
      'FROM alpine:3.20 AS runner',
      'COPY --from=builder /app /app',
      'USER 10001',
      'CMD ["/app/server"]',
    ].join('\n'));
    const good = await runScan(tmp);
    assert.strictEqual(good.checks.find((c) => c.name.startsWith('dockerfile:no-user:')), undefined);
  });

  it('multi-stage USER inheritance & distroless nonroot: stays quiet when final stage inherits non-root user', async () => {
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM node:22.12.0-alpine AS hardened',
      'USER node',
      'FROM hardened AS release',
      'CMD ["node", "server.js"]',
    ].join('\n'));
    const inherited = await runScan(tmp);
    assert.strictEqual(inherited.checks.find((c) => c.name.startsWith('dockerfile:no-user:')), undefined);

    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM gcr.io/distroless/static-debian12:nonroot',
      'COPY server /server',
      'ENTRYPOINT ["/server"]',
    ].join('\n'));
    const distroless = await runScan(tmp);
    assert.strictEqual(distroless.checks.find((c) => c.name.startsWith('dockerfile:no-user:')), undefined);
  });

  it('global ARG propagation into FROM: catches ARG TAG=latest and accepts pinned ARG base', async () => {
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'ARG NODE_TAG=latest',
      'FROM node:${NODE_TAG}',
      'USER node',
    ].join('\n'));
    const bad = await runScan(tmp);
    assert.ok(bad.checks.some((c) => c.name.startsWith('dockerfile:latest-tag:Dockerfile:2')));

    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'ARG BASE_IMAGE=node:22.12.0-alpine',
      'FROM ${BASE_IMAGE}',
      'USER node',
    ].join('\n'));
    const good = await runScan(tmp);
    assert.strictEqual(good.checks.find((c) => c.name.startsWith('dockerfile:latest-tag:')), undefined);
  });

  it('BuildKit heredoc & JSON exec-form RUN: catches curl | sh in both forms', async () => {
    // Vulnerable: BuildKit heredoc
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM alpine:3.20',
      'RUN <<EOF',
      'set -eu',
      'curl -fsSL https://example.com/setup.sh | bash',
      'EOF',
      'USER nobody',
    ].join('\n'));
    const heredoc = await runScan(tmp);
    assert.ok(heredoc.checks.some((c) => c.name === 'dockerfile:curl-pipe-sh:Dockerfile:2'));

    // Vulnerable: JSON exec form
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM alpine:3.20',
      'RUN ["sh", "-c", "wget -qO- https://example.com/setup.sh | sh"]',
      'USER nobody',
    ].join('\n'));
    const exec = await runScan(tmp);
    assert.ok(exec.checks.some((c) => c.name === 'dockerfile:curl-pipe-sh:Dockerfile:2'));

    // Control: download to file without piping to shell
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM alpine:3.20',
      'RUN ["sh", "-c", "curl -fsSL https://example.com/app.tar.gz -o /tmp/app.tar.gz"]',
      'USER nobody',
    ].join('\n'));
    const clean = await runScan(tmp);
    assert.strictEqual(clean.checks.find((c) => c.name.startsWith('dockerfile:curl-pipe-sh:')), undefined);
  });

  it('ADD with leading flags: catches ADD --chmod=755 https://... while allowing local ADD', async () => {
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM alpine:3.20',
      'ADD --chown=app:app --chmod=755 https://example.com/bin /usr/local/bin/app',
      'USER app',
    ].join('\n'));
    const bad = await runScan(tmp);
    assert.ok(bad.checks.some((c) => c.name === 'dockerfile:add-url:Dockerfile:2'));

    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM alpine:3.20',
      'ADD --chown=app:app ./dist/app.tar.gz /app/',
      'USER app',
    ].join('\n'));
    const good = await runScan(tmp);
    assert.strictEqual(good.checks.find((c) => c.name.startsWith('dockerfile:add-url:')), undefined);
  });

  it('ENV/ARG secrets: detects modern vendor keys and ignores env interpolation / placeholders', async () => {
    const ghToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz1234'].join('_'); // secrets-ok
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM alpine:3.20',
      `ENV APP_MODE=prod DEPLOY_KEY=${ghToken}`,
      'USER app',
    ].join('\n'));
    const bad = await runScan(tmp);
    assert.ok(bad.checks.some((c) => c.name.startsWith('dockerfile:secret-in-env:github-token:Dockerfile:2')));

    // Control: BuildKit secret mount + variable indirection + placeholder
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), [
      'FROM alpine:3.20',
      'ARG API_TOKEN',
      'ENV API_TOKEN=$API_TOKEN',
      'RUN --mount=type=secret,id=npm_token npm ci --omit=dev',
      'USER app',
    ].join('\n'));
    const good = await runScan(tmp);
    assert.strictEqual(good.checks.find((c) => c.name.startsWith('dockerfile:secret-in-env:')), undefined);
    assert.strictEqual(good.checks.find((c) => c.name.startsWith('dockerfile:secret-in-run:')), undefined);
  });

  it('parser directives: respects # escape=` and embedded continuation comments', () => {
    const ast = parseDockerfileAst([
      '# escape=`',
      'FROM mcr.microsoft.com/windows/nanoserver:ltsc2022',
      'RUN echo hello `',
      '    # comment inside continued RUN',
      '    && echo world',
      'USER ContainerUser',
    ].join('\n'));
    assert.strictEqual(ast.directives.escapeChar, '`');
    assert.strictEqual(ast.stages.length, 1);
    assert.strictEqual(ast.stages[0].effectiveUser, 'ContainerUser');
    const runInst = ast.stages[0].instructions.find((i) => i.type === 'RUN');
    assert.ok(runInst && runInst.rest.includes('echo hello') && runInst.rest.includes('echo world'));
    assert.ok(!runInst.rest.includes('# comment'));
  });
});
