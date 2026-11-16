'use strict';
/**
 * ruby:system-interp, third layer (second review of a70936e1): an in-file
 * definition outranks the allow-list, every definition and assignment counts,
 * and request data OUTSIDE the `#{}` is inspected too. Each "error" row is a
 * value request input can reach (error on main as well); each "warning" row
 * is its proven twin.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

const sev = (src) => found('ruby', `${src}\n`, 'system-interp').map((c) => c.severity);
const stmt = (...lines) => sev(lines.join('\n'));

describe('an in-file definition outranks the allow-list, and every definition is judged', () => {
  it('the corpus shape (no in-file definition) is credited by the allow-list; literal arguments only', () => {
    assert.deepEqual(sev('system "git config \'#{executable(:diff)}\'"'), ['warning']);
    assert.deepEqual(sev('system "ls #{executable(\'diff\')}"'), ['warning']);
    assert.deepEqual(sev('system "ls #{executable(name)}"'), ['error']);
    assert.deepEqual(sev('system "ls #{executable(foo(:a))}"'), ['error']);
    assert.deepEqual(sev('system "ls #{executable(:a, name)}"'), ['error']);
  });
  it('redefining executable (endless or multi-line) with request input errors', () => {
    assert.deepEqual(stmt('def executable(x) = params[x]', 'system "ls #{executable(:diff)}"'), ['error']);
    assert.deepEqual(stmt('def executable(x)', '  params[x]', 'end', 'system "ls #{executable(:diff)}"'), ['error']);
    assert.deepEqual(stmt('def self.executable(x)', '  params[x]', 'end', 'system "ls #{executable(:diff)}"'), ['error']);
    assert.deepEqual(stmt('define_method(:executable) { |x| params[x] }', 'system "ls #{executable(:diff)}"'), ['error']);
    assert.deepEqual(stmt('alias_method :executable, :user_input', 'system "ls #{executable(:diff)}"'), ['error']);
  });
  it('an in-file definition returning one literal is credited; two definitions must both be proven', () => {
    assert.deepEqual(stmt('def bin', "  '/usr/bin'", 'end', 'system "ls #{bin()}"'), ['warning']);
    assert.deepEqual(stmt('def bin = BIN', 'system "ls #{bin()}"'), ['warning']);
    assert.deepEqual(stmt('class A', '  def bin', "    '/usr/bin'", '  end', 'end', 'class B', '  def bin', '    params[:d]', '  end', 'end', 'system "ls #{bin()}"'), ['error']);
  });
  it('every assignment to a constant counts; a mutating call disqualifies it', () => {
    assert.deepEqual(stmt("DIR = '/srv'", 'DIR = params[:d]', 'system "ls #{DIR}"'), ['error']);
    assert.deepEqual(stmt("DIR = '/srv'", 'DIR.replace(params[:d])', 'system "ls #{DIR}"'), ['error']);
    assert.deepEqual(stmt("DIR = +'/srv'", 'DIR << params[:d]', 'system "ls #{DIR}"'), ['error']);
    assert.deepEqual(stmt("DIR = '/srv'", "DIR ||= '/tmp'", 'system "ls #{DIR}"'), ['warning']);
  });
});

describe('request data outside the interpolation is inspected', () => {
  it('appended request code keeps the error (every form)', () => {
    for (const tail of ['" + params[:x]', '".concat(params[:x])', '" % params[:x]', '" << params[:x]',
      '" + [params[:a]].join', '".sub("a", params[:x])']) {
      assert.deepEqual(sev(`system "ls #{Rails.root} ${tail}`), ['error'], tail);
    }
    assert.deepEqual(sev('system "ls #{Shellwords.escape(a)} " + params[:x]'), ['error']);
    assert.deepEqual(stmt('system "ls #{Rails.root} " +', '  params[:x]'), ['error']);
    assert.deepEqual(stmt('system "ls #{Rails.root} ".', '  concat(params[:x])'), ['error']);
  });
  it('an open bracket carries the statement to its tainted tail (bracket tracking is load-bearing)', () => {
    assert.deepEqual(stmt('system("ls #{Rails.root}"', '  + params[:x])'), ['error']);
  });
  it('the call alone, with an optional assignment, return, parens or literal joins, is judged on its interpolations', () => {
    assert.deepEqual(sev('system("ls #{Rails.root}")'), ['warning']);
    assert.deepEqual(sev('system "ls #{Rails.root} " + "-la"'), ['warning']);
    assert.deepEqual(sev('ok = system "ls #{Rails.root}"'), ['warning']);
    assert.deepEqual(sev('return system("ls #{Rails.root}")'), ['warning']);
    assert.deepEqual(sev('x = `ls #{Rails.root}`'), ['warning']);
    assert.deepEqual(sev('system "ls #{Rails.root}" if params[:x]'), ['error']);
    assert.deepEqual(sev('system "ls #{Rails.root}", chdir: dir'), ['error']);
  });
});
