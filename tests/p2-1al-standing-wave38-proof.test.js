'use strict';

const { describe, it } = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
const { auditSupplyChainDir } = require('../src/core/supply-chain-lock-audit');

const ROOT = path.join(__dirname, '..');
const norm = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
const SHA40 = 'a'.repeat(40);
const SHA512 = 'sha512-v2kDEe57lecTulaDIuNTPy3Ry4gLGJ6Z1O3vE1krgXZNrsQ+LFTGHVxVjcXPs17LhbZVGedAJv8XZ1tvj5FvSg==';

function auditFiles(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w38-sc-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content, 'utf8');
    }
    return auditSupplyChainDir(dir, { includeLicenseSummary: false });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1al Wave 38 — Supply-chain rule standing promotion and real-world FP fixes', () => {
  it('promotes all 3 supply-chain rules to proven standing (WLB >= 0.95) with synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'), webRaw);
    const ledger = JSON.parse(webRaw);
    for (const id of ['dependencies:cleartext-registry-url', 'dependencies:unpinned-vcs-dep', 'dependencies:wildcard-dependency']) {
      const e = ledger.rules.find((r) => r.ruleId === id);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${id} failed standing bar`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), pinned 40-hex SHAs, and >= 10 clean negative controls', () => {
    const vDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1al-real-world-oss-2026-12-05.json'), 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'proofs', 'p2-1al-real-world-oss-2026-12-05.json'), 'utf8'));
    const hold = new Set((JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json'), 'utf8')).repos || []).map((r) => norm(r.url || r.repo || r)));
    const rw = new Set((JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8')).repos || []).map((r) => norm(r.url || r.repo || r.name)));
    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual(vDoc.apply, ['dependencies:cleartext-registry-url', 'dependencies:unpinned-vcs-dep', 'dependencies:wildcard-dependency']);
    const seen = new Map();
    for (const v of vDoc.verdicts) {
      const slug = norm(v.repo);
      assert.ok(!hold.has(slug) && !rw.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (seen.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded: ${v.rule} @ ${v.repo}`);
        seen.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(pDoc.repositories.length >= 100 && pDoc.negativeControls.cleanRepos >= 10 && pDoc.negativeControls.falseBlocks === 0);
    for (const r of pDoc.repositories) assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !hold.has(norm(r.url || r.slug)));
  });

  // control-pair: dependencies:cleartext-registry-url
  it('dependencies:cleartext-registry-url ignores Maven metadata URLs while flagging single-line/adjacent <repository> http:// and cleartext lockfile transport', () => {
    const quiet = auditFiles({ 'pom.xml': '<project><url>http://maven.apache.org</url><licenses><license><url>http://www.gnu.org/licenses/lgpl-2.1.txt</url></license></licenses><repositories><repository><url>https://repo.maven.apache.org/maven2</url></repository></repositories><url>http://trailing.example</url></project>\n' });
    assert.deepEqual(quiet.findings.filter((f) => f.ruleId === 'dependencies:cleartext-registry-url'), []);
    const bad = auditFiles({
      'pom.xml': '<project><repositories><repository><url>http://repo.example.invalid/m2</url></repository></repositories></project>\n',
      'a/pom.xml': '<project><repositories><repository><url>https://safe.example/m2</url></repository><repository><url>http://evil1.example/m2</url></repository></repositories></project>\n',
      'b/pom.xml': '<project><repositories><repository><url>https://safe.example/m2</url>\n</repository><repository>\n<url>http://evil2.example/m2</url></repository></repositories></project>\n',
      'package-lock.json': JSON.stringify({ name: 'a', lockfileVersion: 3, packages: { '': { name: 'a' }, 'node_modules/x': { version: '1.0.0', resolved: 'git://github.com/org/x.git#main', integrity: SHA512 } } }),
    });
    const hits = bad.findings.filter((f) => f.ruleId === 'dependencies:cleartext-registry-url');
    assert.equal(hits.length, 4);
    assert.ok(hits.some((f) => f.evidence && f.evidence.url === 'http://evil1.example/m2') && hits.some((f) => f.evidence && f.evidence.url === 'http://evil2.example/m2'));
  });

  // control-pair: dependencies:wildcard-dependency
  it('dependencies:wildcard-dependency ignores Composer ext-*, npm peer/bundled/workspace *, and Cargo metadata/path/pinned-rev while flagging real wildcards', () => {
    const quiet = auditFiles({
      'composer.json': JSON.stringify({ name: 'a/b', require: { 'ext-json': '*', 'ext-mbstring': '*', php: '*' } }),
      'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'], peerDependencies: { react: '*' }, bundledDependencies: ['b1'], dependencies: { b1: '*', '@org/ws': '*' } }),
      'packages/ws/package.json': JSON.stringify({ name: '@org/ws', version: '1.0.0' }),
      'Cargo.toml': `[package.metadata.generate-rpm.requires]\nsystemd = "*"\n[dependencies]\nloc = { version = "*", path = "loc" }\npinned = { version = "*", git = "https://github.com/o/r", rev = "${SHA40}" }\n`,
    });
    assert.deepEqual(quiet.findings.filter((f) => f.ruleId === 'dependencies:wildcard-dependency'), []);
    const bad = auditFiles({
      'package.json': JSON.stringify({ name: 'app', dependencies: { express: 'latest' } }),
      'Cargo.toml': '[dependencies]\nserde = "*"\n',
    });
    assert.equal(bad.findings.filter((f) => f.ruleId === 'dependencies:wildcard-dependency').length, 2);
  });

  // control-pair: dependencies:unpinned-vcs-dep
  it('dependencies:unpinned-vcs-dep ignores multiline 40-hex rev/ref pins (incl. quoted patch URLs) while flagging branch-only or unpinned Cargo/Gemfile git deps', () => {
    const quiet = auditFiles({
      'Cargo.toml': `[dependencies.foo]\ngit = "https://github.com/o/foo"\nrev = "${SHA40}"\n[patch."https://github.com/org/repo".baz]\ngit = "https://github.com/o/baz"\nrev = "${SHA40}"\n`,
      Gemfile: `source 'https://rubygems.org'\ngem 'bar',\n  git: 'https://github.com/o/bar',\n  ref: '${SHA40}'\n`,
    });
    assert.deepEqual(quiet.findings.filter((f) => f.ruleId === 'dependencies:unpinned-vcs-dep'), []);
    const bad = auditFiles({
      'Cargo.toml': '[dependencies]\nfoo = { git = "https://github.com/o/foo", branch = "main" }\n[patch."https://github.com/org/repo"]\nbaz = { git = "https://github.com/o/baz", branch = "main" }\n',
      Gemfile: "source 'https://rubygems.org'\ngem 'bar', git: 'https://github.com/o/bar', branch: 'main'\n",
    });
    assert.equal(bad.findings.filter((f) => f.ruleId === 'dependencies:unpinned-vcs-dep').length, 3);
  });

  it('refuses workspace path traversal ("../*" and escaping symlinks) outside realRoot', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w38-esc-'));
    try {
      const proj = path.join(outer, 'proj'); fs.mkdirSync(path.join(outer, 'secret-pkg'), { recursive: true }); fs.mkdirSync(proj, { recursive: true }); fs.symlinkSync(outer, path.join(proj, 'link'));
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: '@org/root', workspaces: ['../*', 'link/*'], dependencies: { '@org/secret-pkg': '*' } }));
      const r = auditSupplyChainDir(proj, { includeLicenseSummary: false });
      assert.equal(r.findings.filter((f) => f.ruleId === 'dependencies:wildcard-dependency' && f.package === '@org/secret-pkg').length, 1);
    } finally { fs.rmSync(outer, { recursive: true, force: true }); }
  });
});
