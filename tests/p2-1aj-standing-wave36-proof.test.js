'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AccessibilityModule = require('../src/modules/accessibility');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1aj-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1aj-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');

const PROMOTED = ['a11y:html-lang', 'a11y:img-alt', 'a11y:landmark-main'];
const normSlug = (s) => {
  const m = String(s || '').trim().replace(/\.git$/, '').match(/github\.com\/([^/\s]+\/[^/\s]+)/i);
  return (m ? m[1] : String(s || '').trim()).toLowerCase();
};

async function scanFiles(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w36-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    const checks = [];
    const res = {
      addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); },
      addError() {}, addWarning() {}, addInfo() {}, addNotChecked() {}, addSkip() {},
    };
    await new AccessibilityModule().run(res, { projectRoot: dir, getModuleConfig() { return {}; }, get() { return null; } });
    return checks.filter((c) => !c.passed && c.severity !== 'warning' && c.severity !== 'info')
      .map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1aj Wave 36 (GT-F.322) — Accessibility WCAG/EAA standing proof & FP fixes', () => {
  it('promotes a11y:html-lang, a11y:img-alt, a11y:landmark-main to proven standing with synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(LEDGER_PATH, 'utf8');
    assert.equal(fs.readFileSync(LIB_LEDGER_PATH, 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e, `${ruleId} missing from ledger`);
      assert.equal(e.standing, 'proven');
      assert.equal(e.controlPair, true);
      assert.ok(e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} standing bar failed`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), pinned 40-hex SHAs, and >= 10 negative controls', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);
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
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 80);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  // control-pair: a11y:html-lang
  it('a11y:html-lang stays quiet on Svelte/Vue <Html> components and Pandoc $lang$ while flagging bare <html>', async () => {
    const quiet = await scanFiles({
      'src/Email.svelte': '<script>import { Html, Head } from "svelte-email";</script>\n<Html><Head /></Html>\n',
      'templates/doc.html': '<!doctype html>\n<html lang="$lang$"><head><title>t</title></head><body><main>hi</main></body></html>\n',
    });
    assert.deepEqual(quiet.filter((f) => f.ruleId === 'a11y:html-lang'), []);
    const fire = await scanFiles({
      'index.html': '<!doctype html>\n<html><head><title>t</title></head><body><main>hi</main></body></html>\n',
    });
    assert.equal(fire.filter((f) => f.ruleId === 'a11y:html-lang').length, 1);
  });

  // control-pair: a11y:img-alt
  it('a11y:img-alt stays quiet on comments, bare alt, JSX/Svelte spreads, arrow-fn attrs, decorative markers, and <Img> while flagging bare <img>', async () => {
    const quiet = await scanFiles({
      'src/card.tsx': '/** Never renders an <img> tag */\nexport const C = (props) => (<main><img {...props} /><img src="a.png" onError={(e) => e.currentTarget.remove()} alt="Logo" /><Img src="x.png" /></main>);\n',
      'src/Image.svelte': '<img {...rest} {src} /><img {src} {alt} /><img src="d.png" alt />\n',
      'pages/page.html': '<!doctype html><html lang="en"><head><title>t</title></head><body><main><!-- <img src="x.png"> --><img src="d.png" alt><img src="i.png" aria-hidden="true"><img src="p.png" role="presentation"></main></body></html>\n',
    });
    assert.deepEqual(quiet.filter((f) => f.ruleId === 'a11y:img-alt'), []);
    const fire = await scanFiles({
      'pages/bad.html': '<!doctype html><html lang="en"><head><title>t</title></head><body><main><img src="hero.png"></main></body></html>\n',
      'src/Bad.vue': '<template><img :src="avatar" class="avatar" /></template>\n',
    });
    assert.equal(fire.filter((f) => f.ruleId === 'a11y:img-alt').length, 2);
  });

  // control-pair: a11y:landmark-main
  it('a11y:landmark-main stays quiet on SvelteKit/Vue shells, header partials, meta-refresh, single-div mounts, and role=\'main\' while flagging static docs without <main>', async () => {
    const quiet = await scanFiles({
      'src/app.html': '<!doctype html><html lang="en"><head>%sveltekit.head%</head><body><div style="display:contents">%sveltekit.body%</div></body></html>\n',
      'public/vue.html': '<!doctype html><html lang="en"><head><title>v</title></head><body><router-view></router-view></body></html>\n',
      'parts/head.html': '<!doctype html><html lang="en"><head><title>h</title></head><body>\n',
      'redirect.html': '<!doctype html><html lang="en"><head><meta http-equiv="refresh" content="0;url=/new"></head><body><p>Moved</p></body></html>\n',
      'mount.html': '<!doctype html><html lang="en"><head><title>m</title></head><body><div id="demo"></div><script src="app.js"></script></body></html>\n',
      'ok.html': '<!doctype html><html lang="en"><head><title>ok</title></head><body><div role=\'main\'><h1>Hi</h1></div></body></html>\n',
    });
    assert.deepEqual(quiet.filter((f) => f.ruleId === 'a11y:landmark-main'), []);
    const fire = await scanFiles({
      'page.html': '<!doctype html><html lang="en"><head><title>p</title></head><body><!-- <main> --><div><h1>Hello</h1><p>Content</p></div></body></html>\n',
    });
    assert.equal(fire.filter((f) => f.ruleId === 'a11y:landmark-main').length, 1);
  });

  it('a11y:invalid-role stays quiet on PascalCase/custom components, HTML-escaped docs, and ARIA 1.3 roles while flagging bogus/abstract HTML roles', async () => {
    const quiet = await scanFiles({
      'src/Users.tsx': 'export const U = () => <main><UserCard role="admin" /><user-badge role="owner" /><div role="image" aria-label="x" /><span role="mark" /></main>;\n',
      'docs/guide.html': '<!doctype html><html lang="en"><head><title>d</title></head><body><main><code>&lt;div role="bogus"&gt;&lt;/div&gt;</code></main></body></html>\n',
    });
    assert.deepEqual(quiet.filter((f) => f.ruleId === 'a11y:invalid-role'), []);
    const fire = await scanFiles({
      'index.html': '<!doctype html><html lang="en"><head><title>t</title></head><body><main><div role="indicator">x</div><div role="widget">y</div></main></body></html>\n',
    });
    assert.equal(fire.filter((f) => f.ruleId === 'a11y:invalid-role').length, 2);
  });

  it('masks JSX comments inside opening tags without blanking // inside quoted attribute strings', async () => {
    const res = await scanFiles({
      'src/CommentedAlt.tsx': 'export const A = () => (\n  <img\n    // alt="removed"\n    src="hero.png"\n  />\n);\n',
      'src/SlashInAttr.tsx': 'export const B = () => (<main><div title="a // b"><img src="hero.png" /></div><div title={\'c // d\'}><img src="b.png" /></div><div title={`e // f`}><img src="c.png" /></div></main>);\n',
      'src/CommentedRole.tsx': 'export const C = () => (<main><div\n  // role="bogus"\n/><div // role="bogus"\n /></main>);\n',
    });
    assert.equal(res.filter((f) => f.ruleId === 'a11y:img-alt').length, 4);
    assert.deepEqual(res.filter((f) => f.ruleId === 'a11y:invalid-role'), []);
  });
});
