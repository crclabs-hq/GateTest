'use strict';
// Item 9: tlsSecurity covers shell scripts, .env files, Dockerfiles, CI YAML and systemd units.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const TlsSecurity = require('../src/modules/tls-security');

async function configHits(relPath, text, severities) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-tls-'));
  try {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    const failing = [];
    const passing = [];
    await new TlsSecurity().run({
      addCheck: (n, p, d = {}) => { (p === false ? failing : passing).push(n); if (severities && p === false && n.startsWith('tls-security:config-bypass:')) severities.push(d.severity); },
    }, { projectRoot: root });
    return { failing: failing.filter((n) => n.startsWith('tls-security:config-bypass:')).length, passing };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const FIRES = [
  ['deploy.sh', 'export NODE_TLS_REJECT_UNAUTHORIZED=0\nnode app.js\n'],
  ['run.sh', 'NODE_TLS_REJECT_UNAUTHORIZED="0" node app.js\n'],
  ['.env', 'NODE_TLS_REJECT_UNAUTHORIZED=0\n'],
  ['.env.production', 'PORT=3000\nNODE_TLS_REJECT_UNAUTHORIZED=0\n'],
  ['Dockerfile', 'FROM node:22\nENV NODE_TLS_REJECT_UNAUTHORIZED=0\n'],
  ['Dockerfile.prod', 'FROM node:22\nENV NODE_TLS_REJECT_UNAUTHORIZED 0\n'],
  ['.github/workflows/ci.yml', 'jobs:\n  t:\n    steps:\n      - run: node x\n        env:\n          NODE_TLS_REJECT_UNAUTHORIZED: "0"\n'],
  ['infra/app.service', '[Service]\nEnvironment=NODE_TLS_REJECT_UNAUTHORIZED=0\n'],
  ['infra/app2.service', '[Service]\nEnvironment="NODE_TLS_REJECT_UNAUTHORIZED=0"\n'],
  ['fetch.sh', 'curl -k https://internal.example/x\n'],
  ['fetch2.sh', 'curl -sSLk https://internal.example/x -o out\n'],
  ['fetch3.sh', 'curl --insecure https://internal.example/x\n'],
  ['wget.sh', 'wget --no-check-certificate https://internal.example/x\n'],
  ['git.sh', 'git -c http.sslVerify=false clone https://internal.example/r.git\n'],
  ['git2.sh', 'git config --global http.sslVerify false\n'],
  ['py.sh', 'export PYTHONHTTPSVERIFY=0\n'],
  ['gitenv.sh', 'export GIT_SSL_NO_VERIFY=1\n'],
  ['Dockerfile', 'FROM alpine\nRUN curl -k https://x/y | sh\n'],
  ['.github/workflows/ci2.yml', 'jobs:\n  t:\n    steps:\n      - run: curl -k https://x/y\n'],
];

const QUIET = [
  ['deploy.sh', '# export NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden\nexport NODE_TLS_REJECT_UNAUTHORIZED=1\n'],
  ['deploy2.sh', 'echo "never export NODE_TLS_REJECT_UNAUTHORIZED=0 or use curl -k"\n'],
  ['unset.sh', 'unset NODE_TLS_REJECT_UNAUTHORIZED\nunset GIT_SSL_NO_VERIFY\n'],
  ['.env', '# NODE_TLS_REJECT_UNAUTHORIZED=0\nNODE_TLS_REJECT_UNAUTHORIZED=1\n'],
  ['Dockerfile', 'FROM node:22\nENV NODE_TLS_REJECT_UNAUTHORIZED=1\nLABEL note="curl -k is banned"\n'],
  ['.github/workflows/ci.yml', 'jobs:\n  t:\n    steps:\n      - run: curl -fsSL https://x/y\n        name: "do not use curl -k"\n'],
  ['curl.sh', 'curl -fsSL --key client.key https://x/y\n'],
  ['tests/fixtures/leaky.sh', 'export NODE_TLS_REJECT_UNAUTHORIZED=0\n'],
  ['deploy3.sh', 'export NODE_TLS_REJECT_UNAUTHORIZED=0 # tls-ok local mock server\n'],
];

describe('tlsSecurity configuration and shell files (item 9)', () => {
  for (const [file, text] of FIRES) {
    it(`flags ${file}: ${text.split('\n').find((l) => /TLS|curl|wget|git|PYTHON|GIT_/.test(l)).trim()}`, async () => {
      const r = await configHits(file, text);
      assert.ok(r.failing >= 1, `expected a config-bypass finding in ${file}`);
    });
  }
  for (const [file, text] of QUIET) {
    it(`stays quiet on ${file}: ${text.split('\n')[0].trim().slice(0, 50)}`, async () => {
      const r = await configHits(file, text);
      assert.strictEqual(r.failing, 0);
    });
  }

  it('a template file (.env.example) is a warning, the live .env is an error', async () => {
    const template = [];
    await configHits('.env.example', 'NODE_TLS_REJECT_UNAUTHORIZED=0\n', template);
    assert.deepStrictEqual(template, ['warning']);
    const live = [];
    await configHits('.env', 'NODE_TLS_REJECT_UNAUTHORIZED=0\n', live);
    assert.deepStrictEqual(live, ['error']);
  });
});
