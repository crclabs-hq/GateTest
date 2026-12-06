'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { scanJavaSource } = require('../src/core/java-ast-prover');
const { scanJavaOwaspSource, JAVA_OWASP_PROVER_RULES } = require('../src/core/java-ast-owasp-prover');
const JavaModule = require('../src/modules/java');
const { ruleIdentity } = require('../src/core/rule-identity');

const allRules = (src) => [...new Set([
  ...scanJavaSource(src, 'App.java').findings,
  ...scanJavaOwaspSource(src, 'App.java').findings,
].map((f) => f.ruleId))];

const PAIRS = [
  ['CWE-79 java-xss', 'java-xss',
    'class S { void doGet(HttpServletRequest req, HttpServletResponse res) throws Exception { String q = req.getParameter("q"); res.getWriter().println(q); } }',
    'class S { void doGet(HttpServletRequest req, HttpServletResponse res) throws Exception { String q = req.getParameter("q"); res.getWriter().println(HtmlUtils.htmlEscape(q)); res.getWriter().write("ok"); } }'],
  ['CWE-90 java-ldap-injection', 'java-ldap-injection',
    'class S { void f(DirContext ctx, String u) throws Exception { ctx.search("ou=users", "(uid=" + u + ")", sc); } }',
    'class S { void f(DirContext ctx, String u) throws Exception { ctx.search("ou=users", "(uid={0})", new Object[]{u}, sc); ctx.search("ou=users", "(uid=" + ESAPI.encoder().encodeForLDAP(u) + ")", sc); } }'],
  ['CWE-643 java-xpath-injection', 'java-xpath-injection',
    'class S { void f(XPath xp, String id, Document d) throws Exception { xp.evaluate("/u[@id=\'" + id + "\']", d); } }',
    'class S { void f(XPath xp, Document d) throws Exception { xp.evaluate("/u[@id=\'1\']", d); } }'],
  ['CWE-327 java-weak-cipher', 'java-weak-cipher',
    'class S { void f() throws Exception { String alg = "DES/CBC/PKCS5Padding"; Cipher.getInstance(alg); } }',
    'class S { void f() throws Exception { Cipher.getInstance("AES/GCM/NoPadding"); Cipher.getInstance("RSA/ECB/PKCS1Padding"); } }'],
  ['CWE-328 java-weak-hash', 'java-weak-hash',
    'class S { void f() throws Exception { String h = "SHA-1"; MessageDigest.getInstance(h); } }',
    'class S { void f() throws Exception { MessageDigest.getInstance("SHA-256"); MessageDigest.getInstance("SHA-512"); } }'],
  ['CWE-330 java-weak-random', 'java-weak-random',
    'class S { void doGet(HttpServletRequest req, HttpServletResponse res) { String token = String.valueOf(new java.util.Random().nextLong()); res.addCookie(new Cookie("t", token)); } }',
    'class S { void doGet(HttpServletRequest req, HttpServletResponse res) throws Exception { int n = SecureRandom.getInstance("SHA1PRNG").nextInt(99); Cookie c = new Cookie("t", "" + n); c.setSecure(true); res.addCookie(c); } }'],
  ['CWE-614 java-insecure-cookie', 'java-insecure-cookie',
    'class S { void doGet(HttpServletResponse res) { Cookie c = new Cookie("sid", "x"); c.setSecure(false); res.addCookie(c); } }',
    'class S { void doGet(HttpServletResponse res) { Cookie c = new Cookie("sid", "x"); c.setSecure(true); res.addCookie(c); } }'],
  ['CWE-501 java-trust-boundary', 'java-trust-boundary',
    'class S { void doPost(HttpServletRequest req) { String p = req.getParameter("role"); req.getSession().setAttribute("role", p); } }',
    'class S { void doPost(HttpServletRequest req) { req.getSession().setAttribute("role", "guest"); } }'],
  ['CWE-22 java-path-traversal', 'java-path-traversal',
    'class S { void doGet(HttpServletRequest req) throws Exception { String f = req.getParameter("f"); new java.io.FileInputStream(new java.io.File("/data/" + f)); } }',
    'class S { void f(Path base, String n) throws Exception { Path p = base.resolve(n).normalize(); if (!p.startsWith(base)) throw new SecurityException(); Files.readString(p); } }'],
  ['CWE-78 java-command-injection', 'java-command-injection',
    'class S { void f(String host) throws Exception { Runtime.getRuntime().exec("ping " + host); } }',
    'class S { void f() throws Exception { new ProcessBuilder("git", "status").start(); } }'],
  ['CWE-89 java-sql-injection', 'java-sql-injection',
    'class S { void f(Statement st, String id) throws Exception { st.executeQuery("SELECT * FROM users WHERE id = " + id); } }',
    'class S { void f(Connection c, String id) throws Exception { PreparedStatement ps = c.prepareStatement("SELECT * FROM users WHERE id = ?"); ps.setString(1, id); ps.executeQuery(); } }'],
];

