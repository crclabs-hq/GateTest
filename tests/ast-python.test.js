'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { tokenizePython, splitLogicalLines } = require('../src/core/ast-python-lexer');
const { analyzePythonSecurity } = require('../src/core/ast-python');
const {
  analyzeDocument, encodeLspMessage, createLspFrameDecoder, GateTestLspSession,
} = require('../src/core/lsp-server');

const PY_EVAL = 'ev' + 'al';
const PY_EXEC = 'ex' + 'ec';

describe('Python AST/CFG Taint Prover (Wave 7C)', () => {
  it('python:taint-sqli — catches f-string, +, %, and .format(); quiet on parameterized, int(), and allowlist', () => {
    const vulnPy = [
      'from flask import request',
      'def search_users(cursor):',
      '    uid = request.args.get("id")',
      '    cursor.execute(f"SELECT * FROM users WHERE id = {uid}")',
      '    name = request.form["name"]',
      '    q = "SELECT * FROM users WHERE name = \'" + name + "\'"',
      '    cursor.execute(q)',
      '    cursor.executemany("DELETE FROM logs WHERE tag = %s" % request.values["tag"])',
      '    Model.objects.raw("SELECT * FROM items WHERE slug = {}".format(request.GET["slug"]))',
    ].join('\n');
    const vulnRes = analyzePythonSecurity(vulnPy, 'views.py');
    assert.strictEqual(vulnRes.ok, false);
    assert.strictEqual(vulnRes.file, 'views.py');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'python:taint-sqli').length, 4);

    const safePy = [
      'from flask import request',
      'ALLOWED_COLS = {"created_at", "name"}',
      'def search_users_safe(cursor):',
      '    uid = request.args.get("id")',
      '    cursor.execute("SELECT * FROM users WHERE id = %s", (uid,))',
      '    safe_id = int(request.args.get("id"))',
      '    cursor.execute(f"SELECT * FROM users WHERE id = {safe_id}")',
      '    col = request.args.get("sort")',
      '    if col not in ALLOWED_COLS:',
      '        raise ValueError("bad sort")',
      '    cursor.execute(f"SELECT * FROM users ORDER BY {col}")',
      '    Model.objects.raw("SELECT * FROM items WHERE slug = %s", [request.GET["slug"]])',
    ].join('\n');
    const safeRes = analyzePythonSecurity(safePy, 'views_safe.py');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
  });

  it('python:taint-cmdi — catches os.system/popen & subprocess shell=True; quiet on list args & shlex.quote', () => {
    const vulnPy = [
      'import os, subprocess, sys',
      'def run_diag():',
      '    host = request.json["host"]',
      '    os.system(f"ping -c 1 {host}")',
      '    os.popen("ls " + sys.argv[1])',
      '    subprocess.run(f"tar -czf out.tgz {host}", shell=True)',
      '    subprocess.check_output("cat " + input("file: "), shell=True)',
    ].join('\n');
    const vulnRes = analyzePythonSecurity(vulnPy, 'ops.py');
    assert.strictEqual(vulnRes.ok, false);
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'python:taint-cmdi').length, 4);

    const safePy = [
      'import os, shlex, subprocess',
      'def run_diag_safe():',
      '    user_dir = request.args.get("dir")',
      '    subprocess.run(["ls", user_dir], shell=False)',
      '    subprocess.Popen(["grep", "-n", user_dir, "/var/log/app.log"])',
      '    safe_arg = shlex.quote(user_dir)',
      '    os.system(f"ls {safe_arg}")',
      '    subprocess.run(f"echo {shlex.quote(user_dir)}", shell=True)',
    ].join('\n');
    const safeRes = analyzePythonSecurity(safePy, 'ops_safe.py');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
  });

  it('python:taint-eval-exec — catches tainted eval/exec; quiet on Flask Config.from_pyfile and docstrings/comments', () => {
    const vulnPy = [
      'def calc():',
      '    expr = request.query_params["expr"]',
      `    return ${PY_EVAL}(expr)`,
      'async def run_snippet():',
      '    code = await request.body()',
      `    ${PY_EXEC}(code)`,
    ].join('\n');
    const vulnRes = analyzePythonSecurity(vulnPy, 'calc.py');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'python:taint-eval-exec').length, 2);

    const flaskConfigPy = [
      'class Config(dict):',
      '    def from_pyfile(self, filename, silent=False):',
      '        """',
      `        Docstring example: ${PY_EXEC}(request.data)`,
      '        cursor.execute(f"SELECT * FROM u WHERE id = {request.args[\'id\']}")',
      '        """',
      `        # Commented out: ${PY_EVAL}(request.args.get("x"))`,
      '        d = types.ModuleType("config")',
      '        d.__file__ = filename',
      '        with open(filename, mode="rb") as config_file:',
      `            ${PY_EXEC}(compile(config_file.read(), filename, "exec"), d.__dict__)`,
      '        return True',
    ].join('\n');
    const flaskRes = analyzePythonSecurity(flaskConfigPy, 'flask/config.py');
    assert.strictEqual(flaskRes.ok, true, `Flask Config.from_pyfile must stay quiet: ${JSON.stringify(flaskRes.findings)}`);
  });

  it('python:unsafe-pickle — catches tainted pickle/cPickle; quiet on json.loads and comments/docstrings', () => {
    const vulnPy = [
      'import pickle, cPickle, base64',
      'def load_session():',
      '    raw = request.cookies.get("sess")',
      '    obj = pickle.loads(base64.b64decode(raw))',
      '    return obj, cPickle.loads(request.data)',
    ].join('\n');
    const vulnRes = analyzePythonSecurity(vulnPy, 'session.py');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'python:unsafe-pickle').length, 2);

    const safePy = [
      'import json',
      '# pickle.loads(request.data)',
      'DOC = """pickle.loads(request.cookies["sess"])"""',
      'def load_session_safe():',
      '    return json.loads(request.data)',
    ].join('\n');
    assert.strictEqual(analyzePythonSecurity(safePy, 'session_safe.py').ok, true);
  });

  it('python:unsafe-yaml — catches yaml.load() without SafeLoader; quiet on yaml.safe_load() and SafeLoader', () => {
    const vulnPy = [
      'import yaml',
      'def parse_cfg(raw):',
      '    return yaml.load(raw), yaml.load(request.data, Loader=yaml.UnsafeLoader)',
    ].join('\n');
    assert.strictEqual(analyzePythonSecurity(vulnPy, 'cfg.py').findings.filter((f) => f.rule === 'python:unsafe-yaml').length, 2);

    const safePy = [
      'import yaml',
      'def parse_cfg_safe(raw):',
      '    return yaml.safe_load(raw), yaml.load(raw, Loader=yaml.SafeLoader), yaml.load(raw, Loader=yaml.CSafeLoader)',
    ].join('\n');
    assert.strictEqual(analyzePythonSecurity(safePy, 'cfg_safe.py').ok, true);
  });

  it('lexes and analyzes a 1 MB Python file in strictly linear time (<200ms lex, <500ms total)', () => {
    const chunk = [
      'def helper_fn(x, y):',
      '    """Docstring with triple quotes and # hash inside."""',
      '    val = f"prefix_{x}_{y}" # trailing comment',
      '    return val\n',
    ].join('\n');
    const oneMbPy = chunk.repeat(Math.ceil((1024 * 1024) / Buffer.byteLength(chunk, 'utf8')));
    assert.ok(Buffer.byteLength(oneMbPy, 'utf8') >= 1024 * 1024);

    const t0 = Date.now();
    const tokens = tokenizePython(oneMbPy);
    const lexMs = Date.now() - t0;
    assert.ok(tokens.length > 50000 && splitLogicalLines(tokens).length > 10000);
    assert.ok(lexMs < 200, `expected 1 MB lex <200ms, took ${lexMs}ms`);

    const t1 = Date.now();
    const res = analyzePythonSecurity(oneMbPy, 'big.py');
    assert.strictEqual(res.ok, true);
    assert.ok(Date.now() - t1 < 500, `expected 1 MB analysis <500ms, took ${Date.now() - t1}ms`);
  });
});

