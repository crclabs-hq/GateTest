'use strict';
/**
 * Control pairs for the Go, Python, Java and Rust line rules (Doctrine #3):
 * the line that must fire, and the idiom beside it that must stay quiet.
 * Each pair comes from a case in reliability-corpus/language-recall/ (named
 * in the `from` field) and from the write-up that case cites. Every pair
 * marked NEW or FIXED fails on the engine before 2026-10-15 — the old rule
 * either missed the bad line or fired on the quiet one.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runLanguageChecks } = require('../src/core/universal-checker');

const EXT = { go: '.go', python: '.py', java: '.java', rust: '.rs' };

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-langrules-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** Failing findings for `rule` when `source` is the whole of `rel` in a fresh project under `root`. */
function findings(language, source, { rule, rel = `src/app${EXT[language]}`, root = tmp } = {}) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  const checks = [];
  runLanguageChecks(language, root, { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } });
  return checks.filter((c) => c.passed === false && (!rule || c.name.startsWith(`${language}:${rule}:`)));
}

const PAIRS = [
  // control-pair: go:ignored-error
  { language: 'go', rule: 'ignored-error', from: 'go/ignored-error', severity: 'warning',
    fires: 'package c\nfunc f() { data, _ := io.ReadAll(r) }\n',
    quiet: 'package c\nfunc f(v any) string { name, _ := v.(string); return name }\n' }, // FIXED
  // control-pair: go:panic-in-lib
  { language: 'go', rule: 'panic-in-lib', from: 'go/panic-in-library', severity: 'warning',
    fires: 'package c\nfunc Port(s string) int {\n\tif s == "" {\n\t\tpanic("empty")\n\t}\n\treturn 1\n}\n',
    quiet: 'package c\nfunc init() {\n\tpanic("no value for $USER")\n}\nfunc MustX() {\n\tpanic(1)\n}\nfunc g() {\n\tlog.Printf("recovered from panic(%v)", r)\n}\n' }, // FIXED
  // control-pair: go:sql-sprintf
  { language: 'go', rule: 'sql-sprintf', from: 'go/sql-sprintf', severity: 'error',
    fires: 'package c\nfunc f() { q := fmt.Sprintf("SELECT id FROM users WHERE name = \'%s\'", n) }\n',
    quiet: 'package c\nfunc f() { db.Query(fmt.Sprintf("SELECT id FROM users LIMIT %d", n)); s := fmt.Sprintf("select an option, %s", n) }\n' }, // NEW
  // control-pair: go:tls-insecure-skip-verify
  { language: 'go', rule: 'tls-insecure-skip-verify', from: 'go/tls-insecure-skip-verify', severity: 'error',
    fires: 'package c\nvar c = &tls.Config{InsecureSkipVerify: true}\n',
    quiet: 'package c\nvar c = &tls.Config{InsecureSkipVerify: opts.AllowInsecureTLS}\n' }, // NEW
  // control-pair: go:http-no-timeout
  { language: 'go', rule: 'http-no-timeout', from: 'go/http-no-timeout', severity: 'warning',
    fires: 'package main\nfunc main() { log.Fatal(http.ListenAndServe(":8080", nil)) }\n',
    quiet: 'package main\nfunc main() { srv := &http.Server{ReadTimeout: 5}; log.Fatal(srv.ListenAndServe()) }\n' }, // NEW
  // control-pair: go:defer-in-loop
  { language: 'go', rule: 'defer-in-loop', from: 'go/defer-in-loop', severity: 'warning',
    fires: 'package c\nfunc f(ps []string) {\n\tfor _, p := range ps {\n\t\tif p != "" {\n\t\t\tdefer close(p)\n\t\t}\n\t}\n}\n',
    quiet: 'package c\nfunc f(ps []string) {\n\tfor _, p := range ps {\n\t\tfunc() {\n\t\t\tdefer close(p)\n\t\t}()\n\t}\n\tdefer done()\n}\n' }, // NEW
  // control-pair: go:nil-map-write
  { language: 'go', rule: 'nil-map-write', from: 'go/nil-map-write', severity: 'error',
    fires: 'package c\ntype Counter struct {\n\thits map[string]int\n}\nfunc (c *Counter) Hit(k string) {\n\tc.hits[k]++\n}\n',
    quiet: 'package c\ntype Counter struct {\n\thits map[string]int\n}\nfunc (c *Counter) Hit(k string) {\n\tif c.hits == nil {\n\t\tc.hits = make(map[string]int)\n\t}\n\tc.hits[k]++\n}\n' }, // NEW
  // control-pair: python:eval
  { language: 'python', rule: 'eval', from: 'python/eval-of-input', severity: 'error',
    fires: 'def f(expr):\n    return eval(expr)\n',
    quiet: 'def f(text):\n    raise ValueError("refusing to eval() untrusted input")\n' }, // FIXED
  // control-pair: python:sql-concat
  { language: 'python', rule: 'sql-concat', from: 'python/sql-fstring', severity: 'error',
    fires: 'def f(cur, pid):\n    cur.execute(f"DELETE FROM posts WHERE id = {pid}")\n',
    quiet: 'def f(cur, pid):\n    cur.execute("DELETE FROM posts WHERE id = %s", (pid,))\n    cur.execute(f"SELECT count(*) FROM posts")\n' }, // FIXED both ways
  // control-pair: python:sql-concat
  { language: 'python', rule: 'sql-concat', from: 'python/sql-percent-format', severity: 'error',
    fires: 'def f(cur, n):\n    cur.execute("SELECT id FROM users WHERE name = \'%s\'" % n)\n',
    quiet: 'def f(cur, ns):\n    cur.execute("SELECT id FROM users WHERE name = ANY(%(ns)s)", {"ns": ns})\n' }, // FIXED
  // control-pair: python:bare-except
  { language: 'python', rule: 'bare-except', from: 'python/bare-except', severity: 'warning',
    fires: 'def f():\n    try:\n        g()\n    except:\n        return {}\n',
    quiet: 'def f():\n    try:\n        g()\n    except:\n        cleanup()\n        raise\n' }, // FIXED
  // control-pair: python:mutable-default
  { language: 'python', rule: 'mutable-default', from: 'python/mutable-default-set', severity: 'warning',
    fires: 'def crawl(url, seen=set()):\n    return seen\n',
    quiet: 'def crawl(url, seen=None, tags=()):\n    return seen\n' }, // FIXED
  // control-pair: python:yaml-unsafe-load
  { language: 'python', rule: 'yaml-unsafe-load', from: 'python/yaml-unsafe-load', severity: 'warning',
    fires: 'def f(fh):\n    return yaml.load(fh, Loader=yaml.Loader)\n',
    quiet: 'def f(fh):\n    yaml.safe_load(fh)\n    yaml.load(\n        fh,\n        Loader=yaml.SafeLoader,\n    )\n    return yaml.load(fh, Loader=yaml.SafeLoader)\n' }, // NEW
  // control-pair: python:sql-concat
  { language: 'python', rule: 'sql-concat', from: 'python/sql-percent-format (triple-quoted)', severity: 'error',
    fires: 'def f(cur, x):\n    cur.execute("""SELECT 1 FROM t WHERE x = %s""" % x)\n',
    quiet: 'def f(cur, x):\n    cur.execute("""SELECT 1 FROM t WHERE x = %s""", (x,))\n' }, // NEW
  // control-pair: python:shell-injection
  { language: 'python', rule: 'shell-injection', from: 'python/shell-injection', severity: 'error',
    fires: 'def f(a):\n    subprocess.call("tar -xf %s" % a, shell=True)\n',
    quiet: 'def f(a):\n    subprocess.run(["tar", "-xf", a])\n    subprocess.run("make clean", shell=True)\n' }, // NEW
  // control-pair: java:empty-catch
  { language: 'java', rule: 'empty-catch', from: 'java/empty-catch', severity: 'error',
    fires: 'class C {\n  void f() {\n    try { g(); } catch (IOException e) {\n    }\n  }\n}\n',
    quiet: 'class C {\n  int f(String s) {\n    try { return Integer.parseInt(s); } catch (NumberFormatException ignored) {}\n    try { g(); } catch (IOException e) {\n      // rebuilt on the next read\n    }\n    return 0;\n  }\n}\n' }, // FIXED both ways
  // control-pair: java:sql-concat
  { language: 'java', rule: 'sql-concat', from: 'java/sql-concat', severity: 'error',
    fires: 'class C {\n  void f() { st.executeQuery("SELECT b FROM t WHERE u = \'" + user + "\'"); }\n}\n',
    quiet: 'class C {\n  void f() { conn.prepareStatement("SELECT b FROM t WHERE u = ?"); st.executeQuery("SELECT count(*) FROM " + TABLE); }\n}\n' }, // NEW
  // control-pair: java:object-input-stream
  { language: 'java', rule: 'object-input-stream', from: 'java/object-input-stream', severity: 'warning',
    fires: 'class C {\n  Object f(InputStream in) { return new ObjectInputStream(in).readObject(); }\n}\n',
    quiet: 'class C {\n  void f(OutputStream out) { new ObjectOutputStream(out); new ValidatingObjectInputStream(in); }\n}\n' }, // NEW
  // control-pair: java:cipher-ecb
  { language: 'java', rule: 'cipher-ecb', from: 'java/cipher-ecb', severity: 'warning',
    fires: 'class C {\n  void f() { Cipher c = Cipher.getInstance("AES"); }\n}\n',
    quiet: 'class C {\n  void f() { Cipher.getInstance("AES/GCM/NoPadding"); Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding"); }\n}\n' }, // NEW
  // control-pair: java:string-reference-eq
  { language: 'java', rule: 'string-reference-eq', from: 'java/string-reference-eq', severity: 'warning',
    fires: 'class C {\n  boolean f(String r) { return r == "admin"; }\n}\n',
    quiet: 'class C {\n  boolean f(String r, char c) { log("r == admin"); return "admin".equals(r) || c == \'"\' || r == null; }\n}\n' }, // NEW
  // control-pair: rust:unwrap
  { language: 'rust', rule: 'unwrap', from: 'rust/unwrap-on-hot-path', severity: 'warning',
    fires: 'pub fn name<\'a>(v: &\'a Value) -> &\'a str { v.get("name").unwrap() }\n',
    quiet: 'pub fn f(m: &Mutex<u64>, c: &RwLock<u8>) { *m.lock().unwrap() += 1; let _ = c.read().unwrap(); }\n' }, // FIXED
  // control-pair: rust:panic-macro
  { language: 'rust', rule: 'panic-macro', from: 'rust/panic-in-library', severity: 'warning',
    fires: 'pub fn f(s: &str) -> u16 { s.parse().unwrap_or_else(|e| panic!("bad {e}")) }\n',
    quiet: 'pub fn d() -> &\'static str { "returns an error instead of calling panic!(...)" }\n' }, // FIXED
  // control-pair: rust:todo-macro
  { language: 'rust', rule: 'todo-macro', from: 'rust/placeholder-macro', severity: 'error',
    fires: 'pub fn f() -> bool { todo!("verify the token signature") }\n',
    quiet: '// TODO: rotate keys\npub fn todo_count() -> usize { 0 }\n' }, // FIXED
  // control-pair: rust:unimplemented
  { language: 'rust', rule: 'unimplemented', from: 'rust/placeholder-macro', severity: 'error',
    fires: 'pub fn f() { unimplemented!("streaming uploads") }\n',
    quiet: 'pub fn f() -> &\'static str { "unimplemented!(...) is not called here" }\n' }, // FIXED
  // control-pair: rust:unsafe-block
  { language: 'rust', rule: 'unsafe-block', from: 'rust/unsafe-undocumented', severity: 'warning',
    fires: 'pub fn f(b: &[u8]) -> u8 {\n    unsafe { *b.get_unchecked(0) }\n}\n',
    quiet: 'pub fn f(b: &[u8]) -> u8 {\n    // SAFETY: b is non-empty, checked by the caller.\n    unsafe { *b.get_unchecked(0) }\n}\n' }, // FIXED
  // control-pair: rust:sql-format
  { language: 'rust', rule: 'sql-format', from: 'rust/sql-format', severity: 'error',
    fires: 'pub fn f(n: &str) -> String { format!("SELECT id FROM users WHERE name = \'{n}\'") }\n',
    quiet: 'pub fn f(n: &str) -> String { sqlx::query("SELECT id FROM users WHERE name = $1"); format!("Select a plan, {n}") }\n' }, // NEW
  // control-pair: rust:refcell-double-borrow
  { language: 'rust', rule: 'refcell-double-borrow', from: 'rust/refcell-double-borrow', severity: 'error',
    fires: 'pub fn f(&self, k: &str) {\n    let mut a = self.entries.borrow_mut();\n    let mut b = self.entries.borrow_mut();\n    a.push(k.to_string());\n    b.push(k.to_string());\n}\n',
    quiet: 'pub fn f(&self, k: &str) {\n    {\n        let mut a = self.entries.borrow_mut();\n        a.push(k.to_string());\n    }\n    let mut b = self.entries.borrow_mut();\n    b.push(k.to_string());\n}\n' }, // NEW
];

