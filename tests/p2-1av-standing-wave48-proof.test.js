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

const PROMOTED_RULES = ['php:mysql-legacy', 'php:unescaped-super'];
const HONESTLY_HELD_RULES = [
  'php:eval',
  'wp-php:xss-echo',
  'wp-php:rest-open-permission-callback',
  'wp-php:unauth-state-mutation',
  'wp-php:wpdb-sqli',
];

function normSlug(s) {
  const m = String(s || '').match(/github\.com\/([^/\s]+\/[^/\s#?]+)/i);
  return (m ? m[1] : String(s || '')).replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
}

const php = (body) => `<?php\n${body}\n`;

describe('P2.1av Wave 48 standing proof — php:unescaped-super & php:mysql-legacy', () => {
  it('promotes php:unescaped-super and php:mysql-legacy to proven with WLB >= 0.95 and keeps lib/rule-standing.json synced', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json byte-for-byte');
    const ledger = JSON.parse(webRaw);
    const byId = new Map(ledger.rules.map((r) => [r.ruleId, r]));

    for (const ruleId of PROMOTED_RULES) {
      const entry = byId.get(ruleId);
      assert.ok(
        entry && entry.standing === 'proven' && entry.controlPair === true
        && entry.n >= 73 && entry.lowerBound >= 0.95 && (entry.fp / entry.n) <= 0.05
        && entry.distinctRepos >= 50,
        `${ruleId} must meet proven standing bar: ${JSON.stringify(entry)}`,
      );
    }

    for (const ruleId of HONESTLY_HELD_RULES) {
      const entry = byId.get(ruleId);
      assert.ok(
        !entry || entry.standing !== 'proven',
        `${ruleId} must stay honestly held (not proven): ${JSON.stringify(entry)}`,
      );
    }
  });

  it('has zero holdout/real-world overlap, pinned 40-hex SHAs, <= 2 TP per (rule, repo), and clean negative controls', () => {
    const vDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const hSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwRaw = JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8'));
    const rwSet = new Set((Array.isArray(rwRaw) ? rwRaw : (rwRaw.repos || rwRaw.repositories || [])).map((r) => normSlug(r.url || r.repo || r.slug || r)));

    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual([...vDoc.apply].sort(), PROMOTED_RULES);
    assert.ok(vDoc.verdicts.length >= 300);

    const tpCounts = new Map();
    for (const v of vDoc.verdicts) {
      assert.ok(PROMOTED_RULES.includes(v.rule), `unexpected rule: ${v.rule}`);
      const slug = normSlug(v.repo);
      assert.ok(!hSet.has(slug), `holdout overlap: ${v.repo}`);
      assert.ok(!rwSet.has(slug), `real-world.json overlap: ${v.repo}`);
      if (v.verdict === 'real') {
        const k = `${v.rule}\u0000${slug}`;
        const n = (tpCounts.get(k) || 0) + 1;
        assert.ok(n <= 2, `TP cap exceeded: ${k}`);
        tpCounts.set(k, n);
      }
    }

    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 160);
    const owners = new Set();
    for (const r of pDoc.repositories) {
      const slug = normSlug(r.url || r.slug);
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `bad sha for ${r.slug}`);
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
  it('php:unescaped-super control pair + arithmetic coercion, method call, and non-passthrough call regressions', () => {
    const quietCases = [
      php("echo $_GET['offset'] + 6;"),
      php("echo $_GET['id'] - 1;"),
      php("echo 10 - $_GET['page'];"),
      php("echo $_POST['qty'] * 2;"),
      php("echo $floors->getByBuilding($_POST['buildingID']);"),
      php("echo $repo?->findBySlug($_GET['slug']);"),
      php("echo Model::findById($_POST['id']);"),
      php("echo json_encode($service->lookup($_POST['key']));"),
      php("echo file_get_contents($_GET['file']);"),
      php('echo mysql_result(mysql_query("SELECT name FROM t WHERE id=" . $_GET[\'id\']), 0);'),
      php("echo $sValsArray[$_GET['sortBy']];"),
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
      php("echo '<p>' . $_GET['a'] . '</p>';"),
      php("echo $_POST['a'] . ' + 1';"),
      php("echo [$_GET['a']][0];"),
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
    ];
    for (const src of unsafeCases) {
      assert.ok(found('php', src, 'mysql-legacy').length >= 1, `expected >= 1 hit for:\n${src}`);
    }
  });
});
