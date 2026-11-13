'use strict';
/**
 * RULES-LANG item 2: php:unescaped-super fires when a request VALUE can flow
 * into echo / print / printf / `<?=` output (anywhere in the expression, and
 * in an echoed heredoc), and stays quiet when only a predicate, a measure, a
 * comparison or a ternary CONDITION reads the superglobal. Every quiet case
 * has its dangerous twin beside it.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

const php = (body) => `<?php\n${body}\n`;

/** [quiet source, dangerous twin] */
const PAIRS = [
  ['<input type=checkbox <?= isset($_POST[\'a\']) ? \'checked\' : \'\' ?>>\n', '<input value="<?= $_POST[\'a\'] ?>">\n'],
  [php("echo isset($_GET['a']) ? 'yes' : 'no';"), php("echo isset($_GET['a']) ? $_GET['a'] : '';")],
  [php("echo !empty($_GET['q']) ? 'has' : 'none';"), php("echo !empty($_GET['q']) ? $_GET['q'] : 'none';")],
  [php("echo empty($_GET['q']) ? 'none' : 'has';"), php("echo empty($_GET['q']) ? 'none' : $_GET['q'];")],
  [php("echo in_array($_GET['a'], $allowed) ? 'y' : 'n';"), php("echo in_array($_GET['a'], $allowed) ? $_GET['a'] : 'n';")],
  [php("echo strlen($_GET['a']);"), php("echo trim($_GET['a']);")],
  [php('echo count($_POST);'), php('echo json_encode($_POST);')],
  [php("echo array_key_exists('a', $_GET) ? 1 : 0;"), php("echo array_key_exists('a', $_GET) ? $_GET['a'] : 0;")],
  [php("print(isset($_GET['a']) ? 1 : 0);"), php("print(isset($_GET['a']) ? $_GET['a'] : 0);")],
  [php("echo json_encode(['ok' => isset($_GET['a'])]);"), php("echo json_encode(['v' => $_GET['a']]);")],
  [php("echo $_GET['tab'] == 'x' ? 'active' : '';"), php("echo $_GET['tab'] ?? '';")],
  [php("echo 'x' !== $_GET['tab'] ? 'a' : 'b';"), php("echo $_GET['tab'] . 'x';")],
  [php("echo is_numeric($_GET['n']) ? 'num' : 'nan';"), php("echo strip_tags($_GET['n']);")],
  [php("echo mb_strlen($_POST['t']) > 3 ? 'long' : 'short';"), php("echo sanitize_text_field($_POST['t']);")],
  [php("echo (bool) $_GET['a'] ? 'on' : 'off';"), php("echo (string) $_GET['a'];")],
  [php("echo !$_GET['a'] ? 'off' : 'on';"), php('echo "Hi $_GET[a]";')],
  // The condition of a ternary is a boolean whatever punctuation surrounds the value in it
  // (commas, colons, dots inside a call's arguments); the twin puts the value in an output branch.
  [php("echo strpos($_GET['q'], ':') !== false ? 'y' : 'n';"), php("echo strpos($_GET['q'], ':') !== false ? $_GET['q'] : 'n';")],
  [php("echo strpos($_GET['q'], 'x') !== false ? 'y' : 'n';"), php("echo strpos($_GET['q'], 'x') !== false ? 'y' : $_GET['q'];")],
  [php("echo strpos($_GET['q'], ':') ? 'y' : 'n';"), php("echo strpos($_GET['q'], ':') ? $_GET['q'] : 'n';")],
  [php("echo str_contains($_GET['q'], 'a.b') ? 'y' : 'n';"), php("echo str_contains($_GET['q'], 'a.b') ? 'y' . $_GET['q'] : 'n';")],
  [php("echo str_starts_with($_GET['q'], 'a') ? 'y' : 'n';"), php("echo str_starts_with($_GET['q'], 'a') ? 'y' : ucfirst($_GET['q']);")],
  [php("echo substr_count($_GET['q'], ',') > 1 ? 'y' : 'n';"), php("echo substr_count($_GET['q'], ',') > 1 ? trim($_GET['q']) : 'n';")],
  [php("echo strcmp($_GET['q'], 'a') === 0 ? 'y' : 'n';"), php("echo strcmp($_GET['q'], 'a') === 0 ? $_GET['q'] : 'n';")],
  // nested ternary: the value only in an inner condition vs in an inner output branch
  [php("echo $a ? ($_GET['q'] == 'x' ? 'p' : 'q') : 'z';"), php("echo $a ? ($b ? $_GET['q'] : 'q') : 'z';")],
  [php("echo $a ? 'p' : (isset($_GET['q']) ? 'q' : 'z');"), php("echo $a ? 'p' : (isset($_GET['q']) ? 'q' : $_GET['q']);")],
  // an arbitrary function: in a condition it is a boolean; outside one it may return the value
  [php("echo f($_GET['a'], 'x') ? 'y' : 'n';"), php("echo f($_GET['a'], 'x');")],
  [php("echo $a ? 'y' : '';"), php("echo $a ? g($_GET['q'], 1) : '';")],
  // several echo arguments: a comma matters only at the top level of the argument list
  [php("echo 'a', $c ? 1 : 2, strlen($_GET['q']);"), php("echo 'a', $c ? 1 : 2, $_GET['q'];")],
];