describe('language rules — control pairs (Doctrine #3)', () => {
  for (const p of PAIRS) {
    it(`${p.language}:${p.rule} fires on the bad line (${p.from})`, () => {
      const hits = findings(p.language, p.fires, { rule: p.rule });
      assert.equal(hits.length, 1, JSON.stringify(hits));
      assert.equal(hits[0].severity, p.severity);
    });
    it(`${p.language}:${p.rule} stays quiet on the idiom beside it (${p.from})`, () => {
      assert.deepEqual(findings(p.language, p.quiet, { rule: p.rule }), []);
    });
  }
});

describe('language rules — test scope is judged on the repo-relative path', () => {
  // Before 2026-10-15 the pattern ran on the ABSOLUTE path: a checkout under
  // any directory named tests/ put every Python file in test scope, so an
  // eval() in application code dropped to a warning and could not block.
  it('a checkout that lives under a tests/ directory still blocks application code', () => {
    const root = path.join(tmp, 'tests', 'checkout');
    const hits = findings('python', 'def f(x):\n    return eval(x)\n', { rule: 'eval', rel: 'app/views.py', root });
    assert.equal(hits[0].severity, 'error');
  });
  it('a real test file inside that checkout is still downgraded', () => {
    const root = path.join(tmp, 'tests', 'checkout');
    const hits = findings('python', 'def f(x):\n    return eval(x)\n', { rule: 'eval', rel: 'tests/test_views.py', root });
    assert.equal(hits[0].severity, 'warning');
  });
  it('the canonical test-path predicate applies too (a Go file under testdata/)', () => {
    const hits = findings('go', 'package c\nvar c = &tls.Config{InsecureSkipVerify: true}\n', { rule: 'tls-insecure-skip-verify', rel: 'testdata/client.go' });
    assert.equal(hits[0].severity, 'warning');
  });
});

