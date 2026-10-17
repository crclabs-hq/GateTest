// =============================================================================
// ci-run-url — the replay command a blocked gate leads with (move 28)
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { ciRunUrl, replayCommand, reproduceHint, isReplayableRunUrl, runHostLabel } = require('../src/core/ci-run-url');

// Pure functions take env explicitly, so these never read the runner's own
// GITHUB_* variables (the Gluecron runner sets GITHUB_SERVER_URL=https://gluecron.com).
const GHA = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'crclabs-hq/gatetest', GITHUB_RUN_ID: '26002454347' };
const GLUECRON = { ...GHA, GITHUB_SERVER_URL: 'https://gluecron.com', GITHUB_API_URL: 'https://gluecron.com/api/v3' };

describe('ciRunUrl', () => {
  it('builds the run URL from the Actions environment', () => {
    assert.strictEqual(ciRunUrl(GHA), 'https://github.com/crclabs-hq/gatetest/actions/runs/26002454347');
  });
  it('honours GITHUB_SERVER_URL for GitHub Enterprise, without a doubled slash', () => {
    assert.strictEqual(
      ciRunUrl({ ...GHA, GITHUB_SERVER_URL: 'https://ghe.example.com/' }),
      'https://ghe.example.com/crclabs-hq/gatetest/actions/runs/26002454347',
    );
  });
  it('is null outside Actions', () => {
    assert.strictEqual(ciRunUrl({}), null);
    assert.strictEqual(ciRunUrl({ GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1' }), null);
  });
  it('is null when the identifiers are missing or malformed — never a broken link', () => {
    assert.strictEqual(ciRunUrl({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '1' }), null);
    assert.strictEqual(ciRunUrl({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r' }), null);
    assert.strictEqual(ciRunUrl({ ...GHA, GITHUB_RUN_ID: 'abc' }), null);
    assert.strictEqual(ciRunUrl({ ...GHA, GITHUB_REPOSITORY: 'not a repo' }), null);
  });
});

describe('replayCommand', () => {
  it('is the exact command, ready to paste', () => {
    assert.strictEqual(replayCommand(GHA), 'npx gatetest replay https://github.com/crclabs-hq/gatetest/actions/runs/26002454347');
  });
  it('is null outside CI — nothing to replay from a local run', () => {
    assert.strictEqual(replayCommand({}), null);
  });
});

describe('host-aware: the run URL follows GITHUB_SERVER_URL, replay only where it works', () => {
  it('github.com: run URL and replay command both on github.com', () => {
    const env = { ...GHA, GITHUB_SERVER_URL: 'https://github.com' };
    assert.strictEqual(ciRunUrl(env), 'https://github.com/crclabs-hq/gatetest/actions/runs/26002454347');
    assert.strictEqual(replayCommand(env), 'npx gatetest replay https://github.com/crclabs-hq/gatetest/actions/runs/26002454347');
    assert.strictEqual(reproduceHint(env), 'npx gatetest replay https://github.com/crclabs-hq/gatetest/actions/runs/26002454347');
  });
  it('gluecron.com: run URL follows the server, but no replay command that would fail', () => {
    assert.strictEqual(ciRunUrl(GLUECRON), 'https://gluecron.com/crclabs-hq/gatetest/actions/runs/26002454347');
    assert.strictEqual(replayCommand(GLUECRON), null);
  });
  it('gluecron.com: the hint says replay is not supported there and gives the local command', () => {
    assert.strictEqual(
      reproduceHint(GLUECRON),
      'replay from Gluecron run URLs is not supported yet; run: npx gatetest',
    );
    assert.strictEqual(
      reproduceHint(GLUECRON, 'gatetest --suite quick --project .'),
      'replay from Gluecron run URLs is not supported yet; run: gatetest --suite quick --project .',
    );
  });
  it('GitHub Enterprise hosts are named honestly — replay fetches from api.github.com only', () => {
    const env = { ...GHA, GITHUB_SERVER_URL: 'https://ghe.example.com' };
    assert.strictEqual(replayCommand(env), null);
    assert.match(reproduceHint(env), /^replay from ghe\.example\.com run URLs is not supported yet; run: /);
  });
  it('reproduceHint is null outside CI on every host', () => {
    assert.strictEqual(reproduceHint({}), null);
    assert.strictEqual(reproduceHint({ GITHUB_SERVER_URL: 'https://gluecron.com' }), null);
  });
  it('isReplayableRunUrl / runHostLabel', () => {
    assert.strictEqual(isReplayableRunUrl('https://github.com/o/r/actions/runs/1'), true);
    assert.strictEqual(isReplayableRunUrl('https://gluecron.com/o/r/actions/runs/1'), false);
    assert.strictEqual(isReplayableRunUrl('not a url'), false);
    assert.strictEqual(isReplayableRunUrl(null), false);
    assert.strictEqual(runHostLabel('https://gluecron.com/o/r/actions/runs/1'), 'Gluecron');
    assert.strictEqual(runHostLabel('https://github.com/o/r/actions/runs/1'), 'GitHub');
    assert.strictEqual(runHostLabel('https://ghe.example.com/o/r/actions/runs/1'), 'ghe.example.com');
  });
});
