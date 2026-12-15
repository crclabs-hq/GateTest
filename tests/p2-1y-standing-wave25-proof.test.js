'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1y-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1y-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');

const PhpModule = require('../src/modules/php');
const { analyzePhpWordPress } = require('../src/core/ast-php');
const { ruleIdentity } = require('../src/core/rule-identity');

const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function scanPhpFile(relPath, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w25-php-'));
  try {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new PhpModule().run(result, { projectRoot: dir });
    return result.checks.filter((c) => !c.passed).map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1y Wave 25 — PHP rule standing promotion and real-world FP fixes', () => {
  it('promotes php:mysql-legacy to proven and honestly holds php:eval under holdout-w49-2026-11-30 with synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(LEDGER_PATH, 'utf8');
    assert.equal(fs.readFileSync(LIB_LEDGER_PATH, 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    const mysql = ledger.rules.find((r) => r.ruleId === 'php:mysql-legacy');
    assert.ok(mysql, 'php:mysql-legacy missing from ledger');
    assert.equal(mysql.standing, 'proven');
    assert.equal(mysql.controlPair, true);
    assert.ok(mysql.n >= 73 && mysql.lowerBound >= 0.95 && mysql.fp / mysql.n <= 0.05, 'php:mysql-legacy standing bar failed');

    // Note: php:eval earned proven standing in Wave 50 (P2.1ax, 163/165 across 101 repos, lb 0.9569)
    // while strictly preserving both holdout-w49-2026-11-30 and p2-1y false positives.
    const phpEval = ledger.rules.find((r) => r.ruleId === 'php:eval');
    assert.ok(phpEval, 'php:eval missing from ledger');
    assert.notEqual(phpEval.standing, 'unproven');
    assert.equal(phpEval.standing, 'proven');
    assert.equal(phpEval.controlPair, true);
    assert.ok(phpEval.lowerBound >= 0.95, 'php:eval lowerBound must clear 0.95 after Wave 50 while preserving holdout FP');
    assert.ok(Array.isArray(phpEval.judged) && phpEval.judged.some((j) => j.source === 'holdout-w49-2026-11-30' && j.falsePositive > 0), 'holdout-w49-2026-11-30 must be preserved in php:eval judged sources');
    assert.ok(phpEval.judged.some((j) => j.source === 'p2-1y-real-world-oss-2026-12-05'), 'wave 25 judged source must be preserved');
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), and pinned 40-hex SHAs', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['php:eval', 'php:mysql-legacy']);
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  it('php:unescaped-super stays quiet on esc_js, wp_create_nonce, number_format_i18n, _n count arg, subscript lookup, and arithmetic while flagging raw output', async () => {
    const safe = await scanPhpFile('safe.php', '<?php\necho esc_js(sanitize_text_field($_GET["s"]));\necho wp_create_nonce("tok_" . $_REQUEST["c"]);\necho sprintf(_n("1", "%s", $_GET["n"]), number_format_i18n($_GET["n"]));\necho $messages[$_GET["m"]];\necho $_GET["id"] - 1;\n');
    assert.deepEqual(safe.filter((h) => h.ruleId === 'php:unescaped-super'), []);
    const vuln = await scanPhpFile('vuln.php', '<?php\necho $_GET["name"];\necho _n($_GET["single"], "items", 2);\necho _n_noop("1", "%s", $_GET["domain"]);\necho _nx_noop("1", "%s", $_GET["ctx"]);\necho json_encode(["v" => $_GET["x"]]);\n');
    assert.equal(vuln.filter((h) => h.ruleId === 'php:unescaped-super').length, 5);
  });

  it('wp-php:unauth-ajax-mutation stays quiet on hash_hmac, wp_authenticate_username_password, and verify_nonce_* helpers while flagging unguarded nopriv mutations', () => {
    const guarded = analyzePhpWordPress("<?php\nadd_action('wp_ajax_nopriv_c', [$this, 'p']);\nfunction p() { if (hash_hmac('sha512', get_option('t'), wp_salt()) !== $_REQUEST['o']) die(); delete_option('t'); }\nadd_action('wp_ajax_nopriv_a', 'ma');\nfunction ma() { $u = wp_authenticate_username_password(null, $_POST['u'], $_POST['p']); if ($u) wp_set_current_user($u->ID); }\nadd_action('wp_ajax_nopriv_q', 'qs');\nfunction qs() { if (!Sec::verify_nonce_and_permission('q')) return; update_option('q', 1); }\n", 'g.php');
    assert.deepEqual(guarded.findings.filter((f) => f.rule === 'wp-php:unauth-ajax-mutation'), []);
    const unguarded = analyzePhpWordPress("<?php\nadd_action('wp_ajax_nopriv_w', 'ws');\nfunction ws() { delete_option('site_secret'); }\n", 'u.php');
    assert.equal(unguarded.findings.filter((f) => f.rule === 'wp-php:unauth-ajax-mutation').length, 1);
  });

  it('wp-php:wpdb-sqli stays quiet on 1-hop $wpdb->prepare() bound args while flagging format-string taint', () => {
    const safe = analyzePhpWordPress("<?php\nclass F { protected function pt() { return $_GET['t']; } protected function q() { global $wpdb; return (int) $wpdb->get_var($wpdb->prepare('SELECT COUNT(1) FROM wp_posts WHERE post_type = %s', $this->pt())); } }\n", 'sp.php');
    assert.deepEqual(safe.findings.filter((f) => f.rule === 'wp-php:wpdb-sqli'), []);
    const vuln = analyzePhpWordPress("<?php\nclass B { protected function pt() { return $_GET['t']; } protected function q() { global $wpdb; return (int) $wpdb->get_var($wpdb->prepare('SELECT COUNT(1) FROM wp_posts WHERE post_type = ' . $this->pt(), 1)); } }\n", 'vp.php');
    assert.equal(vuln.findings.filter((f) => f.rule === 'wp-php:wpdb-sqli').length, 1);
  });
});
