/**
 * feedback-redact: the five shapes the review of cfcf708a found leaking (L1-L5), each a secret
 * main 466c9255 redacts, plus the pin on the whole-marker rule (a value that only starts with a
 * marker still holds secret text). Every secret here is synthetic.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { redactFeedbackText: r } = require('../website/app/lib/feedback-redact');

const Z = 'Zq9xTr4mPw';

function gone(input, secret, want) {
  const out = r(input);
  assert.ok(!out.includes(secret), `leaked ${secret} in: ${out}`);
  if (want !== undefined) assert.strictEqual(out, want);
}

describe('L1: a key after a single dash, and `--key:`, is redacted', () => {
  for (const [input, want] of [
    ['./app -password=' + Z + ' -v', './app -password=[redacted] -v'],
    ['vault login -token=' + Z, 'vault login -token=[redacted]'],
    ['-api_key=' + Z, '-api_key=[redacted]'],
    ['--password: ' + Z, '--password: [redacted]'],
    ['--pwd: ' + Z, '--pwd: [redacted]'],
    ['run "-secret=' + Z + '" now', undefined],
  ]) it(`FIRES: ${input}`, () => gone(input, Z, want));
  it('CONTROL: a dash inside a word is not a flag, and a flag with no value stays', () => {
    for (const t of ['a-token-ring of nodes', '-v --verbose', '--token flag', 'x-password is a header name']) assert.strictEqual(r(t), t);
  });
});

describe('L2: a key inside an open quote with the value after the closing quote', () => {
  for (const input of ['echo "token="' + Z, '{"password:"' + Z + '"}', 'echo "password: "' + Z, '{"api_key="' + Z + '"}', "echo 'token='" + Z]) {
    it(`FIRES: ${input}`, () => gone(input, Z));
  }
  it('CONTROL: a key and value both inside the quotes still end at the closing quote', () => {
    assert.strictEqual(r('-e "DB_SECRET=Zq9 xTr4m" img'), '-e "DB_SECRET=[redacted]" img');
  });
});

describe('L3: a code path is judged by its value, not by its root', () => {
  for (const [input, secret] of [
    ['password=this.is.secret99', 'secret99'], ['token: env.' + Z, Z], ['password: this.' + Z, Z],
    ['secret: settings.Zq9xTr4m', 'Zq9xTr4m'], ['password = request.' + Z, Z], ['token: config.' + Z + 'AbCdEf12', Z],
    ['password=env.' + Z, Z], ['api_key = opts.' + Z, Z], ['secret = self.' + Z + ';', Z],
    ['token = config.zqxtrmpwkvbn', 'zqxtrmpwkvbn'], ['password = config.' + 'sk_live_' + 'abcdefgh1234', 'abcdefgh1234'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  for (const t of [
    'password = this.name', 'password = config.password', 'password = process.env.DB_PASSWORD', 'secret = req.body.secret',
    'token = request.token', 'key = options.key', 'password = this.password;', 'secret: settings.SECRET', 'token = this.accessToken',
    'password = config.db.password', 'secret = env.CLIENT_SECRET', 'token = opts.authToken,',
  ]) it(`QUIET: ${t}`, () => assert.strictEqual(r(t), t));
});

describe('L4: a key right after a rule-id prefix', () => {
  for (const input of ['secrets:token=' + Z, 'auth-bypass:password=' + Z, 'secrets:pwd==' + Z, 'secrets:token:' + Z, 'secrets:password: ' + Z]) {
    it(`FIRES: ${input}`, () => gone(input, Z));
  }
  it('CONTROL: a rule id followed by a file path or a rule name stays', () => {
    for (const t of ['secrets:hardcoded-password:src/a.js:12', 'auth-bypass:token:idor-shadow', 'The secrets:token finding is wrong']) assert.strictEqual(r(t), t);
  });
});

describe('L5: `Bearer` never eats a key head', () => {
  for (const [input, want] of [
    ['Bearer password=`' + Z + '`', 'Bearer password=[redacted]'],
    ['Bearer token="' + Z + '"', 'Bearer token=[redacted]'],
    ["Authorization: Bearer api_key='" + Z + "'", undefined],
  ]) it(`FIRES: ${input}`, () => gone(input, Z, want));
  it('CONTROL: a short bearer value, and one ending in `=` padding, still go whole', () => {
    assert.strictEqual(r('Bearer abc123'), '[redacted]');
    assert.strictEqual(r('Bearer dG9rZW4= next'), '[redacted] next');
  });
});

describe('the whole-marker rule: only a value that IS the marker is skipped', () => {
  for (const [input, want] of [
    ['password=[redacted]' + Z, 'password=[redacted]'],
    ['password: [redacted]' + Z, 'password: [redacted]'],
    ['--password=[redacted]' + Z, '--password=[redacted]'],
    ['password is [redacted]' + Z, 'password is [redacted]'],
    ['password: string = [redacted]' + Z, 'password: string = [redacted]'],
    ['token=[redacted-email]Zq9x', 'token=[redacted]'],
    ['pw [redacted]' + Z, 'pw [redacted]'],
    ['password ([redacted]' + Z + ')', 'password ([redacted])'],
    ['mysql -u root -p[redacted]' + Z, 'mysql -u root -p [redacted]'],
    ['curl -u [redacted]:' + Z, 'curl -u [redacted]'],
    ['password - [redacted]' + Z, 'password - [redacted]'],
  ]) it(`FIRES: ${input}`, () => gone(input, Z.slice(0, 4), want));
  it('CONTROL: a marker alone is left as it is', () => {
    for (const t of ['password=[redacted]', 'password: [redacted].', '--password=[redacted]', 'password is [redacted]']) assert.strictEqual(r(t), t);
  });
});

// Shapes the seeded differential fuzz (feedback-redact-differential.test.js) reduced to while L1-L5
// were being closed: each kept a secret main 466c9255 removes.
describe('fuzz-found neighbours of L1-L5', () => {
  for (const input of [
    'Bearer pwd:\'' + Z + '"', 'Bearer secret: "' + Z + ')', 'Bearer TOKEN==read`' + Z + '`', 'Bearer x.token = env.' + Z,
    '--api_key : "' + Z + '.', '--Password = ' + Z, '(access-key: ${' + Z + '}', 'secrets:pwd:...' + Z + ',',
    "'password= tokens[Qa1)\"id-token = self." + Z, '{"TOKEN: this.Qc2pXj4Authorization: Bearer access_key = getToken(' + Z,
    '--passwd=Q4Mkz2A{"id-token: this.' + Z, "'mode: Bearer QuV8K5kuLW7secrets:SECRET=\"process.env." + Z,
    'apikey%3D...Qnk7.access-key:\tsettings.' + Z, 'id-token%3DwriteQ4d7--access-key :write`' + Z,
    'set pwd :none` Qmp7--id-token: \'sub`' + Z, '-name%3DQ9Eg7-Authorization: read`' + Z,
    'Bearer token.actions.githubusercontent.com:' + Z, '"(api_key%3AQRbd7--secret :getToken(' + Z + '"}',
    'x api-key==writeQSaMeuUKeY' + Z + '()',
  ]) it(`FIRES: ${input}`, () => gone(input, Z));
  it('CONTROL: a variable named in a placeholder, and a name glued to a name, stay', () => {
    for (const t of ['token=${API_TOKEN}', 'password: $DB_PASSWORD', 'use `id-token: write` here', 'Access-Control-Allow-Credentials: true']) assert.strictEqual(r(t), t);
  });
});

describe('the cut before a glued key stays bounded on 4000-character inputs', () => {
  for (const [name, text] of Object.entries({
    glued: 'Q7-token:'.repeat(440), valueGlued: 'password=' + 'Q7-token:'.repeat(440), prose: 'pwd ' + 'a7-token:'.repeat(440),
    flag: '--password=' + 'x7-token:'.repeat(440), extension: 'token=' + 'Qx7Authorization:'.repeat(230),
  })) {
    // Measured 6-8 ms per call on the shapes with a key every 9 characters (each key re-reads the
    // rest of its run); the bound leaves room for a slower CI box.
    it(`${name} averages under 25 ms over 100 calls`, () => {
      r(text);
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < 100; i++) r(text);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 100;
      assert.ok(ms < 25, `${name} ${ms} ms per call`);
    });
  }
});