describe('GT-F.326: Java OWASP AST Prover — all 11 OWASP Benchmark CWE control pairs', () => {
  it('exports frozen ADVISORY rules (Doctrine 16)', () => {
    assert.ok(Object.isFrozen(JAVA_OWASP_PROVER_RULES));
    assert.ok(JAVA_OWASP_PROVER_RULES.length >= 8);
    for (const r of JAVA_OWASP_PROVER_RULES) assert.equal(r.severity, 'warning');
  });

  for (const [label, ruleId, badSrc, goodSrc] of PAIRS) {
    it(`${label}: flags vulnerable form and stays quiet on safe twin`, () => {
      assert.ok(allRules(badSrc).includes(ruleId), `expected ${ruleId} on badSrc`);
      assert.ok(!allRules(goodSrc).includes(ruleId), `unexpected ${ruleId} on goodSrc`);
    });
  }

  it('prunes constant branches, Map/List lookups, and safe intra-file helpers', () => {
    const safeFlow = `
      class Flow {
        void doPost(HttpServletRequest req, HttpServletResponse res) throws Exception {
          String param = req.getParameter("v");
          int num = 106;
          String a = (7 * 18) + num > 200 ? "const" : param;
          java.util.HashMap<String, Object> m = new java.util.HashMap<>();
          m.put("safe", "ok"); m.put("bad", param);
          String b = (String) m.get("safe");
          String c = new Helper().clean(param);
          res.getWriter().println(a + b + c);
        }
        class Helper { String clean(String p) { return "fixed"; } }
      }`;
    assert.deepEqual(scanJavaOwaspSource(safeFlow, 'Flow.java').findings, []);
  });
});

describe('GT-F.326: JavaModule wiring & answer-key map.json coverage', () => {
  it('wires both AST provers into JavaModule as advisory warnings with zero false blocks', async (t) => {
    const dir = makeTempDir('gt-f326-java-mod-');
    t.after(() => removeTempDir(dir));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'Vuln.java'), [
      'class Vuln {',
      '  void doGet(HttpServletRequest req, HttpServletResponse res) throws Exception {',
      '    String u = req.getParameter("u");',
      '    res.getWriter().println(u);',
      '    MessageDigest.getInstance("MD5");',
      '    DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();',
      '  }',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'src', 'Clean.java'), 'class Clean { void ok() throws Exception { MessageDigest.getInstance("SHA-256"); } }\n');

    const checks = [];
    await new JavaModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: dir });
    const ast = checks.filter((c) => !c.passed && c.name.startsWith('java:java-'));
    const ids = new Set(ast.map((c) => ruleIdentity(c)));
    assert.ok(ids.has('java:java-xss') && ids.has('java:java-weak-hash') && ids.has('java:java-xxe-unsafe-parser'));
    assert.ok(ast.every((c) => c.severity === 'warning' && c.file === 'src/Vuln.java'));
  });

  it('handles empty and comment-only Java files without crashing', async (t) => {
    for (const src of ['', '   \n\t\n', '// fixture placeholder only\n/* block comment */\n']) {
      assert.deepEqual(scanJavaSource(src, 'Empty.java').findings, []);
      assert.deepEqual(scanJavaOwaspSource(src, 'Empty.java').findings, []);
    }
    const dir = makeTempDir('gt-f326-java-empty-');
    t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'Empty.java'), '// comment only\n');
    const checks = [];
    await new JavaModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: dir });
    assert.equal(checks.filter((c) => !c.passed && c.name.startsWith('java:java-')).length, 0);
  });

  it('maps all 13 Java AST CWE classes in reliability-corpus/answer-keys/map.json', () => {
    const map = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'reliability-corpus', 'answer-keys', 'map.json'), 'utf8'));
    for (const cwe of ['22', '78', '79', '89', '90', '327', '328', '330', '501', '502', '611', '614', '643']) {
      assert.ok((map.cweRules[cwe] || []).some((r) => r.startsWith('java:java-')), `CWE-${cwe} missing java:java-* mapping`);
    }
  });
});
