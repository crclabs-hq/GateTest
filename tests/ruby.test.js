const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const RubyModule = require('../src/modules/ruby');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('RubyModule — baseline shape', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ruby-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exposes the expected BaseModule shape', () => {
    const mod = new RubyModule();
    assert.strictEqual(typeof mod.name, 'string');
    assert.ok(mod.name.length > 0);
    assert.strictEqual(typeof mod.description, 'string');
    assert.ok(mod.description.length > 0);
    assert.strictEqual(typeof mod.run, 'function');
  });

  it('runs without throwing on an empty project root', async () => {
    const mod = new RubyModule();
    const result = makeResult();
    await assert.doesNotReject(mod.run(result, { projectRoot: tmp }));
  });
});

describe('RubyModule — eval rule targets non-literal arguments (2026-08-18 audit)', () => {
  const { LANGUAGE_SPECS } = require('../src/core/universal-checker');
  const rule = LANGUAGE_SPECS.ruby.patterns.find((p) => p.name === 'eval').pattern;
  it('eval of a STRING LITERAL is the safe form and is not flagged', () => {
    assert.strictEqual(rule.test(`  buf = binding.eval('@_out_buf')`), false);
    assert.strictEqual(rule.test(`  eval("1 + 1")`), false);
  });
  it('POSITIVE CONTROL: eval of a variable / expression fires', () => {
    assert.strictEqual(rule.test(`  eval(params[:code])`), true);
    assert.strictEqual(rule.test(`  instance_eval user_input`), true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Measured on rails/rails @1ec64ce (2026-09-05), --suite full: 56 blocking.
// `ruby:eval` accounted for 54 findings and `ruby:system-interp` for 14, and
// the majority of both were not what the rule names.
// ─────────────────────────────────────────────────────────────────────────────
describe('RubyModule — rails @1ec64ce: what a method NAME is not', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ruby-rails-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(rel, source) {
    const f = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, source);
    const result = makeResult();
    await new RubyModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.name.startsWith('ruby:'));
  }
  const rules = (found) => found.map((c) => c.name.split(':')[1]);

  it('a database connection\'s .exec is a query, not a shell', async () => {
    // actioncable/lib/action_cable/subscription_adapter/postgresql.rb:22 —
    // reported as command injection. `exec` on a receiver is a method; the
    // shell is `Kernel#exec`, `system`, or a backtick literal.
    const found = await scan('lib/pg.rb', 'pg_conn.exec("NOTIFY #{pg_conn.escape_identifier(channel)}")\n');
    assert.deepStrictEqual(rules(found).filter((r) => r === 'system-interp'), []);
  });

  it('a backtick-quoted word inside an error message is prose', async () => {
    // actionpack/lib/action_dispatch/http/param_builder.rb:139 and dozens like
    // it. A first fix matched any `` `…#{ `` and took the repo from 56 to 127
    // blocking on lines like this one.
    const found = await scan('lib/p.rb',
      'raise ParameterTypeError, "expected Array (got #{params[k].class.name}) for `#{k}`"\n');
    assert.deepStrictEqual(rules(found).filter((r) => r === 'system-interp'), []);
  });

  it('a real command literal with interpolation still fires', async () => {
    // railties/lib/rails/generators/app_base.rb:543 — genuinely a shell. With
    // no proof about the callers (see the wrapper block below) it fires.
    const found = await scan('lib/gen.rb', 'output = `#{command}`\n');
    assert.ok(rules(found).includes('system-interp'), 'assignment from a backtick command must fire');
  });

  it('system() with interpolation still fires', async () => {
    const found = await scan('lib/s.rb', 'system("rm -rf #{dir}")\n');
    assert.ok(rules(found).includes('system-interp'));
  });

  it('class_eval carrying __FILE__ / .lineno is code generation, not eval', async () => {
    // activesupport/lib/active_support/configurable.rb:172 and
    // core_ext/module/attribute_accessors.rb:86. A source location is what
    // generated code carries; user input never comes with one.
    const found = await scan('lib/cfg.rb', [
      'class_eval reader, __FILE__, reader_line if instance_reader',
      'module_eval(definition.join(";"), location.path, location.lineno)',
      '',
    ].join('\n'));
    assert.deepStrictEqual(rules(found).filter((r) => r === 'eval'), []);
  });

  it('eval of what the program is handed still fires', async () => {
    // railties/lib/rails/commands/runner/runner_command.rb:38 — `rails runner`
    // evaluates stdin by design. The rule is right to report it; Rails is
    // right to ignore it. Neither side gets to make the other silent.
    const found = await scan('lib/run.rb', 'eval($stdin.read, TOPLEVEL_BINDING, "stdin")\n');
    assert.ok(rules(found).includes('eval'));
  });

  it('an error-severity rule inside a test tree reports as warning, not error', async () => {
    // actionview/test/template/asset_tag_helper_test.rb:489 — `eval(method)`
    // over a table of helper names. A test exercising eval is not an attack
    // surface. Before: test files downgraded only NON-error severities, so
    // eval/exec/system-interp stayed blocking inside test/.
    const found = await scan('test/helper_test.rb', 'AssetPathToTag.each { |m, tag| assert_dom_equal(tag, eval(m)) }\n');
    const ev = found.find((c) => c.name.startsWith('ruby:eval'));
    assert.ok(ev, 'still reported');
    assert.strictEqual(ev.severity, 'warning', 'reported, not a build verdict');
  });

  it('the same eval outside a test tree is an error', async () => {
    const found = await scan('lib/x.rb', 'eval(user_input)\n');
    const ev = found.find((c) => c.name.startsWith('ruby:eval'));
    assert.ok(ev); assert.strictEqual(ev.severity, 'error');
  });
});

// rails @1ec64ce8 railties/lib/rails/generators/app_base.rb:542-556 —
// `capture_command` is a private helper whose body is `` `#{command}` ``; every
// caller in the file passes a string literal. Corpus: rails 33 -> 32 blocking.
describe('RubyModule — a private command wrapper that only ever receives literals', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ruby-wrap-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function interp(source) {
    fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'lib', 'gen.rb'), source);
    const result = makeResult();
    await new RubyModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('ruby:system-interp')).map((c) => c.line);
  }
  const wrapper = (callers, vis = '      private\n') => [
    'class AppBase',
    vis.replace(/\n$/, ''),
    '      def capture_command(command, pattern = nil)',
    '        output = `#{command}`',
    '        pattern ? output[pattern] : output',
    '      rescue SystemCallError',
    '        nil',
    '      end',
    '',
    ...callers,
    'end',
    '',
  ].join('\n');
  const LITERAL_CALLERS = [
    '      def node_version',
    '        capture_command("node --version", /\\d+\\.\\d+\\.\\d+/) || "x"',
    '      end',
    '      def branch',
    '        @b ||= capture_command("git config init.defaultbranch").strip.presence || "main"',
    '      end',
  ];

  it('rails app_base.rb: every caller passes a literal -> quiet', async () => {
    assert.deepStrictEqual(await interp(wrapper(LITERAL_CALLERS)), []);
  });

  it('CONTROL: one caller passes a variable -> fires', async () => {
    assert.deepStrictEqual(await interp(wrapper([...LITERAL_CALLERS, '      def x(params)', '        capture_command(params[:cmd])', '      end'])), [4]);
  });

  it('CONTROL: one caller passes an interpolated literal -> fires', async () => {
    assert.deepStrictEqual(await interp(wrapper([...LITERAL_CALLERS, '      def x(v)', '        capture_command("git log #{v}")', '      end'])), [4]);
  });

  it('CONTROL: a literal concatenated with a variable -> fires', async () => {
    assert.deepStrictEqual(await interp(wrapper([...LITERAL_CALLERS, '      def x(v)', '        capture_command("git log " + v)', '      end'])), [4]);
  });

  it('CONTROL: reached through send / method(:...) -> fires', async () => {
    assert.deepStrictEqual(await interp(wrapper([...LITERAL_CALLERS, '      def x(v)', '        send(:capture_command, v)', '      end'])), [4]);
  });

  it('CONTROL: a PUBLIC helper another file may call -> fires', async () => {
    assert.deepStrictEqual(await interp(wrapper(LITERAL_CALLERS, '      public\n')), [4]);
  });

  it('CONTROL: a helper nothing in the file calls -> fires', async () => {
    assert.deepStrictEqual(await interp(wrapper([])), [4]);
  });

  it('CONTROL: interpolating something other than the first parameter -> fires', async () => {
    const src = wrapper(LITERAL_CALLERS).replace('`#{command}`', '`#{pattern}`');
    assert.deepStrictEqual(await interp(src), [4]);
  });

  // Review of cae5bb1e: visibility was read file-wide, so a `private` in
  // class A made a PUBLIC helper in class B look private.
  const TWO_CLASSES = (aBody, bVisibility) => [
    'class A',
    ...aBody,
    'end',
    'class B',
    ...bVisibility,
    '  def capture_command(command)',
    '    output = `#{command}`',
    '  end',
    '  def y',
    '    capture_command("ls")',
    '  end',
    'end',
    '',
  ].join('\n');

  it('CONTROL: a `private` in class A does not make class B\'s public helper private', async () => {
    const src = TWO_CLASSES(['  private', '  def x; end'], []);
    assert.deepStrictEqual(await interp(src), [7]);
  });

  it('a `private` inside the helper\'s OWN class still proves it private', async () => {
    const src = TWO_CLASSES(['  def x; end'], ['  private']);
    assert.deepStrictEqual(await interp(src), []);
  });

  it('CONTROL: a nested class\'s `private` does not make the outer class\'s helper private', async () => {
    const src = [
      'class Outer',
      '  class Inner',
      '    private',
      '    def z; end',
      '  end',
      '  def capture_command(command)',
      '    output = `#{command}`',
      '  end',
      '  def y',
      '    capture_command("ls")',
      '  end',
      'end',
      '',
    ].join('\n');
    assert.deepStrictEqual(await interp(src), [7]);
  });

  it('rails style: `private` outdented to the class keyword still proves the helper private', async () => {
    // railties/lib/rails/generators/app_base.rb:152 — `    private` under `    class AppBase`.
    const src = [
      'module Rails',
      '  class AppBase',
      '  private',
      '    def capture_command(command)',
      '      output = `#{command}`',
      '    end',
      '    def y',
      '      capture_command("ls")',
      '    end',
      '  end',
      'end',
      '',
    ].join('\n');
    assert.deepStrictEqual(await interp(src), []);
  });

  it('CONTROL: a backtick at class-body level AFTER a private def is not inside that def', async () => {
    const src = [
      'class A',
      '  private',
      '  def capture_command(command)',
      '    1',
      '  end',
      '  x = `#{command}`',
      '  capture_command("ls")',
      'end',
      '',
    ].join('\n');
    assert.deepStrictEqual(await interp(src), [6]);
  });

  it('CONTROL: a command with extra text around the interpolation -> fires', async () => {
    const src = wrapper(LITERAL_CALLERS).replace('`#{command}`', '`git log #{command}`');
    assert.deepStrictEqual(await interp(src), [4]);
  });
});

