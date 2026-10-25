'use strict';
/**
 * Operator-run CLI eval stays an ERROR (PR #6991, measured 2026-10-25).
 *
 * django shell.py:262/:272 (`exec(options["command"])`, `exec(sys.stdin
 * .read())`) and railties runner_command.rb:38 / query_command.rb:84/:166
 * evaluate their own argv or stdin — the operator's own code in principle.
 * A proof of that must also show that nothing in the repo starts the
 * command with input it chose; an enumerated proof missed call forms across
 * four review rounds, and a structural fail-closed one clears nothing on
 * django or rails (their own code spawns processes with computed
 * arguments). So no exemption ships, and these pin the outcome: the five
 * corpus shapes, and the ten inputs PR #6991's review used to break the
 * enumerated proof, each block. Any future exemption must keep every one of
 * these an error (and turn only the bare command into a warning).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runLanguageChecks } = require('../src/core/universal-checker');

const CMD = 'app/management/commands/shell.py';
const RUNNER = 'railties/lib/rails/commands/runner/runner_command.rb';
const QUERY = 'railties/lib/rails/commands/query/query_command.rb';

/** django shell.py, cut to the two evaluating branches (lines 20 and 23). */
const SHELL = [
  'import select',
  'import sys',
  '',
  'from django.core.management import BaseCommand, CommandError',
  '',
  '',
  'class Command(BaseCommand):',
  '    help = "Runs a Python interactive interpreter."',
  '',
  '    def add_arguments(self, parser):',
  '        parser.add_argument("--no-startup", action="store_true", help="Ignore PYTHONSTARTUP.")',
  '        parser.add_argument(',
  '            "-c",',
  '            "--command",',
  '            help=("Instead of opening an interactive shell, run a command as Django and " "exit."),',
  '        )',
  '',
  '    def handle(self, **options):',
  '        if options["command"]:',
  '            exec(options["command"], {**globals(), **self.get_namespace(**options)})',
  '            return',
  '        if not sys.stdin.isatty() and select.select([sys.stdin], [], [], 0)[0]:',
  '            exec(sys.stdin.read(), {**globals(), **self.get_namespace(**options)})',
  '            return',
  '        for shell in ["ipython", "python"]:',
  '            return getattr(self, shell)(options)',
  '        raise CommandError("Couldn\'t import an interface.")',
  '',
  '    def get_namespace(self, **options):',
  '        return {}',
  '',
].join('\n');

/** runner_command.rb, cut to the stdin branch (eval on line 17). */
const RUNNER_SRC = [
  '# frozen_string_literal: true',
  '',
  'module Rails',
  '  module Command',
  '    class RunnerCommand < Base # :nodoc:',
  '      class_option :skip_executor, type: :boolean, aliases: "-w", default: false',
  '',
  '      no_commands do',
  '        def help(command_name = nil, *)',
  '          super',
  '        end',
  '      end',
  '',
  '      desc "runner [<\'Some.ruby(code)\'> | <filename.rb> | -]", "Run Ruby code in the context of your application"',
  '      def perform(code_or_file = nil, *command_argv)',
  '        if code_or_file == "-"',
  '          eval($stdin.read, TOPLEVEL_BINDING, "stdin")',
  '        elsif File.exist?(code_or_file)',
  '          Kernel.load File.expand_path(code_or_file)',
  '        end',
  '      end',
  '    end',
  '  end',
  'end',
  '',
].join('\n');

/** query_command.rb, cut to its two evals (lines 24 and 34). */
const QUERY_SRC = [
  '# frozen_string_literal: true',
  '',
  'module Rails',
  '  module Command',
  '    class QueryCommand < Base # :nodoc:',
  '      class_option :sql, type: :boolean, desc: "Treat input as raw SQL"',
  '',
  '      desc "query [EXPRESSION]", "Run a read-only query against the database"',
  '      def perform(expression = nil, *args)',
  '        boot_application!',
  '        case expression',
  '        when "explain"',
  '          run_explain(args.first)',
  '        else',
  '          run_query(expression)',
  '        end',
  '      rescue StandardError => e',
  '        output_error(e.message)',
  '      end',
  '',
  '      private',
  '        def run_explain(expression = nil)',
  '          expression = resolve_expression(expression)',
  '          relation = with_readonly_connection { eval(expression, TOPLEVEL_BINDING, "(query)", 1) }',
  '          say relation.to_sql',
  '        end',
  '',
  '        def run_query(expression)',
  '          expression = resolve_expression(expression)',
  '          say execute_expression(expression: expression, per: 100)',
  '        end',
  '',
  '        def execute_expression(expression:, per:)',
  '          with_readonly_connection { eval(expression, TOPLEVEL_BINDING, "(query)", 1) }',
  '        end',
  '',
  '        def with_readonly_connection(&block)',
  '          ActiveRecord::Base.while_preventing_writes { ActiveRecord::Base.with_connection(&block) }',
  '        end',
  '',
  '        def resolve_expression(expression)',
  '          if expression == "-" || (expression.nil? && !$stdin.tty?)',
  '            $stdin.read.strip',
  '          elsif expression',
  '            expression',
  '          else',
  '            raise ArgumentError, "No query expression provided."',
  '          end',
  '        end',
  '',
  '        def output_error(message)',
  '          error message',
  '        end',
  '    end',
  '  end',
  'end',
  '',
].join('\n');

