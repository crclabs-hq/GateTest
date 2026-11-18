'use strict';
// Control pair: a lowercase placeholder phrase assigned to a credential key is a
// hardcoded default credential (OWASP NodeGoat config/env/all.js:8) and fires;
// the error-code label idiom (merjax.com #8755) beside it stays quiet.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { valueNamesSomething } = require('../src/core/secret-value-shape');

describe('secret-value-shape: placeholder defaults are not labels', () => {
  it('fires: session_cookie_secret_key_here is a default credential', () => {
    assert.strictEqual(valueNamesSomething('session_cookie_secret_key_here'), false);
    assert.strictEqual(valueNamesSomething('your-jwt-secret-key'), false);
  });
  it('quiet: the five-word error-code label stays a label', () => {
    assert.strictEqual(valueNamesSomething('delete-step-up-wrong-password'), true);
    assert.strictEqual(valueNamesSomething('_password_reset_token'), true);
  });
});
