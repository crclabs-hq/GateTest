'use strict';
/**
 * GT-S.14 — ruby:eval false positives on rails @1ec64ce, fixed at the rule.
 *
 * Root-cause fixes with strict fail-closed control pairs for 2 of the 5 rails
 * `ruby:eval` findings judged false-positive in PR #11581:
 *   1. actionpack/lib/action_dispatch/routing/mapper.rb:1840
 *      `instance_eval(File.read(route_path), route_path.to_s)` — source-file
 *      loader idiom (Kernel#load semantics), downgraded to warning only when
 *      proven grounded and untainted across the enclosing `def ... end`.
 *   2. activesupport/lib/active_support/testing/assertions.rb:374
 *      `eval(callable_or_ruby_source.to_s, binding)` — gem test-support
 *      namespace `lib/<gem>/testing/` joins Ruby test scope (error -> warning).
 *
 * The 3 operator-CLI evals (runner_command.rb:38, query_command.rb:84/:166)
 * remain strictly blocking (error), pinned by
 * tests/precision-operator-cli-eval-blocks.test.js (PR #6991).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { found } = require('./rules-lang-helpers');

const severities = (src, rel) => found('ruby', src, 'eval', rel ? { rel } : {}).map((c) => c.severity);
const withBody = (sig, body) => `class Loader\n  def ${sig}\n${body.map((l) => `    ${l}`).join('\n')}\n  end\nend\n`;

const MAPPER = 'actionpack/lib/action_dispatch/routing/mapper.rb';
const DRAW = [
  'module ActionDispatch',
  '  module Routing',
  '    class Mapper',
  '      def draw(name)',
  '        path = @draw_paths.find do |_path|',
  '          File.exist? "#{_path}/#{name}.rb"',
  '        end',
  '',
  '        unless path',
  '          msg  = "Your router tried to #draw the external file #{name}.rb,\\n" \\',
  '                 "but the file was not found in:\\n\\n"',
  '          msg += @draw_paths.map { |_path| " * #{_path}" }.join("\\n")',
  '          raise ArgumentError, msg',
  '        end',
  '',
  '        route_path = "#{path}/#{name}.rb"',
  '        instance_eval(File.read(route_path), route_path.to_s)',
  '      end',
  '    end',
  '  end',
  'end',
  '',
].join('\n');

describe('GT-S.14 ruby:eval — source-file loader idiom (rails mapper.rb:1840)', () => {
  it('SAFE: rails ActionDispatch::Routing::Mapper#draw downgrades to warning', () => {
    assert.deepStrictEqual(severities(DRAW, MAPPER), ['warning']);
    const [c] = found('ruby', DRAW, 'eval', { rel: MAPPER });
    assert.match(c.message, /file-loader idiom/);
  });

  it('SAFE: rooted File.join / Rails.root.join / File.expand_path loaders with matching source location downgrade to warning', () => {
    const safe = [
      withBody('load_config', ['path = File.join(__dir__, "config.rb")', 'eval(File.read(path), binding, path)']),
      withBody('load_dsl', ['file = Rails.root.join("config/dsl.rb")', 'instance_eval(IO.read(file), file.to_path)']),
      withBody('load_gemfile', ['gemfile = File.expand_path("Gemfile", @root)', 'instance_eval(File.binread(gemfile), gemfile.to_s, 1)']),
      withBody('load_named(name)', ['route_path = "config/routes/#{name}.rb"', 'class_eval(File.read(route_path), route_path.to_s)']),
      withBody('load_const', ['path = File.expand_path("dsl.rb", APP_ROOT)', 'module_eval(File.read(path), path, 1)']),
    ];
    for (const src of safe) assert.deepStrictEqual(severities(src), ['warning'], src);
  });

  it('CONTROL: direct or indirect request/env/cli input anywhere in the enclosing method stays error', () => {
    const tainted = [
      withBody('draw', ['route_path = "#{@base}/#{params[:name]}.rb"', 'instance_eval(File.read(route_path), route_path.to_s)']),
      withBody('draw', ['u = params[:name]', 'route_path = "#{@base}/#{u}.rb"', 'instance_eval(File.read(route_path), route_path.to_s)']),
      withBody('draw(params)', ['route_path = File.join(__dir__, "a.rb")', 'instance_eval(File.read(route_path), route_path.to_s)']),
      withBody('draw', ['route_path = request.path', 'instance_eval(File.read(route_path), route_path)']),
      withBody('draw', ['route_path = File.join(ENV["ROUTES"], "a.rb")', 'instance_eval(File.read(route_path), route_path)']),
      withBody('draw', ['route_path = File.join(ARGV.first, "a.rb")', 'instance_eval(File.read(route_path), route_path)']),
      withBody('draw', ['route_path = $stdin.gets.chomp', 'instance_eval(File.read(route_path), route_path)']),
      'instance_eval(File.read(params[:file]), params[:file])\n',
    ];
    for (const src of tainted) assert.deepStrictEqual(severities(src), ['error'], src);
  });

  it('CONTROL: caller-supplied parameters, ungrounded roots, mutations, parallel/loop rebinds, and scope escapes stay error', () => {
    const unproven = [
      withBody('load_dsl(path)', ['instance_eval(File.read(path), path)']),
      withBody('load_dsl(path:)', ['instance_eval(File.read(path), path)']),
      withBody('load_dsl(file_path)', ['p = file_path', 'instance_eval(File.read(p), p.to_s)']),
      withBody('load_dsl(dir, name)', ['route_path = "#{dir}/#{name}.rb"', 'instance_eval(File.read(route_path), route_path.to_s)']),
      withBody('load_dsl(dir)', ['path = dir', 'route_path = "#{path}/routes.rb"', 'instance_eval(File.read(route_path), route_path.to_s)']),
      withBody('load_dsl(dir)', ['path = File.join(dir, "dsl.rb")', 'instance_eval(File.read(path), path)']),
      withBody('load_dsl(dir)', ['path = File.dirname(dir)', 'route_path = "#{path}/dsl.rb"', 'instance_eval(File.read(route_path), route_path)']),
      withBody('load_dsl(dir)', ['gemfile = File.expand_path("Gemfile", dir)', 'instance_eval(File.binread(gemfile), gemfile.to_s, 1)']),
      withBody('load_dsl(file)', ['path = File.expand_path(file)', 'instance_eval(File.read(path), path)']),
      withBody('load_dsl', ['path = fetch_dynamic_path()', 'instance_eval(File.read(path), path)']),
      withBody('load_dsl', ['path = File.join(__dir__, "a.rb")', 'path += suffix', 'instance_eval(File.read(path), path)']),
      withBody('load_dsl', ['path = File.join(__dir__, "a.rb")', 'path.replace(other)', 'instance_eval(File.read(path), path)']),
      withBody('load_dsl', ['path = File.join(__dir__, "a.rb")', 'a, path = [1, other]', 'instance_eval(File.read(path), path)']),
      withBody('load_dsl', ['path ||= File.join(__dir__, "a.rb")', 'instance_eval(File.read(path), path)']),
      withBody('load_dsl', ['path = File.join(__dir__, "a.rb")', 'loop do', '  instance_eval(File.read(path), path)', '  path = next_path', 'end']),
      'path = File.join(__dir__, "dsl.rb")\ninstance_eval(File.read(path), path)\n',
      'class C\n  def other\n    path = File.join(__dir__, "dsl.rb")\n  end\n  instance_eval(File.read(path), path)\nend\n',
      'class C\n  def helper(x) = x\n  path = File.join(__dir__, "dsl.rb")\n  instance_eval(File.read(path), path)\nend\n',
    ];
    for (const src of unproven) assert.deepStrictEqual(severities(src), ['error'], src);
  });

  it('CONTROL: non-loader shapes, wrong arity/position, appended code, or multi-eval lines stay error', () => {
    const notLoader = [
      withBody('run', ['path = File.join(__dir__, "dsl.rb")', 'eval(File.read(path))']),
      withBody('run', ['path = File.join(__dir__, "dsl.rb")', 'eval(File.read(path), path)']),
      withBody('run', ['path = File.join(__dir__, "dsl.rb")', 'eval(File.read(path), binding, other_file)']),
      withBody('run', ['path = File.join(__dir__, "dsl.rb")', 'eval(File.read(path) + extra, binding, path)']),
      withBody('run', ['path = File.join(__dir__, "dsl.rb")', 'eval(File.read(path), binding, path); eval(code)']),
      withBody('run', ['path = File.join(__dir__, "dsl.rb")', 'eval(code, binding, path)']),
      withBody('run', ['path = File.join(__dir__, "dsl.rb")', 'foo(eval(code), instance_eval(File.read(path), path))']),
    ];
    for (const src of notLoader) assert.deepStrictEqual(severities(src), ['error'], src);
  });
});

describe('GT-S.14 ruby:eval — gem test-support namespace lib/<gem>/testing/ (rails assertions.rb:374)', () => {
  const ASSERTIONS = 'activesupport/lib/active_support/testing/assertions.rb';
  const SRC = [
    'module ActiveSupport',
    '  module Testing',
    '    module Assertions',
    '      def _expression_to_callable(callable_or_ruby_source, binding)',
    '        return callable_or_ruby_source if callable_or_ruby_source.respond_to?(:call)',
    '        case callable_or_ruby_source',
    '        when String, Symbol',
    '          -> { eval(callable_or_ruby_source.to_s, binding) }',
    '        end',
    '      end',
    '    end',
    '  end',
    'end',
    '',
  ].join('\n');

  it('SAFE: ActiveSupport::Testing and lib/<gem>/testing/ helpers report as warning', () => {
    assert.deepStrictEqual(severities(SRC, ASSERTIONS), ['warning']);
    assert.deepStrictEqual(severities(SRC, 'mygem/lib/mygem/testing/helpers.rb'), ['warning']);
  });

  it('CONTROL: application code — including paths containing "testing" outside lib/<gem>/testing/ — stays error', () => {
    for (const rel of [
      'activesupport/lib/active_support/assertions.rb',
      'app/services/testing/runner.rb',
      'lib/testing/runner.rb',
      'lib/ab_testing/runner.rb',
      'lib/mygem/testing_tools/runner.rb',
      'app/controllers/eval_controller.rb',
    ]) assert.deepStrictEqual(severities(SRC, rel), ['error'], rel);
  });
});

describe('GT-S.14 ruby:eval — operator-run CLI eval stays blocking (PR #6991 pin)', () => {
  it('rails runner_command.rb:38 and query_command.rb:84/:166 stay error', () => {
    const runner = withBody('perform(code_or_file = nil, *command_argv)', ['if code_or_file == "-"', '  eval($stdin.read, TOPLEVEL_BINDING, "stdin")', 'end']);
    const query = withBody('execute_expression(expression:, page:, per:)', ['with_readonly_connection { eval(expression, TOPLEVEL_BINDING, "(query)", 1) }']);
    assert.deepStrictEqual(severities(runner, 'railties/lib/rails/commands/runner/runner_command.rb'), ['error']);
    assert.deepStrictEqual(severities(query, 'railties/lib/rails/commands/query/query_command.rb'), ['error']);
  });
});