describe('RubyModule — Wave 33 real-world FP fixes and control pairs', () => {
  const { found } = require('./rules-lang-helpers');

  // control-pair: ruby:eval
  it('ruby:eval ignores block-form *_eval do/&block, :eval symbol, def/alias eval, and same-file def eval while blocking dynamic eval', () => {
    const quiet = [
      'class_eval do\n  include Helper\nend\n',
      'instance_eval(&block)\n',
      'enable_coverage :eval if coverage_for_eval_supported?\n',
      'def eval(expr); expr; end\n',
      'alias class_eval module_eval\n',
      'class Ast\n  def eval(node, st)\n    eval(node[1], st)\n  end\nend\n',
    ];
    for (const src of quiet) assert.deepStrictEqual(found('ruby', src, 'eval'), [], src);
    assert.strictEqual(found('ruby', 'eval(params[:code])\n', 'eval').filter((c) => c.severity === 'error').length, 1);
    assert.strictEqual(found('ruby', 'class A\n  def eval(x); x; end\n  instance_eval(user_str)\nend\n', 'eval').filter((c) => c.severity === 'error').length, 1);
  });

  it('ruby:system-interp downgrades File::NULL/.chomp, $PROCESS_ID/Process.ppid, map(&:shellescape).join, and literal multi-arg execve while blocking tainted calls', () => {
    const downgraded = [
      'merge_head = `git rev-parse MERGE_HEAD 2> #{File::NULL}`.chomp\n',
      'mem = `ps -o rss= -p #{$PROCESS_ID}`.strip.to_i\n',
      "shell = `ps -p #{Process.ppid} -o 'args='`\n",
      'system "#{bundle_bin.shellescape} update #{gems.flatten.map(&:shellescape).join(\' \')}"\n',
      'system "#{sbin}/php-fpm", "-t"\n',
    ];
    for (const src of downgraded) assert.deepStrictEqual(found('ruby', src, 'system-interp').map((c) => c.severity), ['warning'], src);
    assert.deepStrictEqual(found('ruby', 'system "rm -rf #{params[:dir]}"\n', 'system-interp').map((c) => c.severity), ['error']);
    assert.deepStrictEqual(found('ruby', 'system "#{params[:bin]}", "-t"\n', 'system-interp').map((c) => c.severity), ['error']);
  });
});
