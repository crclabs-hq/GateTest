'use strict';
// Control pair for the Database-URL scheme list: `postgresql://`, `mongodb+srv://`,
// `rediss://`, `mariadb://` and `amqps://` carry a credential exactly as
// `postgres://` does and must fire; variable references, placeholder users and
// credential-less loopback/service URLs stay quiet, as they do for `postgres://`.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecretsModule = require('../src/modules/secrets');

describe('secrets: Database URL schemes', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dburl-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function dbFindings(url) {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(tmp, 'config.js'), `const u = '${url}';\n`);
    const checks = [];
    const result = { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
    await new SecretsModule().run(result, { projectRoot: tmp });
    return checks.filter((c) => c.passed === false && /Database URL/i.test(JSON.stringify(c)));
  }

  for (const url of [
    'postgresql://app:Sup3rS3cretPw@db.internal:5432/prod',
    'mongodb+srv://u:p4ssw0rdLong@c.x.net/db',
    'rediss://:longpassword123@host:6380',
    'mariadb://app:Sup3rS3cretPw@db.internal:3306/prod',
    'amqps://app:Sup3rS3cretPw@mq.internal:5671/vh',
    // control for the two exemptions below: a literal beside an expansion, and a
    // socket-form URL that DOES carry a password, still fire.
    'postgresql://app:Sup3rS3cret${X:-a}Pw@db.internal:5432/prod',
    'postgresql://app:Sup3rS3cretPw@/prod?host=%2Frun%2Fpostgresql',
    // a default that is itself the password is judged as the value
    'postgres://${U:-a}:${P:-Hunter2RealPw}@db.internal/db',
    'postgres://u:${P:-RealPassw0rd123}@db.internal/db',
    'postgres://u:${P-RealPassw0rd123}@db.internal/db',
    // a password in the query string is a credential, whatever the userinfo says
    'postgresql://role@/db?password=Hunter2Real&host=/run/pg',
    'postgresql://role@/db?host=/run/pg&pwd=Hunter2Real',
    'rediss://host.internal:6379?password=Hunter2Real',
    'redis://host.internal:6379?password=Hunter2Real',
    'amqps://mq.internal:5671?pass=Hunter2Real',
    'redis://localhost:6379?password=Hunter2Real',
    // nested defaults: the innermost literal is the value
    'postgres://u:${P:-${Q:-RealPw99}}@db.internal/db',
    // every expansion operator yields its word as a value
    'postgres://u:${P:=RealPw99}@db.internal/db',
    'postgres://u:${P=RealPw99}@db.internal/db',
    'postgres://u:${P:+RealPw99}@db.internal/db',
    'postgres://u:${P+RealPw99}@db.internal/db',
    'postgres://u:${P:?RealPw99}@db.internal/db',
    'postgres://u:${P?RealPw99}@db.internal/db',
    // a real password that merely CONTAINS a placeholder word
    'postgres://u:${P:-changeme2024!}@db.internal/db',
    'postgres://u:${P:-Hunter2_todo}@db.internal/db',
    'postgres://u:changeme2024!@db.internal/db',
    'rediss://host.internal:6379?password=changeme2024!',
    // query parameter names are decoded and matched by suffix
    'postgresql://role@/db?pass%77ord=Hunter2Real&host=/run/pg',
    'postgresql://role@/db?sslpassword=Hunter2Real&host=/run/pg',
    'rediss://host.internal:6379?sslpassword=Hunter2Real',
  ]) {
    it(`fires: ${url.split('//')[0]}// with a real credential, and the finding never prints the password`, async () => {
      const f = await dbFindings(url);
      assert.strictEqual(f.length, 1, JSON.stringify(f));
      const out = JSON.stringify(f);
      for (const secret of ['Sup3rS3cretPw', 'p4ssw0rdLong', 'longpassword123']) {
        assert.ok(!out.includes(secret), `finding leaked ${secret}`);
      }
    });
  }

  for (const url of [
    'postgresql://${DB_USER}:${DB_PASS}@host/db',
    'postgresql://user:password@localhost/db',
    'postgres://user:password@localhost/db',
    'postgresql://localhost/db',
    'postgres://localhost/db',
    'rediss://redis:6379',
    'amqps://rabbit:5671',
    // our own docker-compose.yml:44 and scripts/new-box/bootstrap.sh:248
    'postgresql://${POSTGRES_USER:-gatetest}:${POSTGRES_PASSWORD:-gatetest}@postgres:5432/${POSTGRES_DB:-gatetest}?sslmode=disable',
    'postgresql://%s@/%s?host=%%2Fvar%%2Frun%%2Fpostgresql',
    // empty / placeholder defaults and placeholder query passwords stay references
    'postgres://${U:-a}:${P:-changeme}@db.internal/db',
    'postgres://${U:-a}:${P:-}@db.internal/db',
    'postgres://${U:-a}:${P-password}@db.internal/db',
    'postgresql://role@/db?password=${DB_PASS}&host=/run/pg',
    'rediss://host.internal:6379?password=changeme',
    'redis://redis:6379?db=1',
    // whole-value placeholders in every expansion form, nested and in userinfo
    'postgres://u:${P:-${Q:-changeme}}@db.internal/db',
    'postgres://u:${P:=changeme}@db.internal/db',
    'postgres://u:${P:+xxx}@db.internal/db',
    'postgres://u:${P:?your_password_here}@db.internal/db',
    'postgres://u:changeme@db.internal/db',
    'postgres://u:your_password_here@db.internal/db',
    'rediss://host.internal:6379?pass%77ord=changeme',
  ]) {
    it(`quiet: ${url}`, async () => {
      assert.deepStrictEqual(await dbFindings(url), []);
    });
  }
});
