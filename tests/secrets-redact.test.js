// =============================================================================
// redactSecrets — scraped text never carries a credential into the repository
// =============================================================================
// Why: the flywheel's Hacker News trainer writes third-party text into
// docs/trainer/. On 2026-10-24 a story carried an sk-… string, Gluecron's push
// scan refused the rolling branch, and the night's report was lost. The
// redactor reads the SAME pattern table the secrets scanner uses, so the two
// can never disagree about what a credential looks like (Doctrine #4).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const SecretsModule = require('../src/modules/secrets');
const { redactSecrets, buildSecretPatterns } = SecretsModule;

const OPENAI = 'sk-' + 'A'.repeat(40);           // gluecron:allow-secret — synthetic, built at runtime
const GHP = 'ghp_' + 'b'.repeat(40);              // gluecron:allow-secret — synthetic, built at runtime

describe('redactSecrets', () => {
  it('replaces a credential-shaped string with its type, and nothing of the value survives', () => {
    const out = redactSecrets(`see ${OPENAI} in the post`);
    assert.equal(out.includes('sk-A'), false);
    assert.equal(out, 'see [REDACTED OpenAI/Stripe Key] in the post');
  });

  it('control: ordinary prose is returned byte-identical', () => {
    const prose = 'Tried GateTest, got a false positive on line 42; snyk was noisier.';
    assert.equal(redactSecrets(prose), prose);
  });

  it('non-strings and the empty string pass through unchanged', () => {
    assert.equal(redactSecrets(''), '');
    assert.equal(redactSecrets(null), null);
    assert.equal(redactSecrets(undefined), undefined);
    assert.equal(redactSecrets(42), 42);
  });

  it('every occurrence goes, across types, inside a URL as well', () => {
    const out = redactSecrets(`${GHP} and again ${GHP} https://x.example/?t=${OPENAI}`);
    assert.equal(/ghp_|sk-A/.test(out), false);
    assert.equal((out.match(/\[REDACTED GitHub PAT\]/g) || []).length, 2);
    assert.match(out, /\?t=\[REDACTED OpenAI\/Stripe Key\]/);
  });

  it('one definition: the redactor and the scanner read the same table, in the same order', () => {
    const scanner = new SecretsModule().patterns.map((p) => `${p.type}:${p.regex.source}`);
    const redactor = buildSecretPatterns().map((p) => `${p.type}:${p.regex.source}`);
    assert.deepEqual(redactor, scanner);
    assert.ok(scanner.length >= 10, `the table is the real one, not a stub (${scanner.length} entries)`);
  });

  it('a second call sees fresh regexes (no lastIndex carried between calls)', () => {
    const a = redactSecrets(`x ${OPENAI}`);
    const b = redactSecrets(`x ${OPENAI}`);
    assert.equal(a, b);
  });
});
