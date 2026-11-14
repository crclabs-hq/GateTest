'use strict';
/**
 * ruby:system-interp on the masked line. The masker blanks the literal text
 * between interpolations, so the rule's `[^"']*` now reaches a `#{` that sits
 * after a nested quote — a recall gain that, on the first real line it
 * reached, was a false alarm: rails
 * railties/lib/rails/commands/credentials/credentials_command/diffing.rb:46
 * `system "git config … '#{executable(:diff)}'"` (an internal helper called
 * with a symbol). The rule blocks on possible request influence and warns,
 * visibly, where the value is proven internal, escaped or numeric.
 * Each row is a real shape (fires, error) paired with the idiom beside it.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

const sev = (line) => found('ruby', `${line}\n`, 'system-interp').map((c) => c.severity);

describe('ruby:system-interp provenance', () => {
  it('rails diffing.rb:46 (symbol-argument helper, nested quotes): warning, not an error', () => {
    assert.deepEqual(sev(`system "git config diff.rails_credentials.textconv '#{executable(:diff)}'"`), ['warning']);
  });
  it('the same nested-quote shape with request input blocks (the masker recall gain)', () => {
    assert.deepEqual(sev(`system "git log '#{params[:ref]}'"`), ['error']);
    assert.deepEqual(sev(`exec "echo '#{ENV['HOME']}'"`), ['error']);
    assert.deepEqual(sev(`x = \`git diff '#{params[:sha]}'\``), ['error']);
  });
  it('un-nested shapes main blocked still block: request input and unknown provenance', () => {
    assert.deepEqual(sev('system "ls #{params[:dir]}"'), ['error']);
    assert.deepEqual(sev('system "ls #{dir}"'), ['error']);
    assert.deepEqual(sev('x = `git diff #{params[:sha]}`'), ['error']);
    assert.deepEqual(sev('system "ls #{executable(params[:x])}"'), ['error']);
    assert.deepEqual(sev('system "ls #{params(:x)}"'), ['error']);
    assert.deepEqual(sev('system "ls #{File.join(ROOT, params[:f])}"'), ['error']);
  });
  it('one unproven interpolation keeps the error even beside proven ones', () => {
    assert.deepEqual(sev('system "cp #{Rails.root} #{dest}"'), ['error']);
    assert.deepEqual(sev('system "cp #{Rails.root} #{BIN}"'), ['warning']);
  });
  it('escaped, internal and numeric values drop to a warning', () => {
    assert.deepEqual(sev('system "ls #{Shellwords.escape(params[:dir])}"'), ['warning']);
    assert.deepEqual(sev('system "ls #{params[:dir].shellescape}"'), ['warning']);
    assert.deepEqual(sev('system "kill #{params[:pid].to_i}"'), ['warning']);
    assert.deepEqual(sev('system "ls #{Rails.root}"'), ['warning']);
    assert.deepEqual(sev('system "ls #{File.join(Rails.root, \'tmp\')}"'), ['warning']);
    assert.deepEqual(sev('system "#{Gem.ruby} -v"'), ['warning']);
  });
  it('shell-free forms stay quiet: array arguments', () => {
    assert.deepEqual(sev('system("git", "log", ref)'), []);
    assert.deepEqual(sev('system "git", "log", "#{ref}"'), []);
  });
  it('concatenation is outside the rule (not interpolation); main is quiet on it too', () => {
    assert.deepEqual(sev('system("git log " + params[:ref])'), []);
  });
});
