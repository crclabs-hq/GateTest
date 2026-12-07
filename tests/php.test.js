const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PhpModule = require('../src/modules/php');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('PhpModule — baseline shape', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exposes the expected BaseModule shape', () => {
    const mod = new PhpModule();
    assert.strictEqual(typeof mod.name, 'string');
    assert.ok(mod.name.length > 0);
    assert.strictEqual(typeof mod.description, 'string');
    assert.ok(mod.description.length > 0);
    assert.strictEqual(typeof mod.run, 'function');
  });

  it('runs without throwing on an empty project root', async () => {
    const mod = new PhpModule();
    const result = makeResult();
    await assert.doesNotReject(mod.run(result, { projectRoot: tmp }));
  });
});

// control-pair: php:eval
// 2026-09-05, laravel/framework: 23 of 28 blocking findings were
// `$redis->eval($lua)` — Redis Lua EVAL on a connection, not PHP eval().
describe('PhpModule — eval is the language builtin, not a method', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php-eval-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function evalFindings(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'Thing.php'), `<?php\n${source}\n`);
    const result = makeResult();
    await new PhpModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && /php:eval/.test(c.name));
  }
  it('stays quiet on $redis->eval() and Redis::eval()', async () => {
    assert.deepStrictEqual(await evalFindings('$connection->eval($script, 1, $key);\nRedis::eval($lua);'), []);
  });
  it('still fires on the builtin', async () => {
    assert.strictEqual((await evalFindings('$out = eval($userCode);')).length, 1);
  });
});

describe('PhpModule — a method DEFINITION named eval is not a call', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php-evaldef-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  // The still-fires call here used to be `eval(var_export($value, true).";")`.
  // That is a var_export round-trip, proven harmless since 2026-10-24
  // (tests/php-eval-var-export.test.js, laravel ConfigCacheCommand.php:75),
  // so the call this control keeps firing is a plain eval of a parameter.
  it('public function eval($script, ...) is quiet; a real eval($value) call still fires', async () => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'Conn.php'), '<?php\nclass Conn {\n    public function eval($script, $numberOfKeys, ...$arguments) { return $this->client->eval($script); }\n    public function cache($value) { eval($value); }\n}\n');
    const result = makeResult();
    await new PhpModule().run(result, { projectRoot: tmp });
    const hits = result.checks.filter((c) => !c.passed && /php:eval/.test(c.name));
    assert.strictEqual(hits.length, 1, hits.map((h) => h.name).join(', '));
    assert.strictEqual(hits[0].line, 4);
  });
});

// laravel @cdbd17f7 src/Illuminate/Support/Onceable.php:60 — the word is in a
// string literal: `str_contains($trace[0]['file'] ?? '', 'eval()\'d code')`.
// PHP names a frame "eval()'d code" when the file was eval'd; the code only
// compares text. Corpus: laravel 4 -> 3 blocking.
describe('PhpModule — eval( inside a string literal is text, not a call', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php-evalstr-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function lines(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'T.php'), `<?php\n${source}\n`);
    const result = makeResult();
    await new PhpModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && /php:eval/.test(c.name)).map((c) => c.line);
  }
  it('the laravel line is quiet', async () => {
    assert.deepStrictEqual(await lines(
      "if (str_contains($trace[0]['file'] ?? '', 'eval()\\'d code')) {"), []);
  });
  it('double-quoted and message strings are quiet', async () => {
    assert.deepStrictEqual(await lines('throw new Exception("never call eval() here");'), []);
  });
  it('CONTROL: eval( outside a string still fires', async () => {
    assert.deepStrictEqual(await lines('eval($code);'), [2]);
  });
  it('CONTROL: eval( AFTER a closed string on the same line still fires', async () => {
    assert.deepStrictEqual(await lines("$label = 'x'; eval($_GET['c']);"), [2]);
  });
  it('CONTROL: an apostrophe inside a double-quoted string does not hide a later eval', async () => {
    assert.deepStrictEqual(await lines('echo "it\'s"; eval($input);'), [2]);
  });
  it('CONTROL: eval of a string-concatenated payload still fires', async () => {
    assert.deepStrictEqual(await lines('eval("return " . $_POST["expr"] . ";");'), [2]);
  });
});

// control-pair: php:mysql-legacy
describe('PhpModule — legacy ext/mysql functions removed in PHP 7', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php-mysql-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function mysqlFindings(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'Db.php'), `<?php\n${source}\n`);
    const result = makeResult();
    await new PhpModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && /php:mysql-legacy/.test(c.name));
  }
  it('stays quiet on mysqli_*, PDO, comments, and string literals', async () => {
    const safe = [
      '$conn = mysqli_connect($host, $user, $pass, $db);',
      '$res = mysqli_query($conn, "SELECT 1");',
      '$row = mysqli_fetch_assoc($res);',
      '$pdo = new PDO($dsn, $user, $pass);',
      '// legacy: mysql_query($sql);',
      '$msg = "Migrate away from mysql_connect() and mysql_query()";',
    ].join('\n');
    assert.deepStrictEqual(await mysqlFindings(safe), []);
  });
  it('fires on mysql_connect, mysql_query, and mysql_fetch_* calls', async () => {
    const vuln = [
      '$link = mysql_connect($host, $user, $pass);',
      '$res = mysql_query("SELECT * FROM users", $link);',
      '$row = mysql_fetch_array($res);',
    ].join('\n');
    assert.strictEqual((await mysqlFindings(vuln)).length, 3);
  });
});