describe('php:unescaped-super — value flow', () => {
  PAIRS.forEach(([quiet, danger], i) => {
    it(`pair ${i + 1}: quiet beside its dangerous twin`, () => {
      assert.equal(found('php', quiet, 'unescaped-super').length, 0, `quiet case fired:\n${quiet}`);
      assert.equal(found('php', danger, 'unescaped-super').length, 1, `dangerous twin missed:\n${danger}`);
    });
  });
});

describe('php:unescaped-super — reach and escapers', () => {
  const fires = [
    "<?php\necho '<p>' . $_GET['name'] . '</p>';\n",
    "<?php\nprint '<b>' . $_POST['a'];\n",
    "<?php\nprintf('<i>%s</i>', $_REQUEST['q']);\n",
    "<?php\necho \"Hi \" . $_COOKIE['n'];\n",
    '<?php\necho "Hello $_GET[name]";\n',
    "<p><?= $_GET['x'] ?></p>\n<?php $a = 1;\n",
    "<?php\necho 'Agent: ' . $_SERVER['HTTP_USER_AGENT'];\n",
    "<?php\necho htmlspecialchars($_GET['a']) . $_GET['b'];\n",
    "<?php\necho json_encode($_GET);\n",
    "<?php\necho <<<EOT\nHello {$_GET['q']}\nEOT;\n",
    "<?php\necho <<<EOT\nHello $_GET[q]\nbye\nEOT;\n",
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
    // a heredoc that is assigned, not echoed, and one already closed above the line
    "<?php\n$t = <<<EOT\nHello {$_GET['q']}\nEOT;\n",
    "<?php\necho <<<EOT\nplain\nEOT;\n$x = \"{$_GET['q']}\";\n",
  ];
  fires.forEach((src) => {
    it(`fires: ${JSON.stringify(src.replace(/\n/g, ' ').slice(0, 70))}`, () => {
      assert.equal(found('php', src, 'unescaped-super').length, 1, src);
    });
  });
  quiet.forEach((src) => {
    it(`quiet: ${JSON.stringify(src.replace(/\n/g, ' ').slice(0, 70))}`, () => {
      assert.equal(found('php', src, 'unescaped-super').length, 0, src);
    });
  });
  it('the message says why json_encode and sanitizers do not make output safe', () => {
    const hit = found('php', "<?php\necho json_encode($_GET);\n", 'unescaped-super')[0];
    assert.match(hit.message, /json_encode/);
    assert.match(hit.message, /do not HTML-escape/);
  });
});
