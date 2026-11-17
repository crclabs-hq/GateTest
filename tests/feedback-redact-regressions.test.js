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
  it('CONTROL: a rule id with no key word main reads, and prose naming one, stay', () => {
    for (const t of ['ci-security:tag-pin:src/a.js:12', 'auth-bypass:idor-shadow:app/routes/a.js', 'The secrets:token finding is wrong']) assert.strictEqual(r(t), t);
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

// Review of aaf1c038 (comment 5feb1885): a name-shaped tail is not evidence of code. A value under a
// code root, a call or an index is left alone only when its last name is made of known words.
describe('B1: a code root keeps only a value whose last name is made of known words', () => {
  for (const [input, secret] of [
    ['password = this.hunterhunter', 'hunterhunter'], ['password = config.correcthorsebatterystaple', 'correcthorse'],
    ['password = config.correct_horse_battery_staple', 'correct_horse'], ['password = env.CORRECT_HORSE_BATTERY', 'CORRECT_HORSE'],
    ['password = opts.CorrectHorseBattery', 'CorrectHorse'], ['password = this.letmein', 'letmein'], ['password = self.trustno', 'trustno'],
    ['password = config.sunshine', 'sunshine'], ['api_key = settings.monkeymonkey', 'monkeymonkey'], ['token = config.qwertyuiopasdf', 'qwertyuiop'],
    ['password = config.a.b.c.sunshine', 'sunshine'], ['password = request.sunshinedragon', 'sunshinedragon'],
    ['password = config.hunter_password', 'hunter_password'], ['token = ${sunshine}', 'sunshine'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  for (const t of [
    'password = this.name', 'password = config.password', 'password = process.env.DB_PASSWORD', 'secret = env.STRIPE_SECRET_KEY',
    'token = this.accessToken', 'token = opts.authToken,', 'password = config.db.password', 'secret = req.body.secret',
    'password = this.username', 'token = process.env.DATABASE_URL', 'key = options.key', 'token=${API_TOKEN}', 'password: $DB_PASSWORD',
  ]) it(`QUIET: ${t}`, () => assert.strictEqual(r(t), t));
});

describe('B2: a call or index is code only when the callee is an accessor of the key', () => {
  for (const [input, secret] of [
    ['password = getPasswordhunterhunter()', 'hunterhunter'], ['password = passwordhunter()', 'passwordhunter'],
    ['token = tokenletmeinplease[i]', 'letmeinplease'], ['SECRET==secretadministrator[i]', 'administrator'],
    ['password = getSunshine()', 'getSunshine'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  for (const t of ['password = getPassword()', 'secret = readSecret()', 'token = tokens[i]', 'let session = getSession()', 'secret = secrets[key]', 'token = getAccessToken()']) {
    it(`QUIET: ${t}`, () => assert.strictEqual(r(t), t));
  }
});

describe('B3: `module:key:word` is a key with its value unless it reads as a rule id', () => {
  for (const [input, secret] of [
    ['secrets:password:hunterhunter', 'hunterhunter'], ['secrets:token:letmeinplease', 'letmeinplease'],
    ['auth-bypass:password:hunterhunter', 'hunterhunter'], ['see secrets:token:sunshine-rainbow', 'sunshine-rainbow'], ['secrets:api_key:sunshine', 'sunshine'],
    // Review of ac4784dc: a word after a rule-shaped name is still the key's value.
    ['secrets:hardcoded-password:idor-shadow', 'idor-shadow'], ['auth-bypass:token-reuse:idor-shadow', 'idor-shadow'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
});

// Review of ac426e75: a path after a rule name main reads as a key is that key's value, as main
// has it. Each of these was kept on ac426e75.
describe('B1 (ac426e75): no path exemption under a key word main redacts', () => {
  for (const [input, secret] of [
    ['secrets:password:abcdef1234/x.py', 'abcdef1234'], ['auth-bypass:token:abcdef1234/x.py', 'abcdef1234'],
    ['cookie-security:session-token:abc12def/a.js', 'abc12def'], ['secrets:hardcoded-password:./hunter2qx7kp9.js', 'hunter2qx7kp9'],
    ['secrets:hardcoded-password:../hunter2/qx7kp9.js', 'qx7kp9'], ['secrets:hardcoded-password:hunter2qx7kp9/x.pem', 'hunter2qx7kp9'],
    ['secrets:hardcoded-password:hunter2qx7kp9/x.key', 'hunter2qx7kp9'], ['secrets:hardcoded-password:hunt/er2a/qx7k/p9zz.js', 'p9zz'],
    ['secrets:hardcoded-password:hunter2/qx7kp9.js', 'qx7kp9'], ['secrets:hardcoded-password:src/hunter2qx7.js', 'hunter2qx7'],
    ['secrets:hardcoded-password:hunter2qx7kp9/x.txt:1:2:3', 'hunter2qx7kp9'], ['secrets:hardcoded-password:src/a.js:12', 'src/a.js'],
    ['secrets:token:src/a.js:12', 'src/a.js'], ['secrets:x-password:letmein99/x.js', 'letmein99'], ['secrets:my-token:Zq9xTr4mWp/a.js', 'Zq9xTr4mWp'],
    ['secrets:hardcoded-password:hun-ter2/qx7-kp9.js', 'kp9'], ['secrets:hardcoded-password:hun_ter2/qx7_kp9.js', 'kp9'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  it('FIRES: a placeholder-shaped bracket main redacts', () => gone('password=<your-sunshinedragon>', 'sunshinedragon'));
});

describe('N1: a prose word is not a value under a strong key; a sentence after a weak key is', () => {
  for (const [input, secret] of [
    ['password: hidden', 'hidden'], ['secret: visible', 'visible'], ['token: always', 'always'], ['password: correct', 'correct'],
    ['password: correct horse battery staple', 'correct'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  it('CONTROL: prose after a weak key, and the IS form, stay', () => {
    for (const t of ['key: sort order wrong', 'auth: false positive', 'The session: expired message looks wrong', 'password is hidden', 'password is required.']) assert.strictEqual(r(t), t);
  });
});

// N2: the fixed point and the second keyed pass, each pinned by several inputs.
describe('the redaction loop reaches a fixed point that needs more than one round', () => {
  for (const [input, secret] of [
    ['password:\n' + Z, Z], ['token =\n\n' + Z, Z], ['"(api_key%3AQRbd7--secret :getToken(' + Z, Z], ['x Qa7--token: ' + Z, Z],
    ['pwd=Q4z9.-secret: ' + Z, Z], ['token=Qx7--password=' + Z, Z], ['api_key=Ab3--secret: ' + Z + ' then Cd4--token: Kp7vWq2zLm', 'Kp7vWq2zLm'],
  ]) it(`FIRES: ${JSON.stringify(input)}`, () => { gone(input, secret); assert.strictEqual(r(r(input)), r(input)); });
});

// N2 (review of aaf1c038): the fixed point, the second keyed pass and the glued-key pass each
// pinned by several inputs, so that weakening one fails more than one or two tests.
describe('pins: a secret that needs a later round, the second keyed pass, or the glued-key pass', () => {
  const ROUNDS = [
    ['{"session: x QSdNpyrZ7` `\n`echo "pwd: ' + Z + '}', Z], ['x password==QWVX37u8KWskF7`\n(mode="write`' + Z + '\n', Z],
    ["--api_key: '${Q8i3fkYCS7'`\n`-mode==${qwertyuiopas}\"", 'qwertyuiopas'], ['\nid-token:sub`Qbi4LsKJvasX97"`\n`mode=>${hunterhunter}', 'hunterhunter'],
  ];
  // A value cut before a glued key, where a prose pass would otherwise take the key's head first.
  const SECOND_PASS = [
    ['"(token%3AQx7--password :getToken(' + Z, Z], ['"(pwd%3AAb3--secret :getSecret(' + Z, Z], ['"(secret%3DKp7--token :readToken(' + Z, Z],
  ];
  // A secret key glued on after key material inside a value no secret key owns.
  const GLUED = [
    ['-mode%3DQa7-token: read`' + Z, Z], ['-ref%3DKx7-password: write`' + Z, Z], ['-id%3DAb3--secret: sub`' + Z, Z], ['-x%3DQa7-pwd: none`' + Z, Z],
  ];
  for (const [label, rows] of [['round', ROUNDS], ['second pass', SECOND_PASS], ['glued', GLUED]]) {
    for (const [input, secret] of rows) it(`FIRES (${label}): ${JSON.stringify(input)}`, () => gone(input, secret));
  }
  for (const [input, secret] of [
    ['password = getPasswordSunshine()', 'Sunshine'], ['token = readTokenHunter()', 'Hunter'], ['secret = secretsDragon[i]', 'Dragon'],
  ]) it(`FIRES (callee words): ${input}`, () => gone(input, secret));
});

// Review of ac4784dc (C1-C3): each exemption grammar leaked through a new route, so the redactor
// now ends with a safety net built from main's own passes (keepMainRedactions). These are the
// review's examples; each fails on ac4784dc.
describe('C1: an UPPER_SNAKE name is known only when every part is a known word', () => {
  for (const [input, secret] of [
    ['password = env.CORRECT_HORSE_BATTERY_KEY', 'CORRECT_HORSE'], ['password = this.HUNTER_PASSWORD', 'HUNTER'],
    ['password=$ZQ9XKP2MT7VW_PASS', 'ZQ9XKP2MT7VW'], ['password=${BATTERYSTAPLE_SECRET}', 'BATTERYSTAPLE'],
    ['password = process.env.ZQ9XKP2MT7VW_KEY', 'ZQ9XKP2MT7VW'], ['password=${ZQ9XKP2MT7VW_PASS}', 'ZQ9XKP2MT7VW'],
    ['password = env.CORRECTHORSEBATTERYSTAPLE_KEY', 'CORRECTHORSE'], ['token = $HUNTERHUNTER_TOKEN', 'HUNTERHUNTER'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  it('CONTROL: env names made of known words stay', () => {
    for (const t of ['password=process.env.DB_PASSWORD', 'key = env.STRIPE_SECRET_KEY', 'token=${API_TOKEN}', 'password: $DB_PASSWORD', 'url = process.env.DATABASE_URL']) {
      assert.strictEqual(r(t), t);
    }
  });
});

describe('C2: nothing after a call or an index is exempt', () => {
  for (const [input, secret] of [
    ['password = getPassword().hunterhunter', 'hunterhunter'], ['token = tokens[i].' + Z, Z], ['secret = readSecret().letmeinplease;', 'letmeinplease'],
    ['token = tokens[i].value.' + Z, Z], ['password = getPassword()[0].sunshinedragon', 'sunshinedragon'], ['token = getToken(' + Z + ')', Z],
    ['token = tokens[secretword]', 'secretword'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  it('CONTROL: the accessor forms stay', () => {
    for (const t of ['password = getPassword()', 'token = tokens[i]', 'token = this.authToken', 'secret = readSecret()', 'token = getAccessToken()']) assert.strictEqual(r(t), t);
  });
});

describe('C3: a rule id is case-sensitive and needs a real source path', () => {
  for (const [input, secret] of [
    ['secrets:API-KEY:sunshine', 'sunshine'], ['secrets:token:x.see', 'x.see'], ['secrets:Hardcoded-Password:src/a.js', 'src/a.js'],
    ['secrets:hardcoded-password:Zq9xKp2m.js', 'Zq9xKp2m'], ['secrets:token:hunterhunter.js', 'hunterhunter'], ['secrets:API_KEY:sunshine', 'sunshine'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
});

describe('the safety net: what main removes never survives, the readable forms stay', () => {
  it('CONTROL: the readability controls the review named', () => {
    for (const t of ['password = this.name', 'config.password', 'process.env.DB_PASSWORD', 'token = this.authToken', 'getPassword()', 'tokens[i]',
      'value grants `id-token: write` here', 'Authorization: Bearer $TOKEN']) {
      assert.strictEqual(r(t), t);
    }
  });
  for (const [input, secret] of [
    ['password = this.Zq9xKp2mPassword', 'Zq9xKp2m'], ['token: this.hunterToken', 'hunter'], ['password = config.nameZq9xKp2m', 'Zq9xKp2m'],
    ['password = this.user_hunter2', 'hunter2'], ['password = this.passwordhunter', 'passwordhunter'], ['password: string = hunter2xx', 'hunter2xx'],
    ['see.https://user:hunter2pass@host.com/x', 'hunter2pass'], ['foo-https://user:hunter2pass@host.com/x', 'hunter2pass'],
    ['id-token: hunterhunter', 'hunterhunter'], ['id-token: writehunter', 'writehunter'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
});
