'use strict';
// Control pair (sazvy #8926): a connection string whose password slot is a
// placeholder is inert, for `user:%s@` and the empty-user `:%s@` alike; a
// placeholder glued to real characters is not a placeholder.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { connectionStringIsInert } = require('../src/core/secret-value-shape');
const SecretsModule = require('../src/modules/secrets');

const mod = new SecretsModule();
const urlIn = (line) => /(?:mongodb|postgres(?:ql)?|mysql|redis):\/\/[^'"`\s]{10,}/i.exec(line)[0];

describe('secrets: template connection strings are inert', () => {
  const quiet = [
    "printf 'REDIS_URL=redis://:%s@127.0.0.1:6379\\n' \"$vpw\"",
    "printf 'DATABASE_URL=postgresql://%s:%s@127.0.0.1:5432/sazvy\\n' sazvy \"$dbpw\"",
    'REDIS_URL=redis://:${REDIS_PASSWORD}@host:6379',
  ];
  for (const line of quiet) {
    it(`quiet: ${line}`, () => {
      assert.strictEqual(connectionStringIsInert(urlIn(line)), true);
      assert.strictEqual(mod._databaseUrlIsPlaceholder(urlIn(line)), true);
    });
  }
  it('quiet: amqps://user:%s@mq:5671', () => {
    assert.strictEqual(connectionStringIsInert('amqps://user:%s@mq:5671'), true);
  });

  const fire = [
    'redis://:hunter2LongRealPw9@10.0.0.5:6379',
    'postgresql://app:S3cr3tPassw0rd!@db:5432/x',
    'redis://:%s9abcd@host',
  ];
  for (const url of fire) {
    it(`fires: ${url}`, () => {
      assert.strictEqual(connectionStringIsInert(url), false);
      if (/^(?:postgres|redis)/.test(url)) assert.strictEqual(mod._databaseUrlIsPlaceholder(url), false);
    });
  }
});
