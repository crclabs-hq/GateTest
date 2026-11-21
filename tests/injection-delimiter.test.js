'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { findDelimiterInjection } = require('../src/core/delimiter-injection');
const CrossFileTaint = require('../src/modules/cross-file-taint');
const { makeTempDir } = require('./helpers/tmp-dir');

const wrap = (body) => `function h(req, res, socket) {\n${body}\n}\n`;
const fires = (body) => findDelimiterInjection(wrap(body)).length;

test('FIRES: the UnrealIRCd-shaped echo into a line-delimited socket', () => {
  assert.strictEqual(fires("socket.write('PRIVMSG ' + req.body.nick + '\\r\\n');"), 1);
  assert.strictEqual(fires("const nick = req.body.nick;\nsocket.write(`PRIVMSG ${nick}\\r\\n`);"), 1);
});
test('QUIET: the same value after a CR/LF strip', () => {
  assert.strictEqual(fires("const nick = req.body.nick;\nsocket.write('PRIVMSG ' + nick.replace(/[\\r\\n]/g, '') + '\\r\\n');"), 0);
  assert.strictEqual(fires("let nick = req.body.nick;\nnick = nick.replace(/[\\r\\n]/g, '');\nsocket.write('PRIVMSG ' + nick + '\\r\\n');"), 0);
});
test('QUIET: a constant string to the same sink', () => {
  assert.strictEqual(fires("socket.write('PING :server\\r\\n');"), 0);
});
test('FIRES: a request value set as a response header or in writeHead', () => {
  assert.strictEqual(fires("const v = req.query.v;\nres.setHeader('X-Echo', v);"), 1);
  assert.strictEqual(fires("const v = req.query.v;\nres.writeHead(302, { Location: v });"), 1);
});
test('QUIET: a header value through a known encoder', () => {
  assert.strictEqual(fires("const v = req.query.v;\nres.setHeader('X-Echo', encodeURIComponent(v));"), 0);
  assert.strictEqual(fires("const v = req.query.v;\nres.writeHead(302, { Location: encodeURIComponent(v) });"), 0);
});
test('FIRES: a CSV row appended with a request field; QUIET when wrapped in JSON.stringify', () => {
  assert.strictEqual(fires("const n = req.body.name;\nfs.appendFileSync('a.csv', n + ',x\\n');"), 1);
  assert.strictEqual(fires("const n = req.body.name;\nfs.appendFileSync('a.csv', JSON.stringify(n) + ',x\\n');"), 0);
});
test('QUIET: a write with no line terminator, and a header with a constant', () => {
  assert.strictEqual(fires("const n = req.body.name;\nres.write(n);"), 0);
  assert.strictEqual(fires("res.setHeader('X-Frame-Options', 'DENY');"), 0);
});

test('module: emits injection:delimiter at WARNING, never an error, and skips tests', async () => {
  const dir = makeTempDir('inj-delim-');
  fs.mkdirSync(path.join(dir, 'tests'));
  const src = wrap("socket.write('PRIVMSG ' + req.body.nick + '\\r\\n');");
  fs.writeFileSync(path.join(dir, 'irc.js'), src);
  fs.writeFileSync(path.join(dir, 'tests', 'irc.js'), src);
  const checks = [];
  const result = { addCheck: (name, passed, d) => checks.push({ name, passed, ...d }) };
  await new CrossFileTaint().run(result, { projectRoot: dir });
  const hits = checks.filter((c) => c.name.startsWith('injection:delimiter:'));
  assert.deepStrictEqual(hits.map((h) => [h.name, h.severity, h.passed]), [['injection:delimiter:irc.js:2', 'warning', false]]);
});
