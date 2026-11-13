'use strict';
/**
 * RULES-LANG item 2: php:unescaped-super reaches the whole output expression
 * (echo / print / printf / `<?=`), not only `echo $_GET[` — and stays quiet
 * when a safe call or numeric cast wraps THAT value.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

describe('php:unescaped-super reaches the whole output expression', () => {
  const fires = [
    "<?php\necho '<p>' . $_GET['name'] . '</p>';\n",
    "<?php\nprint '<b>' . $_POST['a'];\n",
    "<?php\nprintf('<i>%s</i>', $_REQUEST['q']);\n",
    "<?php\necho \"Hi \" . $_COOKIE['n'];\n",
    '<?php\necho "Hello $_GET[name]";\n',
    "<p><?= $_GET['x'] ?></p>\n<?php $a = 1;\n",
    "<?php\necho 'Agent: ' . $_SERVER['HTTP_USER_AGENT'];\n",
    "<?php\necho htmlspecialchars($_GET['a']) . $_GET['b'];\n",
  ];
  const quiet = [
    "<?php\necho '<p>' . htmlspecialchars($_GET['name'], ENT_QUOTES, 'UTF-8') . '</p>';\n",
    "<?php\necho esc_html($_GET['x']);\n",
    "<?php\necho esc_attr($_POST['x']);\n",
    "<?php\necho htmlentities($_GET['a']) . '|' . intval($_GET['b']);\n",
    "<?php\necho (int) $_GET['n'];\n",
    "<?php\necho 'Server: ' . $_SERVER['SERVER_NAME'];\n",
    "<?php\n$id = $_GET['id'];\necho 'done';\n",
    '<?php\n$msg = "echo $_GET[x] is unsafe";\n',
  ];
  for (const src of fires) {
    it(`fires: ${JSON.stringify(src.split('\n').find((l) => /echo|print|<\?=/.test(l)))}`, () => {
      assert.equal(found('php', src, 'unescaped-super').length, 1);
    });
  }
  for (const src of quiet) {
    it(`quiet: ${JSON.stringify(src.split('\n').find((l) => /echo|\$msg|\$id/.test(l)))}`, () => {
      assert.equal(found('php', src, 'unescaped-super').length, 0);
    });
  }
});
