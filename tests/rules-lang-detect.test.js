'use strict';
/**
 * RULES-LANG item 5: a detection test for every rule ruby, php, csharp, kotlin
 * and swift advertise — the line that fires and the idiom beside it that must
 * stay quiet (Doctrine #3). Info rules are failing checks of severity 'info'
 * (see rules-lang-info.test.js).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

/** [language, rule, severity, source that fires, source that must stay quiet] */
const RULES = [
  ['ruby', 'eval', 'error', 'eval(user_code)\n', "eval('1 + 1')\nobj.instance_eval(&block)\n"],
  ['ruby', 'system-interp', 'error', 'system("ls #{dir}")\n', 'system("ls", dir)\n'],
  ['ruby', 'rescue-all', 'warning', 'begin\n  go\nrescue => e\n  log(e)\nend\n', 'begin\n  go\nrescue ArgumentError => e\n  log(e)\nend\n'],
  ['ruby', 'puts-in-lib', 'info', 'puts "debug"\n', 'logger.info("debug")\n'],
  ['php', 'eval', 'error', '<?php\neval($code);\n', '<?php\n$redis->eval($lua);\n'],
  ['php', 'mysql-legacy', 'error', '<?php\n$r = mysql_query($q);\n', '<?php\n$r = mysqli_query($c, $q);\n'],
  ['php', 'unescaped-super', 'error', "<?php\necho $_GET['m'];\n", "<?php\necho htmlspecialchars($_GET['m'], ENT_QUOTES, 'UTF-8');\n"],
  ['php', 'var-dump', 'warning', '<?php\nvar_dump($x);\n', '<?php\n$log->debug($x);\n'],
  ['csharp', 'console-writeline', 'info', 'Console.WriteLine(x);\n', '_logger.LogInformation(x);\n'],
  ['csharp', 'catch-all', 'error', 'try { Run(); } catch (Exception) { }\n', 'try { Run(); } catch (Exception e) { _log.Error(e); }\n'],
  ['csharp', 'catch-exception', 'warning', 'try { Run(); } catch (Exception e) { _log.Error(e); }\n', 'try { Run(); } catch (IOException e) { _log.Error(e); }\n'],
  ['kotlin', 'not-null-assert', 'warning', 'val n = user!!.name\n', 'val n = user?.name ?: ""\nif (a != b) go()\n'],
  ['kotlin', 'println-in-lib', 'info', 'println("x")\n', 'logger.info("x")\n'],
  ['kotlin', 'todo-call', 'error', 'fun f() { TODO("later") }\n', 'val s = "TODO list"\n'],
  ['swift', 'fatal-error', 'warning', 'func f() { fatalError("no") }\n', 'func f() throws { throw Failure.no }\n'],
  ['swift', 'force-try', 'warning', 'let d = try! decode(x)\n', 'let d = try? decode(x)\n'],
  ['swift', 'force-unwrap', 'info', 'let n = user!.name\n', 'let n = user?.name\nif a != b { go() }\n'],
  ['swift', 'print-in-lib', 'info', 'print("x")\n', 'logger.info("x")\n'],
];

describe('every advertised rule fires on its line and stays quiet beside the idiom', () => {
  for (const [lang, rule, severity, fires, quiet] of RULES) {
    it(`${lang}:${rule} (${severity})`, () => {
      const hit = found(lang, fires, rule);
      assert.equal(hit.length, 1, `${lang}:${rule} must fire exactly once on its line`);
      assert.equal(hit[0].severity, severity);
      assert.equal(found(lang, quiet, rule).length, 0, `${lang}:${rule} must stay quiet on the idiom`);
    });
  }
});
