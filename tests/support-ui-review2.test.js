// =============================================================================
// SUPPORT UI — round 2 of the adversarial review (comment 82e522cc, APPROVE
// with a non-blocking note), as tests
// =============================================================================
// The note: a copy left by an account that has since signed out — by the
// dashboard button, by an expired session, by a sign-out elsewhere — must be
// cleared at widget load whenever the owner tag no longer matches, whatever
// the agent's mode. On 711ad22b a mismatched copy was removed only when the
// mode read as "agent" or "stateless"; with the mode check failing
// ("unknown") another account's copy stayed in storage. Red there.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const client = require('../website/app/lib/support/client');

const turns = [{ role: 'user', content: 'How many scans do I have?' }];
const aliceCopy = client.serialiseCopy({ owner: `u:${'a'.repeat(32)}`, conversationId: 'sc_1', turns, rated: null });

describe('a copy whose owner tag no longer matches is removed at load, in every mode', () => {
  for (const mode of ['agent', 'stateless', 'unknown']) {
    it(`mode ${mode}: signed out since (expired session included) → removed`, () => {
      assert.equal(client.shouldRemoveCopy(aliceCopy, { owner: 'anon', mode }), true);
    });
    it(`mode ${mode}: another account signed in → removed`, () => {
      assert.equal(client.shouldRemoveCopy(aliceCopy, { owner: `u:${'b'.repeat(32)}`, mode }), true);
    });
    it(`mode ${mode}: an untagged or unreadable copy → removed`, () => {
      assert.equal(client.shouldRemoveCopy(JSON.stringify(turns), { owner: 'anon', mode }), true);
      assert.equal(client.shouldRemoveCopy('{not json', { owner: 'anon', mode }), true);
    });
  }
  it('the owner\'s own copy is kept (agent: restored; mode unknown: kept, not shown); agent off: removed', () => {
    const owner = `u:${'a'.repeat(32)}`;
    assert.equal(client.shouldRemoveCopy(aliceCopy, { owner, mode: 'agent' }), false);
    assert.equal(client.shouldRemoveCopy(aliceCopy, { owner, mode: 'unknown' }), false);
    assert.equal(client.shouldRemoveCopy(aliceCopy, { owner, mode: 'stateless' }), true);
  });
  it('owner unknown (the identity check failed): nothing is removed, and nothing is shown', () => {
    assert.equal(client.shouldRemoveCopy(aliceCopy, { owner: null, mode: 'agent' }), false);
    assert.equal(client.restoreCopy(aliceCopy, { owner: null, mode: 'agent' }), null);
  });
  it('nothing stored: nothing to remove', () => {
    assert.equal(client.shouldRemoveCopy(null, { owner: 'anon', mode: 'agent' }), false);
  });
  it('the hook asks the one rule (no second copy of it in the component)', () => {
    const hook = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'components', 'support', 'useSupportChat.ts'), 'utf8');
    // fix/support-followups: the hook acts on client.planLoad, which asks
    // shouldRemoveCopy for each area (the copy now lives in sessionStorage
    // for a signed-in customer).
    assert.match(hook, /const plan = planLoad\(\{ localRaw: readCopy\("local"\), sessionRaw: readCopy\("session"\), owner: o, mode: m \}\);/);
    assert.match(hook, /if \(plan\.removeSession\) removeCopy\("session"\);/);
    assert.match(hook, /if \(plan\.removeLocal\) removeCopy\("local"\);/);
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'support', 'client.js'), 'utf8');
    assert.match(src, /removeLocal: shouldRemoveCopy\(localRaw, \{ owner, mode, area: 'local' \}\)/);
    assert.match(src, /removeSession: shouldRemoveCopy\(sessionRaw, \{ owner, mode, area: 'session' \}\)/);
    assert.doesNotMatch(hook, /shouldRemoveCopy\(/, 'no second copy of the rule in the hook');
    assert.doesNotMatch(hook, /m === "stateless" \|\| \(m === "agent" && o !== null\)/);
  });
});
