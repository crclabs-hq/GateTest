'use strict';

/**
 * Recall controls for the Polyglot AppSec Python and Go provers, from the 29 Nov audit
 * (DSVW and go-test-bench reported PASSED with 0 findings). Every sink has a FIRE case and a
 * QUIET case; the QUIET case is the parameterised or constant idiom beside it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { analyzePythonSecurity } = require('../src/core/ast-python');
const { tokenizePython, splitLogicalLines } = require('../src/core/ast-python-lexer');
const { analyzeGoSource } = require('../src/core/go-ast-prover');
const { createCoreContext } = require('../src/core/pack-context');
const pack = require('../packs/polyglot-appsec');

const py = (body, header = 'import http.server, sqlite3, pickle, subprocess\n') => analyzePythonSecurity(
  `${header}class H(http.server.BaseHTTPRequestHandler):\n    def do_GET(self):\n${body.split('\n').map((l) => `        ${l}`).join('\n')}\n`,
  'h.py',
).findings.map((f) => f.rule);
const HANDLER_HEAD = 'path, query = self.path.split("?", 1)\nparams = dict(q.split("=") for q in query.split("&"))\ncursor = conn.cursor()\n';

describe('python http.server sources', () => {
  it('FIRES: SQL built by concatenation from self.path-derived params', () => {
    assert.deepEqual(py(`${HANDLER_HEAD}cursor.execute("SELECT * FROM u WHERE id=" + params["id"])`), ['python:taint-sqli']);
  });
  it('QUIET: parameterised query beside it', () => {
    assert.deepEqual(py(`${HANDLER_HEAD}cursor.execute("SELECT * FROM u WHERE id=?", (params["id"],))`), []);
  });
  it('FIRES: pickle.loads on request data', () => {
    assert.deepEqual(py(`${HANDLER_HEAD}x = pickle.loads(params["o"].encode())`), ['python:unsafe-pickle']);
  });
  it('QUIET: pickle.loads on a literal', () => {
    assert.deepEqual(py(`${HANDLER_HEAD}x = pickle.loads(b"\\x80\\x04N.")`), []);
  });
  it('FIRES: subprocess shell=True on request data', () => {
    assert.deepEqual(py(`${HANDLER_HEAD}subprocess.run("nslookup " + params["d"], shell=True)`), ['python:taint-cmdi']);
  });
  it('QUIET: subprocess with an argv list and no shell, and a constant command', () => {
    assert.deepEqual(py(`${HANDLER_HEAD}subprocess.run(["nslookup", params["d"]])`), []);
    assert.deepEqual(py(`${HANDLER_HEAD}subprocess.run("uptime", shell=True)`), []);
  });
  it('QUIET: self.path is not a source in a file that is not an http.server handler', () => {
    const src = 'import sqlite3\nclass R:\n    def f(self):\n        cursor.execute("SELECT 1 WHERE p=" + self.path)\n';
    assert.deepEqual(analyzePythonSecurity(src, 'r.py').findings, []);
  });
  it('FIRES: the sink after a `;` on the same physical line keeps the def scope (DSVW shape)', () => {
    assert.deepEqual(py(`${HANDLER_HEAD}p = 1; q = 2\ncursor.execute("SELECT " + params["id"])`), ['python:taint-sqli']);
    const lines = splitLogicalLines(tokenizePython('if a:\n    p = 1; q = 2\n'));
    assert.deepEqual(lines.map((l) => l.indent), [0, 4, 4]);
  });
  it('FIRES: Flask request.args and Django request.GET still reach execute', () => {
    const flask = analyzePythonSecurity('from flask import request\ndef v():\n    cursor.execute("SELECT " + request.args["id"])\n', 'f.py');
    assert.deepEqual(flask.findings.map((f) => f.rule), ['python:taint-sqli']);
    const quiet = analyzePythonSecurity('from flask import request\ndef v():\n    cursor.execute("SELECT 1")\n', 'f.py');
    assert.deepEqual(quiet.findings, []);
  });
});

const go = (body, params = 'in string') => analyzeGoSource(
  `package x\nimport ("database/sql"; "fmt"; "net/http"; "strconv")\nfunc h(db *sql.DB, ${params}) {\n${body}\n}\n`, 'x.go',
).findings;

describe('go SQL construction', () => {
  it('FIRES (advisory): a string parameter formatted into a query, inside a switch case', () => {
    const f = analyzeGoSource([
      'package x', 'import ("database/sql"; "fmt")',
      'func (s S) h(mode int, in string, _ interface{}) {',
      '  switch mode {', '  case 1:', '    query := fmt.Sprintf("SELECT \'%s\' as \'%s\'", in, "test")', '    _, _ = s.db.Exec(query)', '  }', '}', '',
    ].join('\n'), 'x.go').findings;
    assert.equal(f.length, 1);
    assert.equal(f[0].rule, 'security:go-sql-param-format');
    assert.equal(f[0].standing, 'ADVISORY');
    assert.equal(f[0].severity, 'warning');
  });
  it('QUIET: the parameterised idiom beside it', () => {
    assert.deepEqual(go('  q := "SELECT ?"\n  _, _ = db.Exec(q, in)'), []);
    assert.deepEqual(go('  _, _ = db.Query("SELECT * FROM t WHERE a = $1", in)'), []);
  });
  it('QUIET: a wrapper that passes its string parameter straight through, and a constant Sprintf', () => {
    assert.deepEqual(go('  _, _ = db.Query(in)', 'in string'), []);
    assert.deepEqual(go('  q := fmt.Sprintf("SELECT %d", 1)\n  _, _ = db.Query(q)'), []);
  });
  it('QUIET: a parameter converted through strconv is a number, not SQL text', () => {
    assert.deepEqual(go('  n, _ := strconv.Atoi(in)\n  q := fmt.Sprintf("SELECT %d", n)\n  _, _ = db.Query(q)'), []);
  });
  it('QUIET: non-string parameters never seed the rule', () => {
    assert.deepEqual(go('  q := fmt.Sprintf("SELECT %d", id)\n  _, _ = db.Query(q)', 'id int'), []);
  });
  it('FIRES (blocking): request values still block, including r.FormValue, mux.Vars and r.URL.Query', () => {
    for (const src of ['r.FormValue("id")', 'mux.Vars(r)["id"]', 'r.URL.Query().Get("id")']) {
      const f = analyzeGoSource(
        `package x\nimport ("database/sql"; "fmt"; "net/http")\nfunc h(db *sql.DB, r *http.Request) {\n  id := ${src}\n  q := fmt.Sprintf("SELECT %s", id)\n  _, _ = db.Query(q)\n}\n`,
        'x.go',
      ).findings;
      assert.deepEqual(f.map((x) => x.rule), ['security:go-sql-concat'], src);
      assert.equal(f[0].standing, undefined);
    }
  });
  it('QUIET: request value passed as a bound parameter', () => {
    const f = analyzeGoSource(
      'package x\nimport ("database/sql"; "net/http")\nfunc h(db *sql.DB, r *http.Request) {\n  id := r.FormValue("id")\n  _, _ = db.Query("SELECT * FROM t WHERE a = $1", id)\n}\n', 'x.go',
    ).findings;
    assert.deepEqual(f, []);
  });
});

describe('polyglot-appsec pack verdicts', () => {
  const run = (rel, content) => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-poly-recall-'));
    try {
      fs.writeFileSync(path.join(dir, rel), content);
      return pack.run(createCoreContext({ repoRoot: path.resolve(__dirname, '..') }), dir);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  it('a Python http.server handler with concatenated SQL is BLOCKED, not PASSED', () => {
    const r = run('h.py', 'import http.server\nclass H(http.server.BaseHTTPRequestHandler):\n    def do_GET(self):\n        cursor.execute("SELECT " + self.path)\n');
    assert.equal(r.verdict, 'BLOCKED');
  });
  it('a Go string-parameter SQL format is ADVISORY (warning standing), never BLOCKED', () => {
    const r = run('h.go', 'package x\nimport ("database/sql"; "fmt")\nfunc h(db *sql.DB, in string) {\n  q := fmt.Sprintf("SELECT %s", in)\n  _, _ = db.Exec(q)\n}\n');
    assert.equal(r.verdict, 'ADVISORY');
    assert.equal(r.findings[0].decision.effect, 'warn');
  });
  it('QUIET: the parameterised Go query passes', () => {
    const r = run('h.go', 'package x\nimport "database/sql"\nfunc h(db *sql.DB, in string) {\n  _, _ = db.Exec("SELECT ?", in)\n}\n');
    assert.equal(r.verdict, 'PASSED');
  });
});

describe('go param-format: numeric verbs with provably numeric arguments', () => {
  const rules = (body, params) => go(body, params).map((x) => x.rule);
  const q = (fmtArgs) => `  q := fmt.Sprintf(${fmtArgs})\n  _, _ = db.Query(q)`;
  it('QUIET: %d with len(), cap(), an int literal, or a locally declared int', () => {
    assert.deepEqual(rules(q('"SELECT a FROM t LIMIT %d", len(in)')), []);
    assert.deepEqual(rules(q('"SELECT a FROM t LIMIT %d", cap(in)')), []);
    assert.deepEqual(rules(q('"SELECT a FROM t LIMIT %d", 10')), []);
    assert.deepEqual(rules('  var n int\n  _, _ = db.Query(fmt.Sprintf("SELECT a FROM t LIMIT %d", n))'), []);
    assert.deepEqual(rules('  n := 5\n  _, _ = db.Query(fmt.Sprintf("SELECT a FROM t LIMIT %5d OFFSET %x", n, 3))'), []);
  });
  it('FIRES: a string verb or %v with a string parameter, mixed verbs where one argument is the parameter', () => {
    assert.deepEqual(rules(q('"SELECT a FROM t WHERE x = \'%s\'", in')), ['security:go-sql-param-format']);
    assert.deepEqual(rules(q('"SELECT a FROM t WHERE x = %v", in')), ['security:go-sql-param-format']);
    assert.deepEqual(rules(q('"SELECT a FROM t WHERE x = %q", in')), ['security:go-sql-param-format']);
    assert.deepEqual(rules(q('"SELECT a FROM t WHERE x = \'%s\' LIMIT %d", in, len(in)')), ['security:go-sql-param-format']);
  });
  it('FIRES: %d with an argument whose type is not proven numeric (a string parameter, a name never declared int)', () => {
    assert.deepEqual(rules(q('"SELECT a FROM t LIMIT %d", in')), ['security:go-sql-param-format']);
    assert.deepEqual(rules(q('"SELECT a FROM t LIMIT %d", in + "x"')), ['security:go-sql-param-format']);
    assert.deepEqual(rules('  var n string\n  q := fmt.Sprintf("SELECT %d, %s", len(in), n+in)\n  _, _ = db.Query(q)'), ['security:go-sql-param-format']);
  });
  it('FIRES: the nearest declaration decides, so a shadowing string n is not the outer int n', () => {
    assert.deepEqual(rules('  var n int\n  if in != "" {\n    n := in\n    _, _ = db.Query(fmt.Sprintf("SELECT %d", n))\n  }'), ['security:go-sql-param-format']);
    assert.deepEqual(rules('  n := in\n  _, _ = db.Query(fmt.Sprintf("SELECT %d", n))'), ['security:go-sql-param-format']);
  });
  it('FIRES (blocking): %d beside a request value is still go-sql-concat', () => {
    const f = analyzeGoSource(
      'package x\nimport ("database/sql"; "fmt"; "net/http")\nfunc h(db *sql.DB, r *http.Request, in []string) {\n  _, _ = db.Query(fmt.Sprintf("SELECT %d WHERE x = \'%s\'", len(in), r.FormValue("x")))\n}\n', 'x.go',
    ).findings;
    assert.deepEqual(f.map((x) => x.rule), ['security:go-sql-concat']);
  });
});
