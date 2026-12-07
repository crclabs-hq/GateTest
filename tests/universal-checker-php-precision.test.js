'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runLanguageChecks } = require('../src/core/universal-checker');

function makeResult() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, meta = {}) {
      checks.push({ name, passed, ...meta });
    },
  };
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  return full;
}

function findingsFor(result, ruleName) {
  const prefix = `php:${ruleName}:`;
  return result.checks.filter((c) => c.name.startsWith(prefix));
}

describe('universal-checker PHP precision (php:mysql-legacy, php:unescaped-super, php:eval)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uc-php-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('php:mysql-legacy', () => {
    it('flags removed mysql_* functions at error severity in production code', () => {
      writeFile(
        tmpDir,
        'src/legacy_db.php',
        [
          '<?php',
          'mysql_connect($host, $user, $pass);',
          'mysql_pconnect($host, $user, $pass);',
          'mysql_query($sql);',
          'mysql_fetch_array($res);',
          'mysql_fetch_assoc($res);',
          'mysql_fetch_field($res);',
          'mysql_fetch_lengths($res);',
          'mysql_fetch_object($res);',
          'mysql_fetch_row($res);',
          '\\mysql_query($sql);',
        ].join('\n') + '\n',
      );

      const result = makeResult();
      const stats = runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'mysql-legacy');

      assert.deepEqual(stats, { filesScanned: 1, issuesFound: 10 });
      assert.equal(hits.length, 10);
      assert.deepEqual(hits.map((h) => h.line), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      for (const hit of hits) {
        assert.equal(hit.passed, false);
        assert.equal(hit.severity, 'error');
        assert.equal(hit.file, 'src/legacy_db.php');
        assert.ok(hit.message.includes('[PHP] mysql_* functions removed in PHP 7'));
        assert.ok(hit.suggestion.includes('PDO'));
      }
    });

    it('ignores method calls, static calls, definitions, prefixed names, strings, comments, and mysqli', () => {
      writeFile(
        tmpDir,
        'src/safe_db.php',
        [
          '<?php',
          '// mysql_query($sql);',
          '/* mysql_connect($h, $u, $p); */',
          '$db->mysql_query($sql);',
          '$this->mysql_fetch_assoc($res);',
          'LegacyDb::mysql_connect($h, $u, $p);',
          'function mysql_query($sql) { return $sql; }',
          'class Adapter {',
          '    public function mysql_fetch_row($res) { return $res; }',
          '}',
          '$cb = $mysql_query($sql);',
          'custom_mysql_query($sql);',
          "$note = 'mysql_query($sql) was removed in PHP 7';",
          '$msg = "Migrate from mysql_connect() to PDO";',
          'mysqli_query($conn, $sql);',
        ].join('\n') + '\n',
      );

      const result = makeResult();
      const stats = runLanguageChecks('php', tmpDir, result);

      assert.deepEqual(stats, { filesScanned: 1, issuesFound: 0 });
      assert.equal(findingsFor(result, 'mysql-legacy').length, 0);
    });

    it('still flags a real mysql_query() call on the same line after a quoted mention', () => {
      writeFile(
        tmpDir,
        'src/mixed_line.php',
        [
          '<?php',
          "$label = 'mysql_query('; $res = mysql_query($sql);",
        ].join('\n') + '\n',
      );

      const result = makeResult();
      runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'mysql-legacy');

      assert.equal(hits.length, 1);
      assert.equal(hits[0].line, 2);
      assert.equal(hits[0].severity, 'error');
    });
  });

  describe('php:unescaped-super', () => {
    it('flags unescaped request superglobals across echo, print, printf, and short-echo at error severity', () => {
      writeFile(
        tmpDir,
        'src/output.php',
        [
          '<?php',
          "echo $_GET['name'];",
          "echo '<p>' . $_GET['greeting'] . '</p>';",
          "print $_POST['bio'];",
          "printf('<p>%s</p>', $_REQUEST['msg']);",
          "echo $_COOKIE['theme'];",
          "echo $_SERVER['REQUEST_URI'];",
        ].join('\n') + '\n',
      );
      writeFile(tmpDir, 'src/view.php', "<?= $_GET['title'] ?>\n");

      const result = makeResult();
      const stats = runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'unescaped-super');

      assert.deepEqual(stats, { filesScanned: 2, issuesFound: 7 });
      assert.equal(hits.length, 7);
      assert.deepEqual(
        hits.filter((h) => h.file === 'src/output.php').map((h) => h.line),
        [2, 3, 4, 5, 6, 7],
      );
      assert.deepEqual(
        hits.filter((h) => h.file === 'src/view.php').map((h) => h.line),
        [1],
      );
      for (const hit of hits) {
        assert.equal(hit.passed, false);
        assert.equal(hit.severity, 'error');
        assert.ok(hit.message.includes('Unescaped request value'));
        assert.ok(hit.suggestion.includes('htmlspecialchars'));
      }
    });

    it('flags non-HTML-escaping wrappers, arbitrary method calls, file-read echo calls, and partially escaped output expressions', () => {
      writeFile(
        tmpDir,
        'src/non_escaping.php',
        [
          '<?php',
          "echo json_encode($_GET['payload']);",
          "echo trim($_POST['name']);",
          "echo strip_tags($_GET['bio']);",
          "echo sanitize_text_field($_POST['title']);",
          "echo htmlspecialchars($_GET['safe'], ENT_QUOTES, 'UTF-8') . $_GET['raw'];",
          'echo file_get_contents($_GET["url"]);',
          'echo readfile($_GET["file"]);',
          'echo file($_GET["file"])[0];',
          'echo $obj->render($_GET["x"]);',
          'echo Foo::raw($_GET["x"]);',
          'echo $obj?->raw($_GET["x"]);',
          'echo Html::tag("div", $_GET["x"]);',
          'echo $view->wrap("<p>" . $_GET["x"] . "</p>");',
          "echo $this->escape($_GET['name']);",
          'echo $wpdb->prepare("SELECT * FROM users WHERE name = %s", $_GET["x"]);',
          'echo $request->query("fallback", $_GET["x"]);',
          'echo $this->db->escape($_GET["x"]);',
          'echo $template->execute($_GET["x"]);',
          'echo $html->e("div", $_GET["x"]);',
          'echo $pdo->query("SELECT " . $_GET["x"])->fetchColumn();',
        ].join('\n') + '\n',
      );

      const result = makeResult();
      runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'unescaped-super');

      assert.equal(hits.length, 20);
      assert.deepEqual(
        hits.map((h) => h.line),
        [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21],
      );
      for (const hit of hits) {
        assert.equal(hit.severity, 'error');
      }
    });

    it('does not flag properly escaped values, strict safe method calls, numeric casts, string literals, or comments', () => {
      writeFile(
        tmpDir,
        'src/safe_output.php',
        [
          '<?php',
          "// echo $_GET['name'];",
          "echo '$_GET[name]';",
          "echo htmlspecialchars($_GET['name'], ENT_QUOTES, 'UTF-8');",
          "echo esc_html($_GET['name']);",
          "echo esc_attr($_POST['label']);",
          "echo $view->escapeHtml($_GET['x']);",
          "echo $view->escape_html($_GET['x']);",
          "echo Html::esc($_GET['x']);",
          "echo $repo->count($_GET['name']);",
          "echo $guard->exists($_GET['id']);",
          "echo $set->has($_GET['k']);",
          "echo $set->contains($_GET['k']);",
          "echo $validator->isValid($_GET['x']);",
          "echo $bag->isEmpty($_GET['x']);",
          "echo (int) $_GET['id'];",
          "echo intval($_GET['page']);",
        ].join('\n') + '\n',
      );
      writeFile(
        tmpDir,
        'src/safe_view.php',
        "<?= htmlspecialchars($_GET['title'], ENT_QUOTES, 'UTF-8') ?>\n",
      );

      const result = makeResult();
      const stats = runLanguageChecks('php', tmpDir, result);

      assert.deepEqual(stats, { filesScanned: 2, issuesFound: 0 });
      assert.equal(findingsFor(result, 'unescaped-super').length, 0);
    });
  });

  describe('php:eval and php:var-dump', () => {
    it('flags bare eval() calls while ignoring Redis methods, method definitions, and quoted text', () => {
      writeFile(
        tmpDir,
        'src/danger.php',
        [
          '<?php',
          'eval($userCode);',
          "$msg = 'eval('; eval($otherCode);",
        ].join('\n') + '\n',
      );
      writeFile(
        tmpDir,
        'src/safe_eval.php',
        [
          '<?php',
          '$redis->eval($lua, [$key], 1);',
          'Redis::eval($lua);',
          'class PhpRedisConnection {',
          '    public function eval($script) { return $script; }',
          '}',
          '$check = str_contains($f, "eval()\'d code");',
        ].join('\n') + '\n',
      );

      const result = makeResult();
      runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'eval');

      assert.equal(hits.length, 2);
      assert.deepEqual(hits.map((h) => [h.file, h.line, h.severity]), [
        ['src/danger.php', 2, 'error'],
        ['src/danger.php', 3, 'error'],
      ]);
    });

    it('flags var_dump and print_r at warning severity in production code', () => {
      writeFile(
        tmpDir,
        'src/debug.php',
        ['<?php', 'var_dump($payload);', 'print_r($headers);'].join('\n') + '\n',
      );

      const result = makeResult();
      const stats = runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'var-dump');

      assert.deepEqual(stats, { filesScanned: 1, issuesFound: 2 });
      assert.equal(hits.length, 2);
      assert.deepEqual(hits.map((h) => [h.line, h.severity]), [
        [2, 'warning'],
        [3, 'warning'],
      ]);
    });
  });

  describe('test-scope severity downgrade and runner options', () => {
    it('downgrades errors to warnings and warnings to info inside PHP test files', () => {
      const fixture = [
        '<?php',
        'mysql_query($sql);',
        "echo $_GET['name'];",
        'eval($snippet);',
        'var_dump($state);',
      ].join('\n') + '\n';

      writeFile(tmpDir, 'tests/LegacyHelper.php', fixture);
      writeFile(tmpDir, 'src/LegacyTest.php', fixture);

      const result = makeResult();
      const stats = runLanguageChecks('php', tmpDir, result);

      assert.deepEqual(stats, { filesScanned: 2, issuesFound: 6 });
      assert.deepEqual(findingsFor(result, 'mysql-legacy').map((h) => h.severity), [
        'warning',
        'warning',
      ]);
      assert.deepEqual(findingsFor(result, 'unescaped-super').map((h) => h.severity), [
        'warning',
        'warning',
      ]);
      assert.deepEqual(findingsFor(result, 'eval').map((h) => h.severity), [
        'warning',
        'warning',
      ]);
      assert.deepEqual(findingsFor(result, 'var-dump').map((h) => h.severity), [
        'info',
        'info',
      ]);

      const summary = result.checks.find((c) => c.name === 'php:summary');
      assert.notEqual(summary, undefined);
      assert.equal(summary.passed, true);
      assert.ok(summary.message.includes('scanned 2 file(s), 6 issue(s) found, 2 informational note(s)'));
    });

    it('handles unknown language key and projects with no PHP files', () => {
      const unknownResult = makeResult();
      const unknownStats = runLanguageChecks('cobol', tmpDir, unknownResult);

      assert.deepEqual(unknownStats, { filesScanned: 0, issuesFound: 0 });
      assert.equal(unknownResult.checks.length, 1);
      assert.equal(unknownResult.checks[0].name, 'cobol:unknown-language');
      assert.equal(unknownResult.checks[0].passed, false);
      assert.equal(unknownResult.checks[0].severity, 'warning');

      const emptyResult = makeResult();
      const emptyStats = runLanguageChecks('php', tmpDir, emptyResult);

      assert.deepEqual(emptyStats, { filesScanned: 0, issuesFound: 0 });
      assert.equal(emptyResult.checks.length, 1);
      assert.equal(emptyResult.checks[0].name, 'php:no-files');
      assert.equal(emptyResult.checks[0].passed, true);
      assert.equal(emptyResult.checks[0].message, 'No PHP files found in project');
    });

    it('filters files with non-empty incrementalFiles Set and falls back to full scan on empty Set', () => {
      const fileA = writeFile(tmpDir, 'src/a.php', '<?php\nmysql_query($sql);\n');
      writeFile(tmpDir, 'src/b.php', "<?php\necho $_GET['x'];\n");

      const filteredResult = makeResult();
      const filteredStats = runLanguageChecks('php', tmpDir, filteredResult, {
        incrementalFiles: new Set([fileA]),
      });
      assert.deepEqual(filteredStats, { filesScanned: 1, issuesFound: 1 });
      assert.equal(findingsFor(filteredResult, 'mysql-legacy').length, 1);
      assert.equal(findingsFor(filteredResult, 'unescaped-super').length, 0);

      const unmatchedResult = makeResult();
      const unmatchedStats = runLanguageChecks('php', tmpDir, unmatchedResult, {
        incrementalFiles: new Set([path.join(tmpDir, 'src/other.php')]),
      });
      assert.deepEqual(unmatchedStats, { filesScanned: 0, issuesFound: 0 });
      assert.equal(unmatchedResult.checks[0].name, 'php:no-files');
      assert.equal(unmatchedResult.checks[0].message, 'No PHP files changed since base ref');

      const emptySetResult = makeResult();
      const emptySetStats = runLanguageChecks('php', tmpDir, emptySetResult, {
        incrementalFiles: new Set(),
      });
      assert.deepEqual(emptySetStats, { filesScanned: 2, issuesFound: 2 });
    });
  });
});
