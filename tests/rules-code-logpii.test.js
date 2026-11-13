'use strict';
// Item 8: logPii flags credentials passed as a value, an object property or a shorthand.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const LogPii = require('../src/modules/log-pii');

async function rules(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-logpii-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/auth.js'), code);
    const names = [];
    await new LogPii().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    return names.filter((n) => n === 'sensitive-arg');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('logPii credential values, properties and shorthands (item 8)', () => {
  it('flags credential-bearing object members and member chains', async () => {
    for (const src of [
      "console.log('login', { email, password: pw });",
      "console.log('login', { email, password });",
      "logger.info('t', { token });",
      "logger.info('req', { headers: 1, authorization: req.headers.authorization });",
      "console.log('login', req.body.password);",
      "logger.info('token', req.headers.authorization);",
      "logger.info('key', req.headers['x-api-key']);",
      "logger.debug('c', { 'api-key': key, cvv: card.cvv });",
      "console.log('login', {\n  email,\n  password: pw,\n});",
    ]) {
      assert.deepStrictEqual(await rules(`${src}\n`), ['sensitive-arg'], src);
    }
  });

  it('stays quiet for redacted, boolean, length and unrelated forms', async () => {
    for (const src of [
      "console.log('login', { email, password: '[redacted]' });",
      "console.log('login', { email, password: '***' });",
      "console.log('login', { email, password: redact(pw) });",
      "console.log('login', { email, token: maskToken(t) });",
      "console.log('login', { hasPassword: !!pw, email });",
      "console.log('login', { passwordLength: pw.length, email });",
      "console.log('login', { password: pw ? 'set' : 'unset' });",
      "console.log('login', req.body.password.length);",
      "console.log('login', { email, name, id });",
      "logger.info('h', req.headers['content-type']);",
      "console.log('x', { passwordPolicy: policy, tokenizer: t });",
    ]) {
      assert.deepStrictEqual(await rules(`${src}\n`), [], src);
    }
  });

  it('a call that runs past its line is read only for credential members, not for old interpolation rules', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-logpii-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/out.js'), "console.log(\n  `session ${session}`,\n  props,\n);\nconsole.error(\n  'x',\n  body\n);\n");
      const names = [];
      await new LogPii().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
      assert.deepStrictEqual(names, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
