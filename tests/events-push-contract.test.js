'use strict';
// The committed contract must equal a fresh generation from the real validator,
// so the file Merjax reads can never drift from website/app/lib/events-push.js.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { generate, render, OUT } = require('../scripts/generate-events-push-contract.js');

describe('events-push validator contract', () => {
  it('committed JSON equals a fresh generation', () => {
    assert.ok(fs.existsSync(OUT), 'run node scripts/generate-events-push-contract.js');
    assert.strictEqual(fs.readFileSync(OUT, 'utf8'), render());
  });
  it('generation is deterministic', () => assert.strictEqual(render(), render()));
  it('pins the measured behaviours Merjax got wrong (control pair)', () => {
    const find = (label) => generate().probes.find((p) => p.label.startsWith(label));
    const sent = find('eventId without eventType');
    assert.strictEqual(sent.verdict, 'accepted');
    assert.strictEqual(sent.normalised.eventId, sent.input.eventId);
    assert.strictEqual(sent.normalised.eventType, 'push.received');
    assert.strictEqual(find('missing eventId, with eventType').verdict, 'refused');
    assert.strictEqual(find('neither eventId nor eventType').verdict, 'accepted');
    assert.strictEqual(find('numeric string, coerced').normalised.pullRequestNumber, 7);
    assert.match(find('201 chars').error, /non-empty string of at most 200 chars when present/);
    assert.strictEqual(find('uppercase sha: accepted').normalised.sha, 'a'.repeat(40));
  });
});
