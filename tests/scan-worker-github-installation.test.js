// A GitHub-hosted worker job reads the repository with the App installation the customer granted
// (never only the server PAT), so a private repo is scanned. Control: a Merjax job never calls the App.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { runWorkerTick, resolveJobCredential } = require(lib('scan-worker.js'));
const { extractGitHubEvent } = require(lib('github-events.js'));

const SQL = () => [];
const SHA = 'a'.repeat(40);
const job = (o = {}) => ({ id: 7, event_id: 'e', repository: 'alice/priv', sha: SHA, ref: 'refs/heads/main', attempts: 1, host: 'github', ...o });
const queue = (nextJob) => ({
  reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
  claimNextJob: async () => nextJob,
  markDone: async () => ({ updated: true }),
  markFailed: async () => ({ updated: true }),
  markNotChecked: async () => ({ updated: true }),
});
const ok = { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 };

function fakeApp(result) {
  const calls = [];
  return { calls, installationTokenForRepo: async (...a) => { calls.push(a); return result; } };
}

describe('GitHub worker job credential', () => {
  it('a github job with an installation id reads with the App installation token', async () => {
    const app = fakeApp({ token: 'ghs_install', installationId: 162109689 });
    const seen = [];
    await runWorkerTick({
      sql: SQL, queueStore: queue(job({ metadata: { installationId: 162109689 } })),
      runScan: async (url, tier, opts) => { seen.push(opts); return ok; },
      sendCallback: async () => ({ sent: true }), githubApp: app,
    });
    assert.deepStrictEqual(app.calls[0], ['alice', 'priv', 162109689]);
    assert.deepStrictEqual(seen[0].credential, { token: 'ghs_install', source: 'github-app' });
  });

  it('the status and comment callback carries the job\'s installation id; control: a row without one carries none', async () => {
    const app = fakeApp({ token: 'ghs_install', installationId: 133653881 });
    const sent = [];
    await runWorkerTick({
      sql: SQL, queueStore: queue(job({ metadata: { installationId: 133653881 } })),
      runScan: async () => ok, sendCallback: async (a) => { sent.push(a); return { sent: true }; }, githubApp: app,
    });
    assert.strictEqual(sent[0].installationId, 133653881);
    const none = [];
    await runWorkerTick({
      sql: SQL, queueStore: queue(job({ metadata: {} })),
      runScan: async () => ok, sendCallback: async (a) => { none.push(a); return { sent: true }; }, githubApp: fakeApp({ token: null }),
    });
    assert.strictEqual('installationId' in none[0], false);
  });

  it('control: a Merjax job never calls the GitHub App and carries no credential', async () => {
    const app = fakeApp({ token: 'ghs_x', installationId: 1 });
    const seen = [];
    await runWorkerTick({
      sql: SQL, queueStore: queue(job({ host: 'gluecron' })), // retired-ok: compatibility host value, the queue's stored name
      runScan: async (url, tier, opts) => { seen.push(opts); return ok; },
      sendCallback: async () => ({ sent: true }), githubApp: app,
    });
    assert.strictEqual(app.calls.length, 0);
    assert.strictEqual('credential' in seen[0], false);
  });

  it('no installation: no credential, a reason, and a failed read says why', async () => {
    const app = fakeApp({ token: null, installationId: null, error: 'the GitHub App is not installed on alice/priv (status 404)' });
    const r = await resolveJobCredential({ job: job(), repository: 'alice/priv', githubApp: app });
    assert.strictEqual(r.credential, undefined);
    assert.match(r.note, /not installed on alice\/priv/);
    const failed = [];
    const qs = queue(job());
    qs.markFailed = async (id, err) => { failed.push(String(err)); return { updated: true }; };
    await runWorkerTick({
      sql: SQL, queueStore: qs,
      runScan: async () => ({ ...ok, status: 'failed', error: '[terminal] Cannot access repository alice/priv: not found' }),
      sendCallback: async () => ({ sent: true }), githubApp: app,
    });
    assert.match(failed.join('\n'), /GitHub App: the GitHub App is not installed/);
  });

  it('the webhook carries the signed installation id onto the queued row (and omits a bogus one)', () => {
    const push = (installation) => extractGitHubEvent('push', 'd1', {
      ref: 'refs/heads/b', after: SHA, before: 'b'.repeat(40),
      repository: { full_name: 'alice/priv', private: true, default_branch: 'main' }, installation,
    });
    assert.strictEqual(push({ id: 162109689 }).payload.installationId, 162109689);
    assert.strictEqual(push({ id: 'x' }).payload.installationId, null);
    assert.strictEqual(push(undefined).payload.installationId, null);
  });
});
