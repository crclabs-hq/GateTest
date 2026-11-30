'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeGoSource, analyzeGoDirectory } = require('../src/core/go-ast-prover');

const HEAD = 'package main\n\nimport (\n\t"net/http"\n\t"os/exec"\n\t"strings"\n)\n\n';
const exec = (body) => analyzeGoSource(HEAD + body, 'main.go').findings.filter((f) => f.rule === 'security:go-exec-command');

describe('Go bounded interprocedural flow: controls (FIRE)', () => {
  it('request -> helper -> exec.Command("sh","-c", x)', () => {
    const f = exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\tx := r.FormValue("c")',
      '\trun(x)',
      '}',
      'func run(c string) {',
      '\texec.Command("sh", "-c", c).Run()',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
    assert.match(f[0].sink, /^run\(\) -> exec\.Command$/);
    assert.equal(f[0].source, 'r.FormValue');
  });

  it('request -> helper returning a concatenation -> sink', () => {
    const f = exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\texec.Command("sh", "-c", build(r.FormValue("d"))).Run()',
      '}',
      'func build(a string) string {',
      '\treturn "ls " + a',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
    assert.equal(f[0].source, 'r.FormValue');
  });

  it('request -> helper -> tainted program name', () => {
    const f = exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\targs := split(r.FormValue("cmd"))',
      '\texec.Command(args[0], args[1:]...).Run()',
      '}',
      'func split(in string) []string {',
      '\treturn strings.Fields(in)',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
  });

  it('follows a chain of helpers within the depth bound', () => {
    const f = exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\touter(r.FormValue("c"))',
      '}',
      'func outer(a string) {',
      '\tinner(a)',
      '}',
      'func inner(b string) {',
      '\texec.Command("bash", "-c", b).Run()',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
    assert.match(f[0].sink, /^outer\(\) -> inner\(\) -> exec\.Command$/);
  });

  it('a function registered through a Handler field, whose parameter reaches a tainted program, is a finding', () => {
    const f = exec([
      'var sinks = []route{{Name: "x", Handler: runIt}}',
      'func runIt(mode int, in string) {',
      '\targs := strings.Fields(in)',
      '\texec.Command(args[0], args[1:]...).Run()',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
    assert.match(f[0].source, /^callback-param:runIt\.in$/);
  });

  it('a request-typed parameter of a registered handler is a source', () => {
    const f = exec([
      'func main() { http.HandleFunc("/x", h) }',
      'func h(w http.ResponseWriter, r *http.Request) {',
      '\tcmd := r.URL.Query().Get("c")',
      '\texec.Command(cmd).Run()',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
  });

  it('a handler-typed func value passing r to a helper that reads it into exec.Command fires only through the request seed', () => {
    const f = exec([
      'var m = map[string]func(http.ResponseWriter, *http.Request){"a": h}',
      'func h(w http.ResponseWriter, r *http.Request) {',
      '\tx := readCmd(r)',
      '\texec.Command("sh", "-c", x).Run()',
      '}',
      'func readCmd(r *http.Request) string { return r.FormValue("c") }',
    ].join('\n'));
    assert.equal(f.length, 1);
    assert.match(f[0].source, /^callback-param:h\.r$/);
  });

  it('a gin.Context handler value is a seeded request source', () => {
    const f = exec([
      'var m = map[string]func(*gin.Context){"a": g}',
      'func g(c *gin.Context) {',
      '\texec.Command("sh", "-c", c.Keys["x"].(string)).Run()',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
    assert.match(f[0].source, /^callback-param:g\.c$/);
  });

  it('an echo.Context handler value is a seeded request source', () => {
    const f = exec([
      'var m = map[string]func(echo.Context) error{"a": e}',
      'func e(c echo.Context) error {',
      '\texec.Command("sh", "-c", c.Path()).Run()',
      '\treturn nil',
      '}',
    ].join('\n'));
    assert.equal(f.length, 1);
    assert.match(f[0].source, /^callback-param:e\.c$/);
  });

  it('a func value typed (name string) outside a Handler field stays quiet', () => {
    assert.deepEqual(exec([
      'var m = map[string]func(string){"a": run}',
      'func run(name string) {',
      '\texec.Command("sh", "-c", name).Run()',
      '}',
    ].join('\n')), []);
  });

  it('a plain function stored in a map of funcs and only called with constants stays quiet', () => {
    assert.deepEqual(exec([
      'var cmds = map[string]func(string){"a": run}',
      'func run(arg string) {',
      '\texec.Command(arg).Run()',
      '}',
      'func main() { run("uptime") }',
    ].join('\n')), []);
  });

  it('works across files of one package through analyzeGoDirectory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-ip-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.go'), `${HEAD}func handler(w http.ResponseWriter, r *http.Request) {\n\trun(r.FormValue("c"))\n}\n`);
      fs.writeFileSync(path.join(dir, 'b.go'), 'package main\n\nimport "os/exec"\n\nfunc run(c string) {\n\texec.Command("sh", "-c", c).Run()\n}\n');
      const res = analyzeGoDirectory(dir);
      assert.equal(res.findings.filter((f) => f.rule === 'security:go-exec-command').length, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Go bounded interprocedural flow: controls (QUIET)', () => {
  it('a helper that sanitises with an allow-list switch stays quiet', () => {
    assert.deepEqual(exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\texec.Command("sh", "-c", clean(r.FormValue("c"))).Run()',
      '}',
      'func clean(s string) string {',
      '\tswitch s {',
      '\tcase "ls", "pwd":',
      '\t\treturn s',
      '\tdefault:',
      '\t\treturn "true"',
      '\t}',
      '}',
    ].join('\n')), []);
  });

  it('a constant command with a tainted separate argv element (no shell) stays quiet', () => {
    assert.deepEqual(exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\trun(r.FormValue("c"))',
      '}',
      'func run(a string) {',
      '\texec.Command("echo", a).Run()',
      '}',
    ].join('\n')), []);
  });

  it('a helper that returns a constant stays quiet', () => {
    assert.deepEqual(exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\texec.Command("sh", "-c", fixed(r.FormValue("c"))).Run()',
      '}',
      'func fixed(ignored string) string {',
      '\treturn "uptime"',
      '}',
    ].join('\n')), []);
  });

  it('a registered callback that only passes its parameter as an argv element stays quiet', () => {
    assert.deepEqual(exec([
      'var routes = map[string]func(string){"run": runIt}',
      'func runIt(in string) {',
      '\texec.Command("echo", in).Run()',
      '}',
    ].join('\n')), []);
  });

  it('a helper called only with constants stays quiet', () => {
    assert.deepEqual(exec([
      'func handler(w http.ResponseWriter, r *http.Request) {',
      '\trun("uptime")',
      '}',
      'func run(c string) {',
      '\texec.Command("sh", "-c", c).Run()',
      '}',
    ].join('\n')), []);
  });
});