describe('language rules — test files stay classed as tests through the one predicate (GT-F.80)', () => {
  // The go/python/java/rust specs carry no test-file pattern of their own any
  // more; universal-checker asks isTestPath(). Each row: the same offending
  // line is an error in application code and a warning in the test file the
  // language names by convention (a control pair per language).
  const CASES = [
    { language: 'go', rule: 'tls-insecure-skip-verify', source: 'package c\nvar c = &tls.Config{InsecureSkipVerify: true}\n', app: 'pkg/client.go', test: 'pkg/client_test.go' },
    { language: 'python', rule: 'eval', source: 'def f(x):\n    return eval(x)\n', app: 'app/views.py', test: 'app/test_views.py' },
    { language: 'python', rule: 'eval', source: 'def f(x):\n    return eval(x)\n', app: 'app/views.py', test: 'app/views_test.py' },
    { language: 'java', rule: 'empty-catch', source: 'class C {\n  void f() {\n    try { g(); } catch (IOException e) {\n    }\n  }\n}\n', app: 'src/main/java/OrderService.java', test: 'src/main/java/OrderServiceTest.java' },
    { language: 'java', rule: 'empty-catch', source: 'class C {\n  void f() {\n    try { g(); } catch (IOException e) {\n    }\n  }\n}\n', app: 'src/main/java/Contest.java', test: 'src/main/java/OrderServiceTests.java' },
    { language: 'rust', rule: 'todo-macro', source: 'pub fn f() -> bool { todo!("verify the token signature") }\n', app: 'src/lib.rs', test: 'tests/it.rs' },
  ];
  for (const c of CASES) {
    it(`${c.language}: ${c.test} is a test (warning), ${c.app} is not (error)`, () => {
      assert.equal(findings(c.language, c.source, { rule: c.rule, rel: c.app })[0].severity, 'error');
      const root = path.join(tmp, 'second');
      assert.equal(findings(c.language, c.source, { rule: c.rule, rel: c.test, root })[0].severity, 'warning');
    });
  }
});

describe('language rules — masking keeps real code visible', () => {
  it("a Rust lifetime does not blank the rest of its line (the mask's apostrophe trap)", () => {
    const hits = findings('rust', "fn f<'a>(x: &'a str) -> &'a str { x.parse().unwrap() }\n", { rule: 'unwrap' });
    assert.equal(hits.length, 1);
  });
  it('a Python docstring that mentions eval( is not a call', () => {
    assert.deepEqual(findings('python', 'def f():\n    """\n    Never call eval(x) on input.\n    """\n    return 1\n', { rule: 'eval' }), []);
  });
  it('the summary says how many matched lines were judged the safe idiom', () => {
    const file = path.join(tmp, 'a.py');
    fs.writeFileSync(file, 'def f():\n    try:\n        g()\n    except:\n        raise\n');
    const checks = [];
    runLanguageChecks('python', tmp, { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } });
    assert.match(checks.find((c) => c.name === 'python:summary').message, /1 matched line\(s\) judged the documented safe idiom/);
  });
});
