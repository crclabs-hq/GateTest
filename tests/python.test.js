const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PythonModule = require('../src/modules/python');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('PythonModule — baseline shape', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-py-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exposes the expected BaseModule shape', () => {
    const mod = new PythonModule();
    assert.strictEqual(typeof mod.name, 'string');
    assert.ok(mod.name.length > 0);
    assert.strictEqual(typeof mod.description, 'string');
    assert.ok(mod.description.length > 0);
    assert.strictEqual(typeof mod.run, 'function');
  });

  it('runs without throwing on an empty project root', async () => {
    const mod = new PythonModule();
    const result = makeResult();
    await assert.doesNotReject(mod.run(result, { projectRoot: tmp }));
  });
});

describe('PythonModule — exec/eval are builtins, not methods (2026-08-18 audit)', () => {
  const { LANGUAGE_SPECS } = require('../src/core/universal-checker');
  const rule = (n) => LANGUAGE_SPECS.python.patterns.find((p) => p.name === n).pattern;
  it('does not flag SQLModel `session.exec(select(...))` or `cursor.exec(`', () => {
    assert.strictEqual(rule('exec').test('    results = session.exec(select(Hero)).all()'), false);
    assert.strictEqual(rule('exec').test('    cursor.exec(query)'), false);
    assert.strictEqual(rule('eval').test('    node.eval(ctx)'), false);
  });
  it('POSITIVE CONTROL: the real builtins still fire', () => {
    assert.strictEqual(rule('exec').test('    exec(compile(code, name, "exec"))'), true);
    assert.strictEqual(rule('eval').test('    return eval(expr)'), true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Measured on django/django @b3f4d83 (2026-09-05), --suite full: 89 blocking.
// ─────────────────────────────────────────────────────────────────────────────
describe('PythonModule — django @b3f4d83', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-py-django-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(rel, source) {
    const f = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, source);
    const result = makeResult();
    await new PythonModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.name.startsWith('python:'));
  }
  const rules = (found) => found.map((c) => c.name.split(':')[1]);

  it('`def eval(self, context)` is a definition, not a call to the builtin', async () => {
    // django/template/smartif.py:59 — expression nodes define an eval method.
    // Four of Django's eight real-source hits were definitions.
    const found = await scan('app/smartif.py', 'class Op:\n    def eval(self, context):\n        return True\n');
    assert.deepStrictEqual(rules(found).filter((r) => r === 'eval'), []);
  });

  it('a real eval call still fires', async () => {
    const found = await scan('app/q.py', 'return eval(code, {}, {"datetime": datetime})\n');
    assert.ok(rules(found).includes('eval'));
  });

  it('sql-concat inside a test tree is a warning, not an error', async () => {
    // tests/backends/tests.py — 30 of 39 sql-concat findings were the test
    // suite building the SQL it then asserts on.
    const found = await scan('tests/backends/tests.py',
      'cursor.execute("SELECT * FROM t WHERE id = " + str(pk))\n');
    const sc = found.find((c) => c.name.startsWith('python:sql-concat'));
    assert.ok(sc, 'still reported');
    assert.strictEqual(sc.severity, 'warning');
  });

  it('sql-concat in application code is still an error', async () => {
    const found = await scan('app/views.py', 'cursor.execute("SELECT * FROM t WHERE id = " + str(pk))\n');
    const sc = found.find((c) => c.name.startsWith('python:sql-concat'));
    assert.ok(sc); assert.strictEqual(sc.severity, 'error');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// flask @d318b683 and django @b3f4d83a — eval/exec of a file or a line the
// OPERATOR supplied at their own terminal. Corpus: flask 2 blocking, django 46.
// ─────────────────────────────────────────────────────────────────────────────
describe('PythonModule — operator-supplied code in an interactive shell', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-py-shell-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(source) {
    fs.writeFileSync(path.join(tmp, 'app.py'), source);
    const result = makeResult();
    await new PythonModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.name.split(':')[1]);
  }

  // flask/src/flask/cli.py:1020-1023
  const FLASK = [
    'def shell_command():',
    '    startup = os.environ.get("PYTHONSTARTUP")',
    '    if startup and os.path.isfile(startup):',
    '        with open(startup) as f:',
    '            eval(compile(f.read(), startup, "exec"), ctx)',
    '',
  ].join('\n');
  // django/core/management/commands/shell.py:77-89
  const DJANGO = [
    'def python(self, options):',
    '    for pythonrc in OrderedSet(',
    '        [os.environ.get("PYTHONSTARTUP"), os.path.expanduser("~/.pythonrc.py")]',
    '    ):',
    '        with open(pythonrc) as handle:',
    '            pythonrc_code = handle.read()',
    '        try:',
    '            exec(compile(pythonrc_code, pythonrc, "exec"), imported_objects)',
    '        except Exception:',
    '            traceback.print_exc()',
    '',
  ].join('\n');
  // django/db/migrations/questioner.py:128-168 (trimmed)
  const QUESTIONER = [
    'def _ask_default(self, default=""):',
    '    while True:',
    '        try:',
    '            code = input()',
    '        except KeyboardInterrupt:',
    '            sys.exit(1)',
    '        if not code and default:',
    '            code = default',
    '        try:',
    '            return eval(code, {}, {"datetime": datetime, "timezone": timezone})',
    '        except Exception as e:',
    '            print(e)',
    '',
  ].join('\n');

  it('flask: exec of the PYTHONSTARTUP file the operator named is the interpreter\'s own behaviour', async () => {
    assert.deepStrictEqual(await scan(FLASK), []);
  });

  it('django: the same idiom bound through a for-loop over environ is quiet', async () => {
    assert.deepStrictEqual(await scan(DJANGO), []);
  });

  it('django: eval of what the operator typed at input() is quiet', async () => {
    assert.deepStrictEqual(await scan(QUESTIONER), []);
  });

  it('CONTROL: compile-and-exec of a file named by a REQUEST still fires', async () => {
    const found = await scan(FLASK.replace('os.environ.get("PYTHONSTARTUP")', 'request.args.get("startup")'));
    assert.ok(found.includes('eval'), 'filename from the network is not the interpreter idiom');
  });

  it('CONTROL: PYTHONSTARTUP elsewhere in the file does not exempt a different variable', async () => {
    const found = await scan(FLASK + 'def other():\n    name = request.args["f"]\n    exec(compile(open(name).read(), name, "exec"))\n');
    assert.ok(found.includes('exec'), 'the proof is per-variable, not per-file');
  });

  it('CONTROL: compile of request data still fires even beside a startup read', async () => {
    const found = await scan(FLASK.replace('compile(f.read(), startup', 'compile(request.data, startup'));
    assert.ok(found.includes('eval'), 'the source argument must be the opened file, not a request');
  });

  it('CONTROL: eval of a name assigned from the request still fires', async () => {
    const found = await scan(QUESTIONER.replace('code = input()', 'code = request.POST["code"]'));
    assert.ok(found.includes('eval'));
  });

  it('CONTROL: one request-derived assignment among input() ones keeps the finding', async () => {
    const found = await scan(QUESTIONER.replace('code = default', 'code = request.GET["c"]'));
    assert.ok(found.includes('eval'));
  });

  it('CONTROL: eval of a function PARAMETER (caller-supplied) still fires', async () => {
    const found = await scan('def run(self, code):\n    code = input()\n    return eval(code)\n');
    assert.ok(found.includes('eval'));
  });

  it('CONTROL: a bare eval(expr) outside any prompt still fires', async () => {
    assert.ok((await scan('def f(expr):\n    return eval(expr)\n')).includes('eval'));
  });

  // Review of 7dbe8818: the proofs judged the line, not the call, saw only
  // `name =` / `for name in` bindings, and never proved compile()'s source.
  describe('the proof is per call and per binding (review of 7dbe8818)', () => {
    const insertAfter = (src, anchor, extra) => src.replace(anchor, `${anchor}\n${extra}`);
    const START = '    startup = os.environ.get("PYTHONSTARTUP")';

    it('a request exec beside a proven startup exec on one line fires, in either order', async () => {
      const header = 'def shell():\n    startup = os.environ.get("PYTHONSTARTUP")\n    with open(startup) as f:\n';
      const proven = 'exec(compile(f.read(), startup, "exec"), ctx)';
      assert.ok((await scan(`${header}        exec(request.args['x']); ${proven}\n`)).includes('exec'));
      assert.ok((await scan(`${header}        ${proven}; exec(request.args['x'])\n`)).includes('exec'));
    });

    it('a second binding of the filename, in any form, withholds the exemption', async () => {
      for (const extra of [
        '    startup += request.args["f"]',
        '    a, startup = 1, request.args["f"]',
        '    (a, startup) = (1, request.args["f"])',
        '    a = startup = request.args["f"]',
        '    startup: str = request.args["f"]',
        '    if (startup := request.args["f"]):\n        pass',
        '    with open("x") as startup:\n        pass',
        '    for startup in request.args["fs"]:\n        pass',
        '    global startup',
      ]) {
        const found = await scan(insertAfter(FLASK, START, extra));
        assert.ok(found.includes('eval'), `must fire with: ${extra}`);
      }
    });

    it('a parameter that shadows the filename withholds the exemption', async () => {
      const found = await scan(FLASK.replace('def shell_command():', 'def shell_command(startup):'));
      assert.ok(found.includes('eval'));
    });

    it('a filename bound in ANOTHER function does not carry over', async () => {
      const found = await scan('def a():\n    startup = os.environ.get("PYTHONSTARTUP")\n\ndef b(startup):\n    with open(startup) as f:\n        eval(compile(f.read(), startup, "exec"), ctx)\n');
      assert.ok(found.includes('eval'));
    });

    it('compile() of a request-derived source fires even with a proven filename', async () => {
      assert.ok((await scan(insertAfter(FLASK.replace('compile(f.read(), startup', 'compile(data, startup'), START, '    data = request.data'))).includes('eval'));
      assert.ok((await scan(FLASK.replace('compile(f.read(), startup', 'compile(request.data, startup'))).includes('eval'));
    });

    it('a handle opened from a DIFFERENT file than the filename fires', async () => {
      const found = await scan(FLASK.replace('with open(startup) as f:', 'with open(request.args["f"]) as f:'));
      assert.ok(found.includes('eval'));
    });

    it('a handle with a second binding fires', async () => {
      const found = await scan(insertAfter(FLASK, '        with open(startup) as f:', '            f = request.stream'));
      assert.ok(found.includes('eval'));
    });

    it('a for-loop over the startup file PLUS another entry fires', async () => {
      const src = DJANGO.replace('os.path.expanduser("~/.pythonrc.py")', 'request.args["rc"]');
      assert.ok((await scan(src)).includes('exec'));
    });

    it('interactive eval: a second binding of the typed name fires, in any form', async () => {
      for (const extra of [
        '            code += request.GET["c"]',
        '            a, code = 1, request.GET["c"]',
        '            with open("x") as code:\n                pass',
        '            for code in request.GET["cs"]:\n                pass',
        '            if (code := request.GET["c"]):\n                pass',
      ]) {
        const found = await scan(insertAfter(QUESTIONER, '            code = input()', extra));
        assert.ok(found.includes('eval'), `must fire with: ${extra}`);
      }
    });
  });
});

describe('PythonModule — Wave 27 real-world FP fixes (pickle self-roundtrip, shadowed builtins, plain literal eval)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-py-w27-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scanAll(source) {
    fs.writeFileSync(path.join(tmp, 'app.py'), source);
    const result = makeResult();
    await new PythonModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed).map((c) => c.name.split(':')[1]);
  }

  it('python:pickle-load stays quiet on pickle.loads(pickle.dumps(...)) while flagging untrusted loads', async () => {
    assert.deepStrictEqual(await scanAll('import pickle\ncopy = pickle.loads(pickle.dumps(obj, protocol=4))\n'), []);
    assert.deepStrictEqual(await scanAll('import pickle\nx = pickle.loads(pickle.dumps(a) + raw)\n'), ['pickle-load']);
    assert.deepStrictEqual(await scanAll('import pickle\nx = pickle.loads(pickle.dumps(a)); y = pickle.loads(raw)\n'), ['pickle-load']);
    assert.deepStrictEqual(await scanAll('import pickle\nx = pickle.load(fh)\n'), ['pickle-load']);
  });

  it('python:eval/exec stay quiet on 0-arg calls, shadowed local/module def or import, and plain literal eval', async () => {
    assert.deepStrictEqual(await scanAll('def eval():\n    return 1\neval()\n'), []);
    assert.deepStrictEqual(await scanAll('def outer(defs):\n    def eval(name, flag=True):\n        return name\n    return eval(defs, flag=False)\n'), []);
    assert.deepStrictEqual(await scanAll('def evlis(x, L): return [eval(x[0], L)] if x else []\ndef eval(e, L): return e\n'), []);
    assert.deepStrictEqual(await scanAll('def run(df):\n    from pandas.core.computation.eval import eval\n    return eval(df)\n'), []);
    assert.deepStrictEqual(await scanAll("f = eval('gaussianBlur')\n"), []);
  });

  it('CONTROL: class method def eval(c), builtins import, conditional local shadow, and multi-arg/dynamic eval still fire', async () => {
    assert.deepStrictEqual(await scanAll('class Exp:\n    def eval(c):\n        return eval(c.alg)\n'), ['eval']);
    assert.deepStrictEqual(await scanAll('from builtins import eval\ndef run(x):\n    return eval(x)\n'), ['eval']);
    assert.deepStrictEqual(await scanAll('def run(x):\n    return eval(f"dict({x})")\n'), ['eval']);
    assert.deepStrictEqual(await scanAll('def run(x):\n    return eval("x" + x)\n'), ['eval']);
    assert.deepStrictEqual(await scanAll('def run(user_input, debug):\n    if debug:\n        from custom import eval\n    return eval(user_input)\n'), ['eval']);
    assert.deepStrictEqual(await scanAll('def run(user_input):\n    try:\n        def eval(v): return v\n    except Exception:\n        pass\n    return eval(user_input)\n'), ['eval']);
    assert.deepStrictEqual(await scanAll("def run(untrusted_globals):\n    return eval('x', untrusted_globals)\n"), ['eval']);
  });
});
