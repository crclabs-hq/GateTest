'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scanJavaSource } = require('../src/core/java-ast-prover');
const { scanJavaOwaspSource } = require('../src/core/java-ast-owasp-prover');

const ROOT = path.join(__dirname, '..');
const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(ROOT, ...p), 'utf8'));
const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
const javaRules = (src) => [...scanJavaSource(src, 'App.java').findings, ...scanJavaOwaspSource(src, 'App.java').findings].map((f) => `java:${f.ruleId}`);

describe('P2.1am Wave 39 — Java OWASP AST standing promotion and real-world FP fixes', () => {
  it('promotes java:java-xxe-unsafe-parser and java:java-insecure-cookie to proven standing with synced lib ledger', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'), webRaw, 'lib/rule-standing.json must match website ledger');
    const ledger = JSON.parse(webRaw);
    for (const ruleId of ['java:java-xxe-unsafe-parser', 'java:java-insecure-cookie']) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} standing bar failed`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), and pinned 40-hex SHAs', () => {
    const verdictsDoc = readJson('reliability-corpus', 'verdicts', 'p2-1am-real-world-oss-2026-12-05.json');
    const proofDoc = readJson('docs', 'proofs', 'p2-1am-real-world-oss-2026-12-05.json');
    const holdoutSet = new Set((readJson('reliability-corpus', 'holdout', 'list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus', 'real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['java:java-insecure-cookie', 'java:java-xxe-unsafe-parser']);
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
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 120);
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `invalid/overlap repo ${r.slug}`);
    }
  });

  // control-pair: java:java-xxe-unsafe-parser
  it('java:java-xxe-unsafe-parser allows OWASP external-entity disable, helpers, empty EntityResolver, and DOM-creation-only while flagging unhardened parsers', () => {
    const safe = `package p; class S {
      private static final String F_GEN = "http://xml.org/sax/features/external-general-entities";
      private static final String F_PAR = "http://xml.org/sax/features/external-parameter-entities";
      Document mk() throws Exception { return DocumentBuilderFactory.newInstance().newDocumentBuilder().newDocument(); }
      void owasp() throws Exception { SAXParserFactory f = SAXParserFactory.newInstance(); f.setFeature(F_GEN, false); f.setFeature(F_PAR, false); f.newSAXParser(); }
      void helper() throws Exception { SAXParserFactory f = SAXParserFactory.newInstance(); disableExternalEntities(f); f.newSAXParser(); }
      void helperSec() throws Exception { DocumentBuilderFactory f = DocumentBuilderFactory.newInstance(); configureSecureXml(f); f.newDocumentBuilder(); }
      void helper3(InputStream in) throws Exception { DocumentBuilderFactory f = DocumentBuilderFactory.newInstance(); setFeature(f, "http://apache.org/xml/features/disallow-doctype-decl", true); f.newDocumentBuilder().parse(in); }
      void emptyEr(InputStream in) throws Exception { DocumentBuilder b = DocumentBuilderFactory.newInstance().newDocumentBuilder(); b.setEntityResolver((p, s) -> new InputSource(new StringReader(""))); b.parse(in); }
      void emptyErDerived(InputStream in) throws Exception { DocumentBuilderFactory f = DocumentBuilderFactory.newInstance(); DocumentBuilder b = f.newDocumentBuilder(); b.setEntityResolver((p, s) -> new InputSource(new StringReader(""))); b.parse(in); }
    }`;
    assert.deepEqual(javaRules(safe).filter((r) => r === 'java:java-xxe-unsafe-parser'), []);
    for (const bypass of [
      'package p; class V { Document p(InputStream in) throws Exception { return DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(in); } }',
      'package p; class V { void m(InputStream b) throws Exception { DocumentBuilderFactory safe = DocumentBuilderFactory.newInstance(); safe.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true); DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(b); } }',
      'package p; class V { void m(InputStream b) throws Exception { DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance(); helper.configure(dbf); dbf.newDocumentBuilder().parse(b); } }',
      'package p; class V { void m(InputStream b) throws Exception { DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance(); dbf.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true); DocumentBuilder db = dbf.newDocumentBuilder(); db.setEntityResolver((p, s) -> null); db.parse(b); } }',
      'package p; class V { void m(InputStream b, DocumentBuilder other) throws Exception { DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance(); dbf.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true); other.setEntityResolver((p, s) -> new InputSource(new StringReader(""))); dbf.newDocumentBuilder().parse(b); } }',
      'package p; class V { void m(InputStream b) throws Exception { DocumentBuilder db = DocumentBuilderFactory.newInstance().newDocumentBuilder(); db.setEntityResolver(new EntityResolver() { public InputSource resolveEntity(String p, String s) { if (p != null) return null; return new InputSource(new StringReader("")); } }); db.parse(b); } }',
    ]) {
      assert.deepEqual(javaRules(bypass).filter((r) => r === 'java:java-xxe-unsafe-parser'), ['java:java-xxe-unsafe-parser'], bypass);
    }
  });

  // control-pair: java:java-insecure-cookie
  it('java:java-insecure-cookie ignores Selenium/client addCookie, setMaxAge(0) deletions, empty logout cookies, and dynamic setSecure(flag) while flagging insecure Servlet cookies', () => {
    const safe = `class S {
      void sel(WebDriver driver) { driver.manage().addCookie(new Cookie("k", "v")); }
      void logout(HttpServletResponse response) { Cookie c = new Cookie("sid", "x"); c.setMaxAge(0); response.addCookie(c); response.addCookie(new Cookie("SESSION", "")); }
      void helper(HttpServletResponse response, boolean secure) { Cookie c = new Cookie("sid", "v"); c.setSecure(secure); response.addCookie(c); }
    }`;
    assert.deepEqual(javaRules(safe).filter((r) => r === 'java:java-insecure-cookie'), []);
    assert.deepEqual(javaRules('class V { void login(HttpServletResponse response, String tok) { response.addCookie(new Cookie("SESSION", tok)); } }').filter((r) => r === 'java:java-insecure-cookie'), ['java:java-insecure-cookie']);
    const arrayDeleteBypass = `class V { void rotate(HttpServletResponse response, Cookie[] old, String tok) {
      Cookie session = new Cookie("SESSION", tok);
      old[0].setMaxAge(0);
      response.addCookie(session);
    } }`;
    assert.deepEqual(javaRules(arrayDeleteBypass).filter((r) => r === 'java:java-insecure-cookie'), ['java:java-insecure-cookie']);
  });

  it('java:java-sql-injection and java:java-unsafe-deserialization handle real-world safe idioms without blinding true positives', () => {
    const safeSql = `package p; class Dao { void q(Connection c, int n, String pref) throws Exception {
      StringBuilder ph = new StringBuilder(); for (int i = 0; i < n; i++) ph.append("?");
      String op = pref.equals("a") ? ">" : "<";
      c.prepareStatement("SELECT * FROM users WHERE id IN (" + ph + ") AND d " + op + " ? " + Paging.OFFSET_FETCH_SQL);
    } }`;
    assert.deepEqual(javaRules(safeSql).filter((r) => r === 'java:java-sql-injection'), []);
    assert.deepEqual(javaRules('package p; class Dao { void q(Statement st, String id) throws Exception { st.executeQuery("SELECT * FROM users WHERE id = \'" + id + "\'"); } }').filter((r) => r === 'java:java-sql-injection'), ['java:java-sql-injection']);
    const safeDeser = `package p; class D {
      Object cloneObj() throws Exception { ByteArrayOutputStream bos = new ByteArrayOutputStream(); ByteArrayInputStream bin = new ByteArrayInputStream(bos.toByteArray()); ObjectInputStream ois = new ObjectInputStream(bin); return ois.readObject(); }
      Object filtered(InputStream raw, ObjectInputFilter f) throws Exception { ObjectInputStream ois = FilteredDeserialization.open(raw, f); return ois.readObject(); }
      Object allowListed(InputStream raw) throws Exception { ObjectInputStream ois = AllowListOis.open(raw); return ois.readObject(); }
      Object readObjectOverride() throws Exception { return wrapped.readObject(); }
    }`;
    assert.deepEqual(javaRules(safeDeser).filter((r) => r === 'java:java-unsafe-deserialization'), []);
    for (const bypass of [
      'package p; class D { Object load(InputStream raw) throws Exception { ObjectInputStream ois = new ObjectInputStream(raw); return ois.readObject(); } }',
      'package p; class D { Object load(InputStream raw) throws Exception { ObjectInputStream ois = UnsafeDeserializer.open(raw); return ois.readObject(); } }',
      'package p; class D { Object load(InputStream raw) throws Exception { ObjectInputStream ois = Deserializer.allowAll(raw); return ois.readObject(); } }',
      'package p; class D { Object load(InputStream raw) throws Exception { ObjectInputStream ois = UnfilteredFactory.open(raw); return ois.readObject(); } }',
    ]) {
      assert.deepEqual(javaRules(bypass).filter((r) => r === 'java:java-unsafe-deserialization'), ['java:java-unsafe-deserialization'], bypass);
    }
  });
});
