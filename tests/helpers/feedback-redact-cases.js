/**
 * The second review's shapes for feedback-redact, shared by feedback-redact-keyed.test.js and
 * feedback-redact-keyed-third.test.js (whose seeded idempotence check draws on them). Every
 * fixture is built at runtime from pieces (the host's push hook and our own scanner react to a
 * real-looking credential in a diff), and every secret is an obviously fake value.
 */
'use strict';

const PEM_BEGIN = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const PEM_END = '-----END ' + 'RSA PRIVATE KEY-----';
const V = 'hunter2x';
const Z = 'Zq9xTr4m';
const GH = (p) => 'gh' + p + '_' + 'a'.repeat(36);
const SLACK = (p) => 'xox' + p + '-' + '1234567890-abcdefgh';

// [input, the secret that must not survive]
const MUST_GO = [
  // the 14 values the review saw intact
  ['password is ' + V, V], ['--password ' + V, V], ['-u admin:' + V, V], ['pw: ' + V, V],
  ['Cookie: session=' + Z + '; other=1', Z], ['sid=' + Z, Z], ['sessionid=' + Z, Z], ['csrf=' + Z, Z],
  ['otp: 482913', '482913'], ['pin: 482913', '482913'], ['jwt: ' + Z, Z], ['pat=' + Z, Z],
  ['Bearer short', 'short'], ['x' + 'sk_live_' + 'abcdefgh12', 'abcdefgh12'],
  // headers
  ['Authorization: Bearer ' + 'a'.repeat(5), 'aaaaa'], ['Authorization: Bearer ' + 'b'.repeat(300), 'bbbbbbbbbb'],
  ['Authorization: Basic ' + 'dXNlcjpodW50ZXIy', 'dXNlcjpo'], ['authorization=Basic dXNlcjpodW50ZXIy', 'dXNlcjpo'],
  // connection URLs
  ['postgres://u:' + V + '@h/db', V], ['postgresql://u:' + V + '@h/db', V], ['mysql://u:' + V + '@h/db', V],
  ['mongodb://u:' + V + '@h/db', V], ['mongodb+srv://u:' + V + '@h/db', V], ['redis://u:' + V + '@h:6379', V],
  ['amqp://u:' + V + '@h/v', V], ['redis://:' + V + '@h:6379', V], ['postgres://u:' + Z + '/xTr4m@h/db', 'xTr4m'],
  ['mongodb+srv://u:p' + '@' + V + '@cluster/db', V], ['postgres://u:' + V + '@h/db?x=1', V],
  // CLI flags
  ['--password=' + V, V], ['--token ' + V, V], ['--secret ' + V, V], ['--api-key ' + V, V], ['--api-key=' + V, V],
  ['mysql -u root -p ' + V + ' db', V], ['mysql -u root -p' + V, V], ['redis-cli -p ' + V, V], ['sshpass -p ' + V + ' ssh h', V],
  ['mongo -p ' + V, V], ['curl -u user:' + V + ' https://h/x', V], ['curl --user user:' + V + ' https://h', V],
  ['export NAME_TOKEN=' + V, V], ['export NAME_TOKEN="' + V + '"', V],
  // values in YAML, single quotes and backticks
  ['password: ' + V, V], ["password: '" + V + " two'", V], ['password: `' + V + ' two`', V], ['secret: `' + V + '`', V], ["token='" + V + "'", V],
  // prose
  ['password was ' + V, V], ['the token is ' + V, V], ['my secret is ' + V + '.', V], ['password is "' + V + ' two"', V],
  // vendors
  [GH('p'), 'aaaaaaaaaaaa'], [GH('o'), 'aaaaaaaaaaaa'], [GH('s'), 'aaaaaaaaaaaa'], [GH('u'), 'aaaaaaaaaaaa'],
  ['github_pat_' + 'a'.repeat(30), 'aaaaaaaaaa'], [SLACK('b'), '1234567890'], [SLACK('p'), '1234567890'], [SLACK('a'), '1234567890'],
  [SLACK('r'), '1234567890'], [SLACK('s'), '1234567890'], ['sk_live_' + 'abcdefgh1234', 'abcdefgh'], ['rk_live_' + 'abcdefgh1234', 'abcdefgh'],
  ['sk_test_' + 'abcdefgh1234', 'abcdefgh'], ['AKIA' + 'ABCDEFGHIJKLMNOP', 'ABCDEFGHIJ'], ['AIza' + 'Sy' + 'a'.repeat(33), 'aaaaaaaaaa'],
  ['sk-' + 'a1b2c3d4e5'.repeat(2), 'a1b2c3d4e5'], ['gtmcp_' + 'a1b2c3d4e5'.repeat(2), 'a1b2c3d4e5'],
  // URL queries
  ['https://h/x?token=' + V, V], ['https://h/x?a=1&access_token=' + V, V], ['https://h/x?a=1&api_key=' + V, V], ['https://h/x?a=1&sig=' + V, V],
  // key names
  ['apiKey = ' + V, V], ['api-key: ' + V, V], ['API_KEY=' + V, V], ['secretKey: ' + V, V], ['access_token=' + V, V], ['refresh_token: ' + V, V],
  ['auth=' + V, V], ['authorization: ' + V, V], ['pwd=' + V, V], ['passwd=' + V, V], ['passphrase: ' + V, V], ['private_key=' + V, V],
  ['session: ' + V, V], ['xsrf=' + V, V], ['jwt=' + V, V], ['cookie: a=' + V + '; b=2', V],
];

// The quiet side: each of these must come back byte for byte.
const MUST_STAY = [
  'keyboard', 'tokenizer', 'secretary', 'passport', 'authority', 'author', 'monkey', 'passenger', 'passed', 'pinned', 'pinch', 'spin',
  'patch', 'pattern', 'session started', 'key={item.id}', 'const token = tokens[i]', 'tokenBucket.take()', 'page=2',
  'the password field is required', 'password is required', 'token is missing', 'pin the dependency', 'hardcoded password in src/x.js:12',
  '| rule | file | line |', '| auth | src/auth/login.js | 12 |', 'see src/auth/login.js:12: bad', 'src/auth.js:12: bad', 'a path /auth/ here', 'inside the box',
  'id 123e4567-e89b-12d3-a456-426614174000 here', 'password was wrong', 'token is not set',
  'the pin is too weak', 'secret is expired', 'Basic usage guide', 'the bearer token header', 'use the --token flag', 'mysql -h host -P 3306',
  'const s = session.get()', 'user = getUser(token)',
];

module.exports = { PEM_BEGIN, PEM_END, V, Z, MUST_GO, MUST_STAY };
