// The host's push-scan shapes are a separate, named list — never folded into
// the engine's secret table (that would teach the product scanner a false
// positive to satisfy a remote). Measured 2026-10-24: Gluecron refused a
// wsj.com "sk-hynix-…" slug as an OpenAI key; this engine's rule does not.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { maskForPush, PUSH_SCAN_SHAPES } = require('../website/app/lib/trainers/push-scan-policy');
const SecretsModule = require('../src/modules/secrets');

describe('push-scan policy', () => {
  const slug = 'sk-hynix-' + 'x-y'.repeat(12);

  it('masks the host shape and names the host; the engine scanner would NOT have matched it', () => {
    assert.match(maskForPush(`https://w.example/tech/${slug}`), /\[MASKED for gluecron push scan: /);
    assert.equal(SecretsModule.redactSecrets(slug), slug, 'the product scanner stays precise: a hyphenated slug is not a credential');
  });

  it('control: below the length, or without the sk- prefix, nothing changes; non-strings pass through', () => {
    assert.equal(maskForPush('sk-hynix-q3 results'), 'sk-hynix-q3 results');
    assert.equal(maskForPush('https://w.example/tech/hynix-' + 'a'.repeat(40)), 'https://w.example/tech/hynix-' + 'a'.repeat(40));
    assert.equal(maskForPush(null), null);
    assert.equal(maskForPush(''), '');
  });

  it('every shape carries a host, a label, a measurement and a regex, and is frozen', () => {
    assert.ok(PUSH_SCAN_SHAPES.length >= 1);
    for (const s of PUSH_SCAN_SHAPES) {
      assert.equal(typeof s.host, 'string'); assert.equal(typeof s.label, 'string');
      assert.match(s.measured, /^\d{4}-\d{2}-\d{2}/); assert.ok(s.regex instanceof RegExp);
      assert.ok(Object.isFrozen(s));
    }
    assert.ok(Object.isFrozen(PUSH_SCAN_SHAPES));
  });

  it('the policy is not the secret table: no shape here appears in src/modules/secrets.js', () => {
    const own = new Set(SecretsModule.buildSecretPatterns().map((p) => p.regex.source));
    for (const s of PUSH_SCAN_SHAPES) assert.equal(own.has(s.regex.source), false, `${s.label} must not be a product-scanner rule`);
  });
});
