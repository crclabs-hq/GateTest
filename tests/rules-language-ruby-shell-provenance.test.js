'use strict';
/**
 * ruby:system-interp, second layer (review of c26aa37e): the downgrade judges
 * the whole statement, a helper is internal only on positive evidence, and the
 * numeric and escape guards are anchored. Every "error" row is a value that
 * request or user input can reach; every "warning" row is its proven twin.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

const sev = (src) => found('ruby', `${src}\n`, 'system-interp').map((c) => c.severity);
const stmt = (...lines) => sev(lines.join('\n'));

describe('ruby:system-interp judges the whole statement, not the first line', () => {
  it('a request value on a continuation line keeps the error (three continuation forms)', () => {
    assert.deepEqual(stmt('system "ls #{Rails.root} " \\', '  "#{params[:x]}"'), ['error']);
    assert.deepEqual(stmt('system("ls #{Rails.root}",', '       "#{params[:x]}")'), ['error']);
    assert.deepEqual(stmt('system "ls #{Rails.root} " +', '  "#{params[:x]}"'), ['error']);
  });
  it('the same three with only proven values on every line are warnings', () => {
    assert.deepEqual(stmt('system "ls #{Rails.root} " \\', '  "#{BIN}"'), ['warning']);
    assert.deepEqual(stmt('system("ls #{Rails.root} " +', '       "#{BIN}")'), ['warning']);
    assert.deepEqual(stmt('system "ls #{Rails.root} " +', '  "#{BIN}"'), ['warning']);
  });
  it('a second argument is code the interpolation check never saw: the error stays (main is an error too)', () => {
    assert.deepEqual(stmt('system("ls #{Rails.root}",', '       "#{BIN}")'), ['error']);
    assert.deepEqual(sev('system "ls #{Rails.root}", chdir: dir'), ['error']);
  });
  it('the numeric downgrade had the same blind spot', () => {
    assert.deepEqual(stmt('system "kill #{params[:n].to_i} " \\', '  "#{params[:x]}"'), ['error']);
    assert.deepEqual(stmt('system "kill #{params[:n].to_i} " \\', '  "#{Process.pid}"'), ['warning']);
  });
  it('a statement whose end is not visible within the cap, or that opens a heredoc, never downgrades', () => {
    assert.deepEqual(stmt('system("ls #{Rails.root}",', ...Array(12).fill('  "-v",'), '  "x")'), ['error']);
    assert.deepEqual(stmt('system "ls #{Rails.root}", <<~EOS', '  body', 'EOS'), ['error']);
  });
  it('a single-line statement is judged alone, next statement not mixed in', () => {
    assert.deepEqual(stmt('system "ls #{Rails.root}"', 'system "ls #{params[:x]}"'), ['warning', 'error']);
  });
});

describe('ruby:system-interp helpers are internal only on positive evidence', () => {
  it('request-like helper names with literal arguments stay errors', () => {
    for (const call of ['user_params(:name)', 'param(:name)', 'input("x")', 'fetch_user_input(:name)',
      'gets_value(:x)', 'argv_value(:x)', 'send(:x)', 'public_send(:x)', 'read_config("path")', 'foo(:bar)']) {
      assert.deepEqual(sev(`system "ls #{${call}}"`), ['error'], call);
    }
  });
  it('request words are matched per token: a constant named for input is not internal', () => {
    assert.deepEqual(sev('system "ls #{USER_INPUT_DIR}"'), ['error']);
    assert.deepEqual(sev('system "ls #{userInputDir}"'), ['error']);
    assert.deepEqual(sev('system "ls #{Rails.root}"'), ['warning']);
  });
  it('a constant whose same-file initialiser reads request or environment input is not internal', () => {
    assert.deepEqual(stmt('DIR = params[:d]', 'system "ls #{DIR}"'), ['error']);
    assert.deepEqual(stmt("DIR = ENV['D']", 'system "ls #{DIR}"'), ['error']);
    assert.deepEqual(stmt("DIR = '/srv/app'", 'system "ls #{DIR}"'), ['warning']);
  });
  it('the allow-listed framework helper and in-file literal helpers are credited, nothing else', () => {
    assert.deepEqual(sev('system "ls #{executable(:diff)}"'), ['warning']);
    assert.deepEqual(sev('system "ls #{executable(params[:x])}"'), ['error']);
    assert.deepEqual(stmt('def bin_dir', "  '/usr/bin'", 'end', 'system "ls #{bin_dir()}"'), ['warning']);
    assert.deepEqual(stmt('def bin_dir(x)', '  x', 'end', 'system "ls #{bin_dir(:a)}"'), ['error']);
    assert.deepEqual(stmt('def bin_dir', '  params[:d]', 'end', 'system "ls #{bin_dir()}"'), ['error']);
  });
  it('path builders credit only atoms', () => {
    assert.deepEqual(sev("system \"ls #{File.join(Rails.root, 'tmp')}\""), ['warning']);
    assert.deepEqual(sev("system \"ls #{Rails.root.join('tmp')}\""), ['warning']);
    assert.deepEqual(sev('system "ls #{File.join(Rails.root, name)}"'), ['error']);
    assert.deepEqual(sev('system "ls #{Rails.root.join(params[:f])}"'), ['error']);
  });
});

describe('ruby:system-interp numeric and escaped guards are anchored', () => {
  it('a numeric conversion is only the integer forms: .to_s and .to_sym stay errors', () => {
    assert.deepEqual(sev('system "kill #{params[:n].to_s}"'), ['error']);
    assert.deepEqual(sev('system "kill #{params[:n].to_sym}"'), ['error']);
    assert.deepEqual(sev('system "kill #{x.to_i.to_s + params[:y]}"'), ['error']);
    assert.deepEqual(sev('system "kill #{params[:n].to_i}"'), ['warning']);
  });
  it('only a whole-expression escape is credited, never a partial one', () => {
    assert.deepEqual(sev('system "ls #{Shellwords.escape(a) + y}"'), ['error']);
    assert.deepEqual(sev('system "ls #{Shellwords.escape(a)} #{b}"'), ['error']);
    assert.deepEqual(sev('system "ls #{x.shellescape.gsub(/a/, params[:z])}"'), ['error']);
    assert.deepEqual(sev('system "ls #{Shellwords.escape(x).sub(/a/, params[:z])}"'), ['error']);
    assert.deepEqual(sev('system "ls #{Shellwords.join([a, b])}"'), ['warning']);
  });
  it('an own shellescape definition, or an escape inside single quotes, is not credited', () => {
    assert.deepEqual(stmt('class Foo', '  def shellescape; @raw; end', 'end', 'system "ls #{foo.shellescape}"'), ['error']);
    assert.deepEqual(sev("system \"ls '#{Shellwords.escape(params[:d])}'\""), ['error']);
    assert.deepEqual(sev('system "ls #{Shellwords.escape(params[:d])}"'), ['warning']);
  });
});