describe('Go bounded interprocedural flow: bounds report NOT CHECKED', () => {
  it('an oversized helper that receives a tainted argument is listed, never silently dropped', () => {
    const filler = Array.from({ length: 1500 }, (_, i) => `\tv${i} := ${i}`).join('\n');
    const res = analyzeGoSource(`${HEAD}func handler(w http.ResponseWriter, r *http.Request) {\n\thuge(r.FormValue("c"))\n}\nfunc huge(c string) {\n${filler}\n\t_ = c\n}\n`, 'main.go');
    assert.equal(res.interprocedural.notChecked.length, 1);
    assert.equal(res.interprocedural.notChecked[0].callee, 'huge');
    assert.match(res.interprocedural.notChecked[0].reason, /over \d+ tokens/);
  });

  it('a helper chain deeper than the round bound says so', () => {
    const fns = Array.from({ length: 14 }, (_, i) => `func h${i}(a string) {\n\t${i === 13 ? 'exec.Command("sh", "-c", a).Run()' : `h${i + 1}(a)`}\n}`).join('\n');
    const res = analyzeGoSource(`${HEAD}${fns}\n`, 'main.go');
    assert.equal(res.interprocedural.notes.length, 1);
    assert.match(res.interprocedural.notes[0], /depth bound/);
  });

  it('mutually recursive helpers that reach a sink converge without a bound note', () => {
    const res = analyzeGoSource([
      HEAD.trimEnd(),
      'func a(s string, n int) { if n > 0 { b(s, n-1) } else { exec.Command("sh", "-c", s).Run() } }',
      'func b(s string, n int) { a(s, n) }',
      'func handler(w http.ResponseWriter, r *http.Request) { a(r.FormValue("c"), 3) }',
    ].join('\n'), 'main.go');
    assert.deepEqual(res.interprocedural.notes, []);
    assert.equal(res.findings.filter((f) => f.rule === 'security:go-exec-command').length, 1);
  });

  it('a small package reports no bound note', () => {
    const res = analyzeGoSource(`${HEAD}func a(s string) string { return s }\n`, 'main.go');
    assert.deepEqual(res.interprocedural.notes, []);
    assert.deepEqual(res.interprocedural.notChecked, []);
  });
});

describe('Go interprocedural flow with block scopes and advisory SQL parameters', () => {
  const viaPick = (body) => exec(`func pick(x string) string {\n${body}\n}\nfunc h(w http.ResponseWriter, r *http.Request) {\n\texec.Command(pick(r.FormValue("c"))).Run()\n}\n`).length;
  const sqlParam = (helper) => analyzeGoSource(`package p\nimport "database/sql"\n${helper}\nfunc g(db *sql.DB, name string) {\n\tdb.Query("SELECT a FROM t WHERE a=" + q(name))\n}\n`, 'main.go')
    .findings.filter((f) => f.rule === 'security:go-sql-param-format').length;

  it('a helper holding a func literal is not modelled, so the argument taint passes through', () => {
    const lit = (ret) => `\tapply(func() string {\n\t\treturn ${ret}\n\t})\n`;
    assert.equal(viaPick(`${lit('x')}\treturn "ls"`), 1);
    assert.equal(viaPick(`${lit('"ls"')}\treturn x`), 1);
  });

  it('an allow-list switch proves its own cases, not a return after it', () => {
    const sw = '\tswitch x {\n\tcase "a", "b":\n\t\treturn x\n\t}\n';
    assert.equal(viaPick(`${sw}\treturn "ls"`), 0);
    assert.equal(viaPick(`${sw}\treturn x`), 1);
  });

  it('a helper passes on the advisory SQL parameter only when it returns it', () => {
    assert.equal(sqlParam('func q(s string) string { return "`" + s + "`" }'), 1);
    assert.equal(sqlParam('func q(s string) string { return "x" }'), 0);
  });
});
