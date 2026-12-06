const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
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
    test('flags removed mysql_* functions at error severity in production code', () => {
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

      expect(stats).toEqual({ filesScanned: 1, issuesFound: 10 });
      expect(hits).toHaveLength(10);
      expect(hits.map((h) => h.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      for (const hit of hits) {
        expect(hit.passed).toBe(false);
        expect(hit.severity).toBe('error');
        expect(hit.file).toBe('src/legacy_db.php');
        expect(hit.message).toContain('[PHP] mysql_* functions removed in PHP 7');
        expect(hit.suggestion).toContain('PDO');
      }
    });

    test('ignores method calls, static calls, definitions, prefixed names, strings, comments, and mysqli', () => {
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

      expect(stats).toEqual({ filesScanned: 1, issuesFound: 0 });
      expect(findingsFor(result, 'mysql-legacy')).toHaveLength(0);
    });

    test('still flags a real mysql_query() call on the same line after a quoted mention', () => {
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

      expect(hits).toHaveLength(1);
      expect(hits[0].line).toBe(2);
      expect(hits[0].severity).toBe('error');
    });
  });

  describe('php:unescaped-super', () => {
    test('flags unescaped request superglobals across echo, print, printf, and short-echo at error severity', () => {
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

      expect(stats).toEqual({ filesScanned: 2, issuesFound: 7 });
      expect(hits).toHaveLength(7);
      expect(
        hits.filter((h) => h.file === 'src/output.php').map((h) => h.line),
      ).toEqual([2, 3, 4, 5, 6, 7]);
      expect(
        hits.filter((h) => h.file === 'src/view.php').map((h) => h.line),
      ).toEqual([1]);
      for (const hit of hits) {
        expect(hit.passed).toBe(false);
        expect(hit.severity).toBe('error');
        expect(hit.message).toContain('Unescaped request value');
        expect(hit.suggestion).toContain('htmlspecialchars');
      }
    });

    test('flags non-HTML-escaping wrappers and partially escaped output expressions', () => {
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
        ].join('\n') + '\n',
      );

      const result = makeResult();
      runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'unescaped-super');

      expect(hits).toHaveLength(5);
      expect(hits.map((h) => h.line)).toEqual([2, 3, 4, 5, 6]);
      for (const hit of hits) {
        expect(hit.severity).toBe('error');
      }
    });

    test('does not flag properly escaped values, numeric casts, string literals, or comments', () => {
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

      expect(stats).toEqual({ filesScanned: 2, issuesFound: 0 });
      expect(findingsFor(result, 'unescaped-super')).toHaveLength(0);
    });
  });

  describe('php:eval and php:var-dump', () => {
    test('flags bare eval() calls while ignoring Redis methods, method definitions, and quoted text', () => {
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

      expect(hits).toHaveLength(2);
      expect(hits.map((h) => [h.file, h.line, h.severity])).toEqual([
        ['src/danger.php', 2, 'error'],
        ['src/danger.php', 3, 'error'],
      ]);
    });

    test('flags var_dump and print_r at warning severity in production code', () => {
      writeFile(
        tmpDir,
        'src/debug.php',
        ['<?php', 'var_dump($payload);', 'print_r($headers);'].join('\n') + '\n',
      );

      const result = makeResult();
      const stats = runLanguageChecks('php', tmpDir, result);
      const hits = findingsFor(result, 'var-dump');

      expect(stats).toEqual({ filesScanned: 1, issuesFound: 2 });
      expect(hits).toHaveLength(2);
      expect(hits.map((h) => [h.line, h.severity])).toEqual([
        [2, 'warning'],
        [3, 'warning'],
      ]);
    });
  });

  describe('test-scope severity downgrade and runner options', () => {
    test('downgrades errors to warnings and warnings to info inside PHP test files', () => {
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

      expect(stats).toEqual({ filesScanned: 2, issuesFound: 6 });
      expect(findingsFor(result, 'mysql-legacy').map((h) => h.severity)).toEqual([
        'warning',
        'warning',
      ]);
      expect(findingsFor(result, 'unescaped-super').map((h) => h.severity)).toEqual([
        'warning',
        'warning',
      ]);
      expect(findingsFor(result, 'eval').map((h) => h.severity)).toEqual([
        'warning',
        'warning',
      ]);
      expect(findingsFor(result, 'var-dump').map((h) => h.severity)).toEqual([
        'info',
        'info',
      ]);

      const summary = result.checks.find((c) => c.name === 'php:summary');
      expect(summary).toBeDefined();
      expect(summary.passed).toBe(true);
      expect(summary.message).toContain('scanned 2 file(s), 6 issue(s) found, 2 informational note(s)');
    });

    test('handles unknown language key and projects with no PHP files', () => {
      const unknownResult = makeResult();
      const unknownStats = runLanguageChecks('cobol', tmpDir, unknownResult);

      expect(unknownStats).toEqual({ filesScanned: 0, issuesFound: 0 });
      expect(unknownResult.checks).toHaveLength(1);
      expect(unknownResult.checks[0].name).toBe('cobol:unknown-language');
      expect(unknownResult.checks[0].passed).toBe(false);
      expect(unknownResult.checks[0].severity).toBe('warning');

      const emptyResult = makeResult();
      const emptyStats = runLanguageChecks('php', tmpDir, emptyResult);

      expect(emptyStats).toEqual({ filesScanned: 0, issuesFound: 0 });
      expect(emptyResult.checks).toHaveLength(1);
      expect(emptyResult.checks[0].name).toBe('php:no-files');
      expect(emptyResult.checks[0].passed).toBe(true);
      expect(emptyResult.checks[0].message).toBe('No PHP files found in project');
    });

    test('filters files with non-empty incrementalFiles Set and falls back to full scan on empty Set', () => {
      const fileA = writeFile(tmpDir, 'src/a.php', '<?php\nmysql_query($sql);\n');
      writeFile(tmpDir, 'src/b.php', "<?php\necho $_GET['x'];\n");

      const filteredResult = makeResult();
      const filteredStats = runLanguageChecks('php', tmpDir, filteredResult, {
        incrementalFiles: new Set([fileA]),
      });
      expect(filteredStats).toEqual({ filesScanned: 1, issuesFound: 1 });
      expect(findingsFor(filteredResult, 'mysql-legacy')).toHaveLength(1);
      expect(findingsFor(filteredResult, 'unescaped-super')).toHaveLength(0);

      const unmatchedResult = makeResult();
      const unmatchedStats = runLanguageChecks('php', tmpDir, unmatchedResult, {
        incrementalFiles: new Set([path.join(tmpDir, 'src/other.php')]),
      });
      expect(unmatchedStats).toEqual({ filesScanned: 0, issuesFound: 0 });
      expect(unmatchedResult.checks[0].name).toBe('php:no-files');
      expect(unmatchedResult.checks[0].message).toBe('No PHP files changed since base ref');

      const emptySetResult = makeResult();
      const emptySetStats = runLanguageChecks('php', tmpDir, emptySetResult, {
        incrementalFiles: new Set(),
      });
      expect(emptySetStats).toEqual({ filesScanned: 2, issuesFound: 2 });
    });
  });
});
