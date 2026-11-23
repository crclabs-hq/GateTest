'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const { verifyGitHubSignature } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'github-signature.js'));

const body = '{"zen":"ping"}';
const sign = (k) => 'sha256=' + crypto.createHmac('sha256', k).update(body).digest('hex');

describe('verifyGitHubSignature secret whitespace', () => {
  it('accepts when the configured secret has a trailing newline or padding', () => {
    assert.strictEqual(verifyGitHubSignature(body, sign('s3cret'), 's3cret\n'), true);
    assert.strictEqual(verifyGitHubSignature(body, sign('s3cret'), '  s3cret '), true);
  });
  it('control: exact secret still verifies', () => {
    assert.strictEqual(verifyGitHubSignature(body, sign('s3cret'), 's3cret'), true);
  });
  it('rejects a wrong secret', () => {
    assert.strictEqual(verifyGitHubSignature(body, sign('s3cret'), 'other\n'), false);
  });
  it('fails closed on a whitespace-only secret, even if signed with it', () => {
    assert.strictEqual(verifyGitHubSignature(body, sign(' '), ' \n'), false);
    assert.strictEqual(verifyGitHubSignature(body, sign(''), '   '), false);
  });
  it('rejects a malformed or different-length header without throwing', () => {
    assert.strictEqual(verifyGitHubSignature(body, 'sha256=abc', 's3cret'), false);
    assert.strictEqual(verifyGitHubSignature(body, null, 's3cret'), false);
  });
  it('compares in constant time', () => {
    const src = require('fs').readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'github-signature.js'), 'utf8');
    assert.match(src, /timingSafeEqual/);
  });
});