/** { "file:line": severity } of the eval / exec findings for `lang` over a repo of `files`. */
function findings(lang, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-op-cli-eval-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    runLanguageChecks(lang, root, { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } });
    const out = {};
    for (const c of checks) {
      if (c.passed || !/^(?:python|ruby):(?:exec|eval):/.test(c.name)) continue;
      out[`${c.file}:${c.line}`] = c.severity;
    }
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const django = (extra = {}) => findings('python', { [CMD]: SHELL, ...extra });
const rails = (extra = {}) => findings('ruby', { [RUNNER]: RUNNER_SRC, [QUERY]: QUERY_SRC, ...extra });
const DJANGO_ERR = { [`${CMD}:20`]: 'error', [`${CMD}:23`]: 'error' };
const RAILS_ERR = { [`${RUNNER}:17`]: 'error', [`${QUERY}:24`]: 'error', [`${QUERY}:34`]: 'error' };

describe('operator-run CLI eval — the five corpus shapes stay errors', () => {
  it('django shell -c / piped stdin, rails runner - / query', () => {
    assert.deepStrictEqual(django(), DJANGO_ERR);
    assert.deepStrictEqual(rails(), RAILS_ERR);
  });
});

describe('PR #6991 review inputs — each blocks', () => {
  const view = (body) => `import subprocess, sys\n\ndef hook(request):\n${body}\n`;
  const ctl = (body) => ({ 'app/controllers/admin_controller.rb': `class AdminController < ApplicationController\n  def run\n${body}\n  end\nend\n` });
  it('django: a dispatcher alias, getattr of the dispatcher, a computed command slot, the program bound to a name, black\'s layout', () => {
    for (const [rel, body] of [
      ['app/views.py', 'from django.core.management import call_command as cc\n\ndef v(request):\n    cc("shell", command=request.POST["c"])\n'],
      ['app/views.py', 'from django.core import management\n\ndef v(request):\n    getattr(management, "call_command")("shell", command=request.POST["c"])\n'],
      ['app/views.py', view('    subprocess.run([sys.executable, "manage.py", request.POST["cmd"]], input=request.body)')],
      ['app/views.py', 'import subprocess, sys\nMANAGE = "manage.py"\nCMD = "shell"\n\ndef v(request):\n    subprocess.run([sys.executable, MANAGE, CMD], input=request.body)\n'],
      ['app/views.py', view('    subprocess.run(\n        [\n            sys.executable,\n            "manage.py",\n            "shell",\n        ],\n        input=request.body,\n    )')],
    ]) assert.deepStrictEqual(django({ [rel]: body }), DJANGO_ERR, body);
  });

  it('rails: a multi-line system, the program bound in another file, the command bound to a local, a send(:include) host, a backtick through a local', () => {
    for (const files of [
      ctl('    system(\n      "bin/rails",\n      "runner",\n      params[:code]\n    )'),
      { ...ctl('    system(RAILS_BIN, "runner", params[:code])'), 'config/initializers/bin.rb': 'RAILS_BIN = Rails.root.join("bin/rails").to_s\n' },
      ctl('    cmd = "runner"\n    system(RAILS, cmd, params[:code])'),
      {
        'lib/my_cli.rb': 'module MyCli\n  def go(name, args)\n    Rails::Command.invoke(name, args)\n  end\nend\n',
        'lib/tasks_cli.rb': 'class TasksCli < Thor\n  include MyCli\nend\n',
        'app/controllers/x_controller.rb': 'class XController < ApplicationController\n  send(:include, MyCli)\n  def run\n    go(params[:n], [params[:c]])\n  end\nend\n',
      },
      ctl('    rails = "bin/rails"\n    `#{rails} runner #{params[:c]}`'),
    ]) assert.deepStrictEqual(rails(files), RAILS_ERR, JSON.stringify(files));
  });
});
