'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DockerfileModule = require(path.join(ROOT, 'src/modules/dockerfile'));
const CookieSecurityModule = require(path.join(ROOT, 'src/modules/cookie-security'));
const { runLanguageChecks } = require(path.join(ROOT, 'src/core/universal-checker'));
const { TestResult } = require(path.join(ROOT, 'src/core/runner'));
const { ruleIdentity } = require(path.join(ROOT, 'src/core/rule-identity'));

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const normSlug = (s) => {
  const m = String(s || '').match(/github\.com\/([^/\s#?]+\/[^/\s#?]+?)(?:\.git)?(?:[/?#]|$)/i);
  return (m ? m[1] : String(s || '')).trim().toLowerCase();
};

async function scanWith(fn, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w49-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const PROMOTED = [
  'dockerfile:root-user',
];

describe('Wave 49 (P2.1aw / GT-F.322) — promote dockerfile:root-user (102 -> 103 proven) + Java/Go FP fixes', () => {
  it('promotes dockerfile:root-user to proven (>= 103 total proven) with byte-synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'), webRaw);
    const ledger = JSON.parse(webRaw);
    assert.ok(ledger.counts.proven >= 103, `expected >= 103 proven rules, got ${ledger.counts.proven}`);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(
        e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp === 0,
        `${ruleId} failed standing bar: ${JSON.stringify(e)}`,
      );
    }
  });

  it('enforces zero holdout/real-world overlap, 1 repo/owner, <= 2 TP per (rule, repo), pinned 40-hex SHAs, and clean negative controls', () => {
    const vDoc = readJson('reliability-corpus/verdicts/p2-1aw-real-world-oss-2026-12-07.json');
    const pDoc = readJson('docs/proofs/p2-1aw-real-world-oss-2026-12-07.json');
    const holdoutSet = new Set((readJson('reliability-corpus/holdout/list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus/real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual(vDoc.apply, PROMOTED);
    const tpPerRuleRepo = new Map();
    for (const v of vDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `corpus overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `ADR-034 per-repo TP cap exceeded: ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(pDoc.negativeControls?.cleanRepos >= 10 && pDoc.negativeControls.falseBlocks === 0);
    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 85);
    const owners = new Set();
    for (const r of pDoc.repositories) {
      const slug = normSlug(r.url || r.slug);
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(slug) && !rwSet.has(slug), `bad repo: ${r.slug}`);
      const owner = slug.split('/')[0];
      assert.ok(!owners.has(owner), `duplicate owner in Wave 49: ${owner}`);
      owners.add(owner);
    }
  });

  it('cookie-sec:js-weak-secret control pair: catches known-weak session secrets while staying quiet on env-backed secrets & UI labels', async () => {
    const scanCookie = (files) => scanWith(async (dir) => {
      const res = new TestResult('cookieSecurity');
      await new CookieSecurityModule().run(res, { projectRoot: dir });
      return res.checks.filter((c) => c.passed === false && c.severity === 'error' && ruleIdentity(c) === 'cookie-sec:js-weak-secret');
    }, files);
    const weakVal = 'keyboard cat';
    const bad = await scanCookie({
      'app.js': `const session = require("express-session");\napp.use(session({ secret: "${weakVal}", resave: false, saveUninitialized: false }));\n`,
    });
    assert.equal(bad.length, 1);
    const good = await scanCookie({
      'app.js': 'const session = require("express-session");\napp.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));\n',
      'labels.js': 'export const LABELS = {\n  public: "Public",\n  secret: "Secret",\n  internal: "Internal",\n};\n',
    });
    assert.deepEqual(good, []);
  });

  it('dockerfile:root-user control pair: flags final-stage USER root/0 while staying quiet on builder-stage root and USER nonroot', async () => {
    const scanDocker = (files) => scanWith(async (dir) => {
      const res = new TestResult('dockerfile');
      await new DockerfileModule().run(res, { projectRoot: dir });
      return res.checks.filter((c) => c.passed === false && ruleIdentity(c) === 'dockerfile:root-user');
    }, files);
    const bad = await scanDocker({ Dockerfile: 'FROM alpine:3.20\nUSER root\nENTRYPOINT ["/app"]\n' });
    assert.equal(bad.length, 1);
    const good = await scanDocker({
      Dockerfile: 'FROM golang:1.22 AS builder\nUSER root\nRUN go build -o /app\nFROM gcr.io/distroless/static:nonroot\nCOPY --from=builder /app /app\nUSER nonroot\n',
    });
    assert.deepEqual(good, []);
  });

  it('java:sql-concat regressions: ignores multi-line literal/constant SQL, try-body const strings, and Java 14 constant switch expressions while catching real SQLi', async () => {
    const scanJava = (code) => scanWith((dir) => {
      const res = new TestResult('java');
      runLanguageChecks('java', dir, res);
      return res.checks.filter((c) => c.passed === false && c.severity === 'error' && ruleIdentity(c) === 'java:sql-concat');
    }, { 'App.java': code });
    const safeCode = [
      'class App {',
      '  static final String SCHEMA = "FT";',
      '  void ok(java.sql.Statement stmt, java.sql.Connection conn, int choice) throws Exception {',
      '    stmt.execute("CREATE TABLE IF NOT EXISTS " + SCHEMA +',
      '      ".INDEXES(ID INT PRIMARY KEY)");',
      '    stmt.executeQuery("SELECT id FROM items WHERE kind=" + 1 + "");',
      '    String tbl = "ticket";',
      '    try {',
      '      log(tbl);',
      '      String q = "INSERT INTO " + tbl + " (msg) VALUES (?)";',
      '      conn.prepareStatement(q);',
      '    } catch (Exception e) { throw e; }',
      '    String col = switch (choice) {',
      '      case 0 -> "first_name";',
      '      case 1 -> "last_name";',
      '      default -> "id";',
      '    };',
      '    stmt.executeQuery("SELECT * FROM users ORDER BY " + col);',
      '  }',
      '}',
    ].join('\n');
    assert.deepEqual(await scanJava(safeCode), []);

    const vulnCode = [
      'class App {',
      '  void bad(java.sql.Statement stmt, int choice, String userInput) throws Exception {',
      '    stmt.execute("INSERT INTO orders (a, b) " +',
      '      "VALUES (\'" + userInput + "\', 1)");',
      '    String col = switch (choice) {',
      '      case 0 -> userInput;',
      '      default -> "id";',
      '    };',
      '    stmt.executeQuery("SELECT * FROM users ORDER BY " + col);',
      '  }',
      '}',
    ].join('\n');
    assert.equal((await scanJava(vulnCode)).length, 2);
  });

  it('go:defer-in-loop regressions: ignores unconditional return after nested if, lazy-init guards, slice collection, and batch unlock loops while catching real leaks', async () => {
    const scanGo = (code) => scanWith((dir) => {
      const res = new TestResult('go');
      runLanguageChecks('go', dir, res);
      return res.checks.filter((c) => c.passed === false && c.severity === 'warning' && ruleIdentity(c) === 'go:defer-in-loop');
    }, { 'main.go': code });
    const safeGo = [
      'package p',
      'func ok(items []string) error {',
      '\tvar rt *File',
      '\tvar files []*File',
      '\tfor _, p := range items {',
      '\t\tif rt == nil {',
      '\t\t\trt = open(p)',
      '\t\t\tdefer rt.Close()',
      '\t\t}',
      '\t\tf := open(p)',
      '\t\tfiles = append(files, f)',
      '\t\tdefer f.Close()',
      '\t}',
      '\tfor _, s := range servers {',
      '\t\ts.mu.Lock()',
      '\t\tdefer s.mu.Unlock()',
      '\t}',
      '\tfor _, p := range items {',
      '\t\tf := open(p)',
      '\t\tdefer f.Close()',
      '\t\tif err := copy(f); err != nil {',
      '\t\t\treturn err',
      '\t\t}',
      '\t\treturn nil',
      '\t}',
      '\treturn nil',
      '}',
    ].join('\n');
    assert.deepEqual(await scanGo(safeGo), []);

    const vulnGo = [
      'package p',
      'func bad(urls []string) error {',
      '\tfor _, u := range urls {',
      '\t\tresp, err := http.Get(u)',
      '\t\tif err != nil { return err }',
      '\t\tdefer resp.Body.Close()',
      '\t\treadAll(resp.Body)',
      '\t}',
      '\tfor _, s := range servers {',
      '\t\ts.mu.Lock()',
      '\t\tdefer s.mu.Unlock()',
      '\t\twork(s)',
      '\t}',
      '\treturn nil',
      '}',
    ].join('\n');
    assert.equal((await scanGo(vulnGo)).length, 2);
  });
});
