'use strict';
/**
 * Constant propagation at taint sinks (answer-key work, 2026-11-29).
 *
 * The OWASP Benchmark trap shapes, as control pairs. In every pair the
 * VULNERABLE line still fires and the constant-reassigned twin stays quiet:
 *   - a map's safe constant key        (Java BenchmarkTest00113, Python 00349)
 *   - a decidable constant branch      (Java 00114, Python 00513)
 *   - a guard admitting one quoted plain literal (Python 00073)
 * plus the real-code config-file shape (flask Config.from_pyfile) paired with
 * the exec of request input that must keep firing. Shapes are written out
 * here; nothing is copied from the GPL datasets.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runLanguageChecks } = require('../src/core/universal-checker');

function scan(lang, file, source) {
  const dir = makeTempDir('gt-constflow-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', file), source);
  const checks = [];
  runLanguageChecks(lang, dir, { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } });
  return checks.filter((c) => !c.passed).map((c) => c.name.split(':')[1]);
}
const py = (body) => scan('python', 'a.py', `def view(request):\n\tparam = request.args.get("p")\n${body.split('\n').map((l) => `\t${l}`).join('\n')}\n`);
const java = (body) => scan('java', 'A.java', `class A { void m(String param) throws Exception {\n${body}\n} }\n`);

describe('python constant flow: map key', () => {
  const head = "m = {}\nm['a'] = 'safe'\nm['b'] = param\n";
  it('FIRES: the value read back is the tainted key', () => {
    assert.deepStrictEqual(py(`${head}bar = m['b']\nimport pickle\npickle.loads(bar)`), ['pickle-load']);
  });
  it('QUIET: the value read back is the safe constant key', () => {
    assert.deepStrictEqual(py(`${head}bar = m['b']\nbar = m['a']\nimport pickle\npickle.loads(bar)`), []);
  });
  it('FIRES: an unknown key may name the tainted entry', () => {
    assert.deepStrictEqual(py(`${head}bar = m[param]\neval(bar)`), ['eval']);
  });
  it('FIRES: the map is handed to a callee that may rewrite it', () => {
    assert.deepStrictEqual(py(`${head}bar = m['a']\nmutate(m)\neval(bar)`), []); // read BEFORE the call: still the constant
    assert.deepStrictEqual(py(`${head}mutate(m)\nbar = m['a']\neval(bar)`), ['eval']);
  });
});

describe('python constant flow: decidable branch', () => {
  it('FIRES: the tainted branch is the one taken', () => {
    assert.deepStrictEqual(py("num = 86\nif 7 * 42 - num < 200:\n\tbar = 'k'\nelse:\n\tbar = param\nimport yaml\nyaml.load(bar, Loader=yaml.Loader)"), ['yaml-unsafe-load']);
  });
  it('QUIET: the constant branch is the one taken (7*42-86 > 200)', () => {
    assert.deepStrictEqual(py("num = 86\nif 7 * 42 - num > 200:\n\tbar = 'k'\nelse:\n\tbar = param\nimport yaml\nyaml.load(bar, Loader=yaml.Loader)"), []);
  });
  it('QUIET: a conditional expression with a decidable test', () => {
    assert.deepStrictEqual(py("num = 106\nbar = 'k' if 7 * 18 + num > 200 else param\nexec(bar)"), []);
  });
  it('FIRES: an undecidable test joins both branches, one of them tainted', () => {
    assert.deepStrictEqual(py("if param:\n\tbar = 'k'\nelse:\n\tbar = param\nexec(bar)"), ['exec']);
  });
  it('FIRES: a loop may rebind the name, so the earlier constant is not proven', () => {
    assert.deepStrictEqual(py("bar = 'k'\nfor x in param:\n\tbar = x\neval(bar)"), ['eval']);
  });
  it('FIRES: a walrus in an if test rebinds the name (QUIET without it)', () => {
    assert.deepStrictEqual(py("bar = 'k'\nif (bar := param):\n\tpass\neval(bar)"), ['eval']);
    assert.deepStrictEqual(py("bar = 'k'\nif param == 'a':\n\tpass\neval(bar)"), []);
  });
  it('FIRES: a walrus in an elif or while test rebinds the name', () => {
    assert.deepStrictEqual(py("bar = 'k'\nif param == 'a':\n\tpass\nelif (bar := param):\n\tpass\neval(bar)"), ['eval']);
    assert.deepStrictEqual(py("bar = 'k'\nwhile (bar := param):\n\tbreak\neval(bar)"), ['eval']);
  });
  it('FIRES: a global declaration lets another function rebind the name', () => {
    assert.deepStrictEqual(scan('python', 'g.py', "bar = 'k'\ndef set_it(v):\n\tglobal bar\n\tbar = v\ndef view():\n\teval(bar)\n"), ['eval']);
  });
});

describe('python constant flow: quoted-literal guard', () => {
  const guard = "if not bar.startswith('\\'') or not bar.endswith('\\'') or '\\'' in bar[1:-1]:\n\treturn 'plain literal only'\n";
  it('FIRES: no guard', () => {
    assert.deepStrictEqual(py('bar = param\neval(bar)'), ['eval']);
  });
  it('QUIET: only a single quoted plain literal passes the guard', () => {
    assert.deepStrictEqual(py(`bar = param\n${guard}eval(bar)`), []);
  });
  it('FIRES: the name is rebound after the guard', () => {
    assert.deepStrictEqual(py(`bar = param\n${guard}bar = param + "x"\neval(bar)`), ['eval']);
  });
  it('FIRES: a guard that does not return does not admit anything', () => {
    assert.deepStrictEqual(py("bar = param\nif not bar.startswith('\\'') or not bar.endswith('\\'') or '\\'' in bar[1:-1]:\n\tlog(bar)\neval(bar)"), ['eval']);
  });
  it('FIRES: the guard is about another name', () => {
    assert.deepStrictEqual(py(`bar = param\nother = param\n${guard.replace(/bar/g, 'other')}eval(bar)`), ['eval']);
  });
});

describe('python config-file exec (flask Config.from_pyfile shape)', () => {
  const flask = (decorator, rebind) => scan('python', 'config.py', `class Config:\n\t${decorator}def from_pyfile(self, filename, silent=False):\n\t\t${rebind}\n\t\td = {}\n\t\twith open(filename, mode="rb") as config_file:\n\t\t\texec(compile(config_file.read(), filename, "exec"), d)\n`);
  it('QUIET: the code is the file the function was handed the path of', () => {
    assert.deepStrictEqual(flask('', 'filename = os.path.join(self.root_path, filename)'), []);
  });
  it('FIRES: exec of request input', () => {
    assert.deepStrictEqual(py('exec(compile(param, "x", "exec"))'), ['exec']);
  });
  it('FIRES: the path was read from the request', () => {
    assert.deepStrictEqual(flask('', 'filename = request.args["f"]'), ['exec']);
  });
  it('FIRES: the loader is a decorated route handler', () => {
    assert.deepStrictEqual(flask('@app.route("/<filename>")\n\t', 'filename = os.path.join(self.root_path, filename)'), ['exec']);
  });
});

describe('java constant flow: sql-concat', () => {
  const sql = '"INSERT INTO t (a) VALUES (\'" + bar + "\')"';
  const map = 'java.util.HashMap<String,Object> m = new java.util.HashMap<String,Object>();\nm.put("a", "safe");\nm.put("b", param);\n';
  const sink = `String sql = ${sql};\njava.sql.Statement s = null;\ns.executeUpdate(sql);`;
  it('FIRES: the value read back is the tainted key', () => {
    assert.deepStrictEqual(java(`${map}String bar = (String) m.get("b");\n${sink}`), ['sql-concat']);
  });
  it('QUIET: the value read back is the safe constant key', () => {
    assert.deepStrictEqual(java(`${map}String bar = (String) m.get("b");\nbar = (String) m.get("a");\n${sink}`), []);
  });
  it('FIRES: the tainted branch is the one taken', () => {
    assert.deepStrictEqual(java(`String bar;\nint num = 86;\nif ((7*42) - num < 200) bar = "k"; else bar = param;\n${sink}`), ['sql-concat']);
  });
  it('QUIET: the constant branch is the one taken', () => {
    assert.deepStrictEqual(java(`String bar;\nint num = 86;\nif ((7*42) - num > 200) bar = "k"; else bar = param;\n${sink}`), []);
  });
  it('QUIET: a ternary on a decidable test', () => {
    assert.deepStrictEqual(java(`int num = 106;\nString bar = (7*18) + num > 200 ? "k" : param;\n${sink}`), []);
  });
  it('FIRES: a switch on a constant that lands in the tainted case', () => {
    const sw = (idx) => `String bar;\nString g = "ABC";\nchar t = g.charAt(${idx});\nswitch (t) {\n case 'A': bar = param; break;\n case 'B': bar = "k"; break;\n default: bar = param; break;\n}\n${sink}`;
    assert.deepStrictEqual(java(sw(0)), ['sql-concat']);
    assert.deepStrictEqual(java(sw(1)), []);
  });
  it('FIRES: a loop may rebind the name', () => {
    assert.deepStrictEqual(java(`String bar = "k";\nfor (String x : param.split(",")) { bar = x; }\n${sink}`), ['sql-concat']);
  });
  it('FIRES: the parameter itself', () => {
    assert.deepStrictEqual(java(`String bar = param;\n${sink}`), ['sql-concat']);
  });
});
