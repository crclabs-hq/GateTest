'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { found } = require('./rules-lang-helpers');

const ROOT = path.join(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1av-real-world-oss-2026-12-07.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1av-real-world-oss-2026-12-07.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');

const STRENGTHENED_PROVEN_RULES = ['php:mysql-legacy'];
const AUDITED_RULES = ['php:mysql-legacy', 'php:unescaped-super'];
const HONESTLY_HELD_RULES = [
  'php:unescaped-super',
  'php:eval',
  'wp-php:xss-echo',
  'wp-php:rest-open-permission-callback',
  'wp-php:unauth-state-mutation',
  'wp-php:wpdb-sqli',
];
// php:eval earned proven standing in Wave 50 (P2.1ax, 163/165 across 101 repos, lb 0.9569).
const GRADUATED_IN_LATER_WAVES = new Set(['php:eval']);

function normSlug(s) {
  const m = String(s || '').match(/github\.com\/([^/\s]+\/[^/\s#?]+)/i);
  return (m ? m[1] : String(s || '')).replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
}

const php = (body) => `<?php\n${body}\n`;

describe('P2.1av Wave 48 standing proof — php:mysql-legacy strengthening & honest php:unescaped-super audit', () => {
  it('strengthens php:mysql-legacy to proven with WLB >= 0.98, holds php:unescaped-super honestly unproven, and keeps lib/rule-standing.json synced', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json byte-for-byte');
    assert.ok(!webRaw.includes('(undefined)'), 'rule-standing.json must not contain (undefined) provenance');
    const ledger = JSON.parse(webRaw);
    // Floor is 102: GT-S.14 corpus verdicts measured 3 live ruby:eval false positives on rails (fixRef GT-S.14:fp-ruby-eval-cli-runner),
    // so ruby:eval is honestly warning (WLB 0.9154 < 0.95). Same floor as p2-1aw. Control: that demotion is asserted below.
    assert.ok(ledger.counts.proven >= 102, `expected >= 102 proven rules, got ${ledger.counts.proven}`);
    const rubyEval = ledger.rules.find((r) => r.ruleId === 'ruby:eval');
    assert.ok(rubyEval && rubyEval.standing === 'warning' && rubyEval.fp >= 3 && rubyEval.lowerBound < 0.95, `ruby:eval demotion must be backed by measured FPs: ${JSON.stringify(rubyEval)}`);
    const byId = new Map(ledger.rules.map((r) => [r.ruleId, r]));

    for (const ruleId of STRENGTHENED_PROVEN_RULES) {
      const entry = byId.get(ruleId);
      assert.ok(
        entry && entry.standing === 'proven' && entry.controlPair === true
        && entry.n >= 190 && entry.lowerBound >= 0.98 && (entry.fp / entry.n) <= 0.05
        && entry.distinctRepos >= 90,
        `${ruleId} must meet strengthened proven standing bar: ${JSON.stringify(entry)}`,
      );
    }

    const unescapedSuper = byId.get('php:unescaped-super');
    assert.ok(
      unescapedSuper && unescapedSuper.standing === 'unproven' && unescapedSuper.controlPair === true
      && unescapedSuper.n >= 390 && unescapedSuper.lowerBound < 0.95 && unescapedSuper.distinctRepos >= 180,
      `php:unescaped-super must record honest real-world evidence and stay unproven: ${JSON.stringify(unescapedSuper)}`,
    );

    for (const ruleId of HONESTLY_HELD_RULES) {
      const entry = byId.get(ruleId);
      if (GRADUATED_IN_LATER_WAVES.has(ruleId)) {
        assert.ok(
          entry && entry.standing === 'proven' && entry.lowerBound >= 0.95,
          `${ruleId} graduated to proven in a later wave: ${JSON.stringify(entry)}`,
        );
      } else {
        assert.ok(
          !entry || entry.standing !== 'proven',
          `${ruleId} must stay honestly held (not proven): ${JSON.stringify(entry)}`,
        );
      }
    }
  });

  it('has zero holdout/real-world overlap, unique pinned 40-hex SHAs, <= 2 TP per (rule, repo), and clean negative controls', () => {
    const vDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const hSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwRaw = JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8'));
    const rwSet = new Set((Array.isArray(rwRaw) ? rwRaw : (rwRaw.repos || rwRaw.repositories || [])).map((r) => normSlug(r.url || r.repo || r.slug || r)));

    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual([...vDoc.apply].sort(), AUDITED_RULES);
    assert.ok(vDoc.verdicts.length >= 490);

    const tpCounts = new Map();
    const otherRuleRepos = new Set();
    const verdictsDir = path.join(ROOT, 'reliability-corpus', 'verdicts');
    for (const f of fs.readdirSync(verdictsDir)) {
      if (!f.endsWith('.json') || f === 'p2-1av-real-world-oss-2026-12-07.json') continue;
      const otherDoc = JSON.parse(fs.readFileSync(path.join(verdictsDir, f), 'utf8'));
      for (const ov of (Array.isArray(otherDoc) ? otherDoc : (otherDoc.verdicts || []))) {
        if (ov.repo) otherRuleRepos.add(`${ov.rule}\u0000${normSlug(ov.repo)}`);
      }
    }
    for (const v of vDoc.verdicts) {
      assert.ok(AUDITED_RULES.includes(v.rule), `unexpected rule: ${v.rule}`);
      const slug = normSlug(v.repo);
      assert.ok(!hSet.has(slug), `holdout overlap: ${v.repo}`);
      assert.ok(!rwSet.has(slug), `real-world.json overlap: ${v.repo}`);
      assert.ok(!otherRuleRepos.has(`${v.rule}\u0000${slug}`), `cross-wave per-(rule, repo) overlap: ${v.rule} @ ${v.repo}`);
      if (v.verdict === 'real') {
        const k = `${v.rule}\u0000${slug}`;
        const n = (tpCounts.get(k) || 0) + 1;
        assert.ok(n <= 2, `TP cap exceeded: ${k}`);
        tpCounts.set(k, n);
      }
    }

    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 240);
    const owners = new Set();
    const shas = new Set();
    for (const r of pDoc.repositories) {
      const slug = normSlug(r.url || r.slug);
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `bad sha for ${r.slug}`);
      assert.ok(!shas.has(r.sha), `duplicate commit SHA in Wave 48 proof: ${r.sha} (${r.slug})`);
      shas.add(r.sha);
      assert.ok(!hSet.has(slug), `holdout overlap in proof repos: ${r.slug}`);
      assert.ok(!rwSet.has(slug), `real-world.json overlap in proof repos: ${r.slug}`);
      const owner = slug.split('/')[0];
      assert.ok(!owners.has(owner), `duplicate owner in Wave 48 proof: ${r.slug}`);
      owners.add(owner);
    }

    assert.ok(
      pDoc.negativeControls && pDoc.negativeControls.cleanRepos >= 10 && pDoc.negativeControls.falseBlocks === 0,
      `negative controls must be clean: ${JSON.stringify(pDoc.negativeControls)}`,
    );

    const heldIds = new Set((pDoc.rulesHonestlyHeld || []).map((h) => h.ruleId));
    for (const ruleId of HONESTLY_HELD_RULES) {
      assert.ok(heldIds.has(ruleId), `${ruleId} must be recorded in rulesHonestlyHeld`);
    }
  });

  // control-pair: php:unescaped-super
  it('php:unescaped-super control pair + arithmetic coercion, strict safe-method allowlist, and anti-bypass XSS/file-read regressions', () => {
    const quietCases = [
      php("echo $_GET['offset'] + 6;"),
      php("echo $_GET['id'] - 1;"),
      php("echo 10 - $_GET['page'];"),
      php("echo $_POST['qty'] * 2;"),
      php("echo $_GET['total'] / 2;"),
      php("echo $_GET['idx'] % 5;"),
      php("echo $_GET['base'] ** 2;"),
      php("echo $view->escapeHtml($_GET['x']);"),
      php("echo $view->escape_html($_GET['x']);"),
      php("echo Html::esc($_GET['x']);"),
      php("echo $repo->count($_GET['x']);"),
      php("echo $guard->exists($_GET['id']);"),
      php("echo $set->has($_GET['k']);"),
      php("echo $set->contains($_GET['k']);"),
      php("echo $validator->isValid($_GET['x']);"),
      php("echo $bag->isEmpty($_GET['x']);"),
      php('echo mysql_result(mysql_query("SELECT name FROM t WHERE id=" . $_GET[\'id\']), 0);'),
      php("echo $sValsArray[$_GET['sortBy']];"),
      php("echo $this->map[$_GET['k']];"),
      php("echo Map::ITEMS[$_GET['k']];"),
      php("echo _n('one', 'many', $_GET['n']);"),
      php("echo date('Y-m-d', strtotime($_GET['startdate']));"),
      php("echo number_format($_GET['total'], 2);"),
      php("echo html_escape($_GET['start_date']);"),
      php("echo htmlspecialchars($_GET['q'], ENT_QUOTES, 'UTF-8');"),
    ];
    for (const src of quietCases) {
      assert.equal(found('php', src, 'unescaped-super').length, 0, `expected 0 hits for:\n${src}`);
    }

    const unsafeCases = [
      php("echo $_GET['x'];"),
      php("echo $_GET['x'] . 'foo';"),
      php("echo '<p>' . $_GET['a'] . '</p>';"),
      php("echo $_POST['a'] . ' + 1';"),
      php("echo $_GET['x'] .= 'foo';"),
      php("echo ++$_GET['x'];"),
      php("echo $_GET['x']++;"),
      php("echo $_GET['x'] /* comment */;"),
      php("echo /* comment */ $_GET['x'];"),
      php("echo $_GET['x'] // comment"),
      php("echo $_GET[$_POST['x']];"),
      php("echo $_SERVER[$_GET['k']];"),
      php("echo $arr[0] . $_GET['k'];"),
      php("echo [$_GET['a']][0];"),
      php("echo $obj->foo() . $_POST['id'];"),
      php("echo ($obj->foo() . $_POST['id']);"),
      php("echo $obj->foo($_GET['a']) . $_POST['id'];"),
      php("echo Foo::bar() . $_POST['id'];"),
      php("echo $obj->prop . $_POST['id'];"),
      // All 12 Round-1 Hostile Audit method-call XSS payloads must fire:
      php('echo $obj->render($_GET["x"]);'),
      php('echo Foo::raw($_GET["x"]);'),
      php('echo $this->get_option($_GET["x"]);'),
      php('echo $formatter->format($_GET["x"]);'),
      php('echo Str::upper($_GET["x"]);'),
      php('echo Json::encode($_GET["x"]);'),
      php('echo Html::tag("div", $_GET["x"]);'),
      php('echo $obj?->raw($_GET["x"]);'),
      php('echo $this->stripTags($_GET["x"]);'),
      php('echo $view->wrap("<p>" . $_GET["x"] . "</p>");'),
      php('printf("%s", $obj->raw($_GET["x"]));'),
      php('echo $obj->f(str_replace("a","b",$_GET["x"]));'),
      // Round-2 Hostile Audit ambiguous/non-HTML method-call anti-bypass payloads must fire:
      php("echo $this->escape($_GET['x']);"),
      php("echo $this->e($_GET['x']);"),
      php("echo $pdo->query('SELECT * FROM t WHERE id=' . $_GET['id']);"),
      php("echo $db->prepare('SELECT * FROM t WHERE id=' . $_GET['id']);"),
      php('echo $wpdb->prepare("SELECT * FROM users WHERE name = %s", $_GET["x"]);'),
      php('echo $request->query("fallback", $_GET["x"]);'),
      php('echo $this->db->escape($_GET["x"]);'),
      php('echo $template->execute($_GET["x"]);'),
      php('echo $html->e("div", $_GET["x"]);'),
      php('echo $pdo->query("SELECT " . $_GET["x"])->fetchColumn();'),
      // File-read calls echoed with user-controlled paths/URLs must fire:
      php('echo file_get_contents($_GET["url"]);'),
      php('echo readfile($_GET["file"]);'),
      php('echo file($_GET["file"])[0];'),
      php("echo _n($_GET['a'], 'many', 2);"),
      php("echo _n_noop('one', 'many', $_GET['domain']);"),
      php("echo date($_GET['fmt']);"),
      php('echo json_encode($_GET);'),
      php("echo basename($_SERVER['PHP_SELF']);"),
      php("echo trim($_GET['q']);"),
      '<div><?= $_REQUEST[\'name\'] ?></div>\n',
    ];
    for (const src of unsafeCases) {
      assert.ok(found('php', src, 'unescaped-super').length >= 1, `expected >= 1 hit for:\n${src}`);
    }
  });

  // control-pair: php:mysql-legacy
  it('php:mysql-legacy control pair + method call, polyfill definition, and string literal regressions', () => {
    const quietCases = [
      php('$rows = $this->mysql_fetch_all($res);'),
      php('$res = $db->mysql_query($sql);'),
      php('$res = DB::mysql_query($sql);'),
      php('function mysql_connect($h, $u, $p) { return mysqli_connect($h, $u, $p); }'),
      php('function   mysql_connect($h, $u, $p) { return mysqli_connect($h, $u, $p); }'),
      php('function mysql_query($q) { return mysqli_query($GLOBALS["conn"], $q); }'),
      php('$msg = "migrate away from mysql_query() and mysql_connect()";'),
      php('// legacy note: mysql_fetch_assoc() was removed in PHP 7'),
    ];
    for (const src of quietCases) {
      assert.equal(found('php', src, 'mysql-legacy').length, 0, `expected 0 hits for:\n${src}`);
    }

    const unsafeCases = [
      php('$conn = mysql_connect($host, $user, $pass);'),
      php('$conn = @mysql_pconnect($host, $user, $pass);'),
      php('$res = mysql_query("SELECT * FROM users");'),
      php('while ($row = mysql_fetch_array($res)) { echo $row[0]; }'),
      php('$row = mysql_fetch_assoc($res);'),
      php('$row = mysql_fetch_row($res);'),
      php('function mysql_connect($h, $u, $p) { return mysql_connect($h, $u, $p); }'),
      php('function mysql_connect($h, $u, $p) { return mysqli_connect($h, $u, $p); }\n$c = mysql_connect($a, $b, $c);'),
      php("$label = 'mysql_connect('; $c = mysql_connect($a, $b, $c);"),
    ];
    for (const src of unsafeCases) {
      assert.ok(found('php', src, 'mysql-legacy').length >= 1, `expected >= 1 hit for:\n${src}`);
    }
  });
});
