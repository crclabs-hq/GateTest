'use strict';
// defaultListener (env-vars rule `default-listener`, issue #17804): a default
// port nothing in the repo listens on. The fault fixture is the Tallrig shape:
// tenant URIs defaulted to 6432 while the only listener is the app on 3000.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const EnvVars = require('../src/modules/env-vars');
const { makeTempDir } = require('./helpers/tmp-dir');

async function listenerChecks(files) {
  const root = makeTempDir('gt-deflis-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const checks = [];
  await new EnvVars().run({ addCheck: (n, p, d = {}) => checks.push({ name: n, passed: p, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.startsWith('env-vars:default-listener'));
}

const SERVER = "const port = process.env.PORT ?? 3000;\nrequire('http').createServer(() => {}).listen(port);\n";
const COMPOSE = 'services:\n  web:\n    image: app\n    ports:\n      - "3000:3000"\n';

describe('defaultListener: fires', () => {
  it('env default to a port nothing serves (the 6432 bouncer shape)', async () => {
    const f = await listenerChecks({
      'src/server.js': SERVER,
      'src/tenant.js': "const PORT_B = process.env.POSTGRES_BOUNCER_PORT ?? 6432;\nmodule.exports = { PORT_B };\n",
    });
    const hits = f.filter((c) => c.passed === false);
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].key, 'POSTGRES_BOUNCER_PORT');
    assert.strictEqual(hits[0].severity, 'info');
    assert.match(hits[0].message, /nothing in this repo listens on 6432/);
  });

  it('local URL default, env-example port and compose default all point at 6432', async () => {
    const f = await listenerChecks({
      'src/server.js': SERVER,
      'docker-compose.yml': COMPOSE + '    environment:\n      - BOUNCER_PORT=${BOUNCER_PORT:-6432}\n',
      'src/db.js': "module.exports = process.env.TENANT_DATABASE_URL ?? 'postgres://u:p@127.0.0.1:6432/app';\n",
    });
    const keys = f.filter((c) => c.passed === false).map((c) => c.key).sort();
    assert.deepStrictEqual(keys, ['BOUNCER_PORT', 'TENANT_DATABASE_URL']);
  });
});

describe('defaultListener: control pair (quiet)', () => {
  it('the default is the port the app listens on', async () => {
    assert.deepStrictEqual(await listenerChecks({ 'src/server.js': SERVER }), []);
  });

  it('a compose ports entry makes the default a served port', async () => {
    const f = await listenerChecks({
      'docker-compose.yml': 'services:\n  pgbouncer:\n    image: pgbouncer\n    ports:\n      - "6432:6432"\n',
      'src/tenant.js': "module.exports = process.env.POSTGRES_BOUNCER_PORT ?? 6432;\n",
    });
    assert.deepStrictEqual(f, []);
  });

  it('a unit file ListenStream makes the default a served port', async () => {
    const f = await listenerChecks({
      'deploy/bouncer.socket': '[Socket]\nListenStream=6432\n',
      'deploy/bouncer.service': '[Service]\nExecStart=/bin/true\n',
      'src/tenant.js': "module.exports = process.env.POSTGRES_BOUNCER_PORT ?? 6432;\n",
      'deploy/web.service': '[Service]\nExecStart=/usr/bin/node server.js --port 3000\n',
    });
    assert.deepStrictEqual(f.filter((c) => c.passed === false), []);
  });

  it('a templated unit instance (web@3001) serves the port in its name', async () => {
    const f = await listenerChecks({
      'src/server.js': SERVER,
      'deploy/web@.service': '[Service]\nExecStart=/usr/bin/node server.js --port %i\n',
      'deploy/restart.sh': '# systemctl start web@3001\nPORT_B="${WEB_PORT_B:-3001}"\n',
    });
    assert.deepStrictEqual(f, []);
  });

  it('a stock datastore port is a service the repo consumes, not serves', async () => {
    const f = await listenerChecks({
      'src/server.js': SERVER,
      'src/db.js': "module.exports = process.env.DB_PORT ?? 5432;\n",
    });
    assert.deepStrictEqual(f, []);
  });

  it('a remote URL default is not a local port', async () => {
    const f = await listenerChecks({
      'src/server.js': SERVER,
      'src/api.js': "module.exports = process.env.API_URL ?? 'https://api.example.com:8443/v1';\n",
    });
    assert.deepStrictEqual(f, []);
  });
});

describe('defaultListener: NOT CHECKED', () => {
  it('defaults but no listener anywhere reports not-checked, never a finding or a pass', async () => {
    const f = await listenerChecks({ 'src/tenant.js': "module.exports = process.env.POSTGRES_BOUNCER_PORT ?? 6432;\n" });
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].name, 'env-vars:default-listener:not-checked');
    assert.match(f[0].message, /^NOT CHECKED/);
  });
});