describe('Polyglot GateTest LSP Server (JS/TS + PHP/WordPress + Python)', () => {
  it('emits real offline diagnostics for .py, .php, and .js documents via analyzeDocument and GateTestLspSession', () => {
    const pyCode = [
      'import yaml',
      'def route(cursor):',
      '    uid = request.args.get("id")',
      '    cursor.execute(f"SELECT * FROM accounts WHERE id = {uid}")',
      '    return yaml.load(request.data)',
    ].join('\n');
    const pyCodes = analyzeDocument('file:///workspace/api.py', pyCode).map((d) => String(d.code));
    assert.ok(pyCodes.includes('python:taint-sqli') && pyCodes.includes('python:unsafe-yaml'));
    assert.ok(analyzeDocument('untitled:buffer-1', pyCode, 'python').some((d) => d.code === 'python:taint-sqli'));

    const phpCode = [
      '<?php',
      'function get_row_unsafe() {',
      '  global $wpdb;',
      '  $id = $_GET["id"];',
      '  return $wpdb->query("SELECT * FROM wp_users WHERE id = $id");',
      '}',
    ].join('\n');
    assert.ok(analyzeDocument('file:///workspace/plugin.php', phpCode).some((d) => d.code === 'wp-php:wpdb-sqli'));
    assert.ok(analyzeDocument('untitled:buffer-2', phpCode, 'php').some((d) => d.code === 'wp-php:wpdb-sqli'));

    const jsCode = 'function handler(req, res) { const id = req.query.id; db.query("SELECT * FROM users WHERE id = " + id); }';
    assert.ok(analyzeDocument('file:///workspace/app.js', jsCode).some((d) => String(d.code).startsWith('cfg-taint:')));

    const outbound = [];
    const session = new GateTestLspSession((msg) => outbound.push(msg));
    const decoder = createLspFrameDecoder((msg) => session.handleMessage(msg));
    decoder(encodeLspMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: 'file:///workspace/views.py', languageId: 'python', version: 1, text: pyCode } },
    }));
    decoder(encodeLspMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: 'file:///workspace/wp.php', languageId: 'php', version: 1, text: phpCode } },
    }));
    const pyPub = outbound.find((m) => m.params && m.params.uri === 'file:///workspace/views.py');
    const phpPub = outbound.find((m) => m.params && m.params.uri === 'file:///workspace/wp.php');
    assert.ok(pyPub && pyPub.params.diagnostics.some((d) => d.code === 'python:taint-sqli'));
    assert.ok(phpPub && phpPub.params.diagnostics.some((d) => d.code === 'wp-php:wpdb-sqli'));
  });
});
