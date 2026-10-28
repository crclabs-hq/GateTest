'use strict';

// =============================================================================
// THE PACKAGE-INSTALL GUARD (GT-D.3) — ON BY DEFAULT (plan ledger D-AO, 2026-10-27)
// =============================================================================
// plugins/claude-code/scripts/guard-install.js asks a public registry whether
// a package an agent is about to install exists. The owner approved those
// public-registry lookups, so it is ON unless GATETEST_INSTALL_CHECK=0 (or the
// plugin's install_check option set to false). No test here touches the real network: the unit
// tests inject a fetcher; the script tests point the registry base URLs at a
// local server this file starts, and count the requests it receives.
//
// Control pairs: an invented name is denied / an existing one is allowed;
// the same invented name is allowed, with no registry call at all, once the
// check is opted out; an unreachable registry is "not checked", never a deny.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const h = require('./claude-code-plugin-helpers');
const guard = require('../plugins/claude-code/scripts/guard-install');
const { checkPackage } = require('../plugins/claude-code/lib/registry');
const { installActions } = require('../plugins/claude-code/lib/install-command');

const NOW = Date.parse('2026-10-27T00:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();

/** A fake registry: a fetchJson that answers from a table and records every URL. */
function fakeFetch(table) {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    for (const [needle, answer] of Object.entries(table)) {
      if (url.includes(needle)) {
        if (answer instanceof Error) throw answer;
        return answer;
      }
    }
    return { status: 404, json: null };
  };
  return { fetchJson, calls };
}

const NPM_TABLE = {
  '/downloads/point/last-week/real-pkg': { status: 200, json: { downloads: 900000 } },
  '/downloads/point/last-week/fresh-pkg': { status: 200, json: { downloads: 3 } },
  '/real-pkg': { status: 200, json: { 'dist-tags': { latest: '2.0.0' } } },
  '/fresh-pkg': { status: 200, json: { 'dist-tags': { latest: '0.0.1' }, time: { created: daysAgo(2) } } },
};

const ON = { GATETEST_INSTALL_CHECK: '1' };
const input = (command) => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/x' });

describe('install command parsing is token-wise', () => {
  const names = (c) => installActions(c).flatMap((a) => a.names);
  it('reads npm / pnpm / yarn / pip / cargo installs', () => {
    assert.deepEqual(names('npm install left-pad @types/node@18 --save-dev'), ['left-pad', '@types/node']);
    assert.deepEqual(names('npm i -g typescript && echo done'), ['typescript']);
    assert.deepEqual(names('pnpm add -D vitest'), ['vitest']);
    assert.deepEqual(names('yarn add react@18'), ['react']);
    assert.deepEqual(names('pip install requests==2.31 "flask[async]>=2"'), ['requests', 'flask']);
    assert.deepEqual(names('python3 -m pip install numpy'), ['numpy']);
    assert.deepEqual(names('cargo add serde@1 --features derive'), ['serde']);
  });
  it('does not match text that merely contains an install', () => {
    for (const c of ['echo "npm install invented-pkg"', 'npm test', 'npm install', 'grep "pip install x" notes.md', 'git commit -m "npm i foo"']) {
      assert.deepEqual(names(c), [], c);
    }
  });
  it('git URLs, paths, custom registries and cargo --git are reported as skipped, not as names', () => {
    const a = installActions('npm i git+https://example.invalid/x.git ./local real-pkg');
    assert.deepEqual(a[0].names, ['real-pkg']);
    assert.equal(a[0].skipped.length, 2);
    assert.deepEqual(installActions('npm install --registry https://r.example.invalid foo')[0].names, []);
    assert.deepEqual(installActions('pip install -i https://idx.example.invalid foo')[0].names, []);
    assert.deepEqual(installActions('cargo add foo --git https://example.invalid/foo')[0].names, []);
  });
});

describe('install flag table', () => {
  const names = (c) => installActions(c).flatMap((a) => a.names);
  it('pnpm -w / --workspace-root is a switch: the package after it is still read; npm -w takes a workspace', () => {
    assert.deepEqual(names('pnpm add -w foo'), ['foo']);
    assert.deepEqual(names('pnpm add --workspace-root foo'), ['foo']);
    assert.deepEqual(names('pnpm -w add foo'), ['foo']);
    assert.deepEqual(names('yarn add -W foo'), ['foo']);
    // Control: npm's -w consumes its value, so only the package is a name.
    assert.deepEqual(names('npm install -w pkg-a foo'), ['foo']);
    assert.deepEqual(names('pnpm add --filter pkg-a foo'), ['foo']);
  });
  it('pip -r / -e are returned as skipped with their kind, not as nothing', () => {
    const req = installActions('pip install -r req.txt');
    assert.deepEqual([req[0].names, req[0].skipped, req[0].note], [[], ['req.txt'], 'requirements file']);
    const edit = installActions('pip install -e .');
    assert.deepEqual([edit[0].names, edit[0].skipped, edit[0].note], [[], ['.'], 'editable install']);
    assert.equal(installActions('pip install --requirement=r.txt')[0].note, 'requirements file');
    assert.match(installActions('pip install -r a.txt -e .')[0].note, /requirements file \/ editable install/);
    // Control: a named package alongside still comes through as a name.
    assert.deepEqual(names('pip install -r req.txt requests'), ['requests']);
  });
  it('N4: attached short-flag values, --requirement=x, -e. and -c are reported as not checked, never looked up as names', () => {
    const shape = (c) => { const a = installActions(c)[0]; return [a.names, a.skipped, a.note]; };
    assert.deepEqual(shape('pip install -rreq.txt'), [[], ['req.txt'], 'requirements file']);
    assert.deepEqual(shape('pip install --requirement=x'), [[], ['x'], 'requirements file']);
    assert.deepEqual(shape('pip install -e.'), [[], ['.'], 'editable install']);
    assert.deepEqual(shape('pip install --editable=./pkg'), [[], ['./pkg'], 'editable install']);
    assert.deepEqual(shape('pip install -c constraints.txt'), [[], ['constraints.txt'], 'constraints file']);
    assert.deepEqual(shape('pip install --constraint=c.txt'), [[], ['c.txt'], 'constraints file']);
    assert.deepEqual(shape('pip install -qr req.txt'), [[], ['req.txt'], 'requirements file'], 'a cluster ending in a value flag takes the next word');
    // Controls: the named package next to any of them is still a name; a plain install and plain switches are unchanged.
    assert.deepEqual(names('pip install -rreq.txt requests'), ['requests']);
    assert.deepEqual(names('pip install -e. requests'), ['requests']);
    assert.deepEqual(names('pip install -c c.txt requests'), ['requests']);
    assert.deepEqual(names('pip install -U -q requests'), ['requests']);
    assert.deepEqual(names('pip install -qU requests'), ['requests']);
    assert.deepEqual(names('pip install requests'), ['requests']);
  });
});

describe('registry check (injected fetcher, no network)', () => {
  it('a name the registry has never heard of is "missing"', async () => {
    const { fetchJson } = fakeFetch(NPM_TABLE);
    const r = await checkPackage('npm', 'invented-pkg-xyz', { fetchJson, now: NOW });
    assert.equal(r.status, 'missing');
  });
  it('an established package exists and carries no flags (control for the one above)', async () => {
    const { fetchJson } = fakeFetch(NPM_TABLE);
    const r = await checkPackage('npm', 'real-pkg', { fetchJson, now: NOW });
    assert.equal(r.status, 'exists');
    assert.deepEqual(r.flags, []);
  });
  it('a package published 2 days ago with 3 downloads is flagged on both counts', async () => {
    const { fetchJson } = fakeFetch(NPM_TABLE);
    const r = await checkPackage('npm', 'fresh-pkg', { fetchJson, now: NOW });
    assert.equal(r.status, 'exists');
    assert.equal(r.flags.length, 2, r.flags.join('|'));
    assert.match(r.flags[0], /first published 2 days ago/);
    assert.match(r.flags[1], /only 3 downloads last week/);
  });
  it('a throwing or non-200 registry is "unknown", never "missing"', async () => {
    const down = await checkPackage('npm', 'whatever', { fetchJson: async () => { throw new Error('ECONNREFUSED'); }, now: NOW });
    assert.equal(down.status, 'unknown');
    const limited = await checkPackage('npm', 'whatever', { fetchJson: async () => ({ status: 429, json: null }), now: NOW });
    assert.equal(limited.status, 'unknown');
    const html = await checkPackage('pypi', 'whatever', { fetchJson: async () => ({ status: 200, json: null }), now: NOW });
    assert.equal(html.status, 'unknown');
  });
  it('PyPI and crates.io read their own shapes', async () => {
    const { fetchJson } = fakeFetch({
      '/pypi/oldlib/json': { status: 200, json: { releases: { '1.0': [{ upload_time_iso_8601: daysAgo(900) }] } } },
      '/api/packages/oldlib/recent': { status: 200, json: { data: { last_week: 120000 } } },
      '/api/v1/crates/newcrate': { status: 200, json: { crate: { created_at: daysAgo(5), recent_downloads: 12 } } },
    });
    const py = await checkPackage('pypi', 'oldlib', { fetchJson, now: NOW });
    assert.deepEqual([py.status, py.ageDays, py.flags.length], ['exists', 900, 0]);
    const cr = await checkPackage('crates', 'newcrate', { fetchJson, now: NOW });
    assert.equal(cr.status, 'exists');
    assert.equal(cr.flags.length, 2);
    assert.equal((await checkPackage('crates', 'nothere', { fetchJson, now: NOW })).status, 'missing');
  });
});

describe('guard-install run() with an injected registry', () => {
  const run = (command, table = NPM_TABLE, env = ON) => {
    const f = fakeFetch(table);
    // The fixture dates are relative to NOW, so the run must read the same clock.
    return guard.run(input(command), { env, fetchJson: f.fetchJson, now: NOW }).then((out) => ({ out, calls: f.calls }));
  };

  it('an invented package name is DENIED: "does not exist"', async () => {
    const { out } = await run('npm install invented-pkg-xyz');
    assert.equal(h.decisionOf(out), 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /"invented-pkg-xyz" on npm does not exist/);
  });
  it('an existing package is allowed: no decision, no output', async () => {
    const { out } = await run('npm install real-pkg');
    assert.equal(out, null);
  });
  it('one invented name among real ones still denies', async () => {
    const { out } = await run('pnpm add real-pkg invented-pkg-xyz');
    assert.equal(h.decisionOf(out), 'deny');
  });
  it('a brand-new, barely used package asks a human; it does not deny', async () => {
    const { out } = await run('npm i fresh-pkg');
    assert.equal(h.decisionOf(out), 'ask');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /fresh-pkg \(npm\) first published 2 days ago and only 3 downloads last week/);
  });
  it('an unreachable registry is "not checked" and the install is allowed', async () => {
    const out = await guard.run(input('npm install real-pkg'), { env: ON, fetchJson: async () => { throw new Error('ENOTFOUND'); } });
    assert.equal(h.decisionOf(out), undefined);
    assert.match(out.systemMessage, /install not checked — real-pkg \(npm\) \(registry unreachable\)/);
  });
  it('pip -r / -e: "not checked" says so, and no registry call is made for them', async () => {
    for (const [command, kind] of [['pip install -r req.txt', 'requirements file'], ['pip install -e .', 'editable install']]) {
      const { out, calls } = await run(command);
      assert.match(out.systemMessage, new RegExp(`install not checked — .*\\(${kind}\\)`), command);
      assert.equal(calls.length, 0, command);
    }
  });
  it('N4 via the hook: the attached forms say "not checked" and make no registry call; control: the named form is looked up', async () => {
    for (const [command, kind] of [['pip install -rreq.txt', 'requirements file'], ['pip install --requirement=x', 'requirements file'], ['pip install -e.', 'editable install'], ['pip install -c constraints.txt', 'constraints file']]) {
      const { out, calls } = await run(command);
      assert.match(out.systemMessage, new RegExp(`install not checked — .*\\(${kind}\\)`), command);
      assert.equal(calls.length, 0, command);
    }
    assert.equal((await run('pip install invented-pkg-xyz', NPM_TABLE)).calls.length > 0, true);
  });
  it('pnpm add -w <invented>: the name after -w is looked up and denied', async () => {
    assert.equal(h.decisionOf((await run('pnpm add -w invented-pkg-xyz')).out), 'deny');
    assert.equal((await run('pnpm add -w real-pkg')).out, null);
  });
  it('a git URL is said to be not checked, not looked up', async () => {
    const { out, calls } = await run('npm i git+https://example.invalid/x.git');
    assert.match(out.systemMessage, /not checked/);
    assert.equal(calls.length, 0);
  });

  it('ON BY DEFAULT: with nothing set (or =1, or an empty value) the registry is asked and an invented package is denied', async () => {
    for (const env of [{}, { GATETEST_INSTALL_CHECK: '1' }, { GATETEST_INSTALL_CHECK: '' }, { CLAUDE_PLUGIN_OPTION_INSTALL_CHECK: 'true' }]) {
      const { out, calls } = await run('npm install invented-pkg-xyz', NPM_TABLE, env);
      assert.equal(h.decisionOf(out), 'deny', JSON.stringify(env));
      assert.ok(calls.length > 0, `a registry call is made ${JSON.stringify(env)}`);
    }
  });
  it('OPT-OUT: GATETEST_INSTALL_CHECK=0 (or false / off / no) makes NO registry call and prints nothing', async () => {
    for (const v of ['0', 'false', 'off', 'no', 'FALSE']) {
      const { out, calls } = await run('npm install invented-pkg-xyz', NPM_TABLE, { GATETEST_INSTALL_CHECK: v });
      assert.equal(out, null, v);
      assert.equal(calls.length, 0, `no request with GATETEST_INSTALL_CHECK=${v}`);
    }
  });
  it('the plugin option install_check=false is an opt-out too; the environment variable wins over it', async () => {
    const off = await run('npm install invented-pkg-xyz', NPM_TABLE, { CLAUDE_PLUGIN_OPTION_INSTALL_CHECK: 'false' });
    assert.equal(off.out, null);
    assert.equal(off.calls.length, 0);
    const forced = await run('npm install invented-pkg-xyz', NPM_TABLE, { CLAUDE_PLUGIN_OPTION_INSTALL_CHECK: 'false', GATETEST_INSTALL_CHECK: '1' });
    assert.equal(h.decisionOf(forced.out), 'deny');
  });
});

describe('guard-install.js as a hook script (stdin JSON, local registry server)', () => {
  let server;
  let base;
  const hits = [];
  before(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url);
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/npm/real-pkg') return reply(200, { 'dist-tags': { latest: '2.0.0' } });
      if (req.url === '/dl/downloads/point/last-week/real-pkg') return reply(200, { downloads: 900000 });
      return reply(404, { error: 'not found' });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  const env = (extra) => h.hookEnv({ GATETEST_NPM_REGISTRY: undefined, GATETEST_INSTALL_CHECK: undefined, ...extra });
  const wire = () => ({ GATETEST_NPM_REGISTRY: `${base}/npm`, GATETEST_NPM_DOWNLOADS: `${base}/dl` });

  it('default: invented name denied, existing name allowed', async () => {
    const e = env({ ...wire() });
    const bad = await h.runHook('guard-install.js', h.bashInput('/x', 'npm install invented-pkg-xyz'), { env: e });
    assert.equal(bad.status, 0, bad.stderr);
    assert.equal(h.decisionOf(bad.json), 'deny', bad.stdout);
    assert.match(bad.json.hookSpecificOutput.permissionDecisionReason, /does not exist/);
    const good = await h.runHook('guard-install.js', h.bashInput('/x', 'npm install real-pkg'), { env: e });
    assert.equal(good.stdout.trim(), '');
  });

  it('default, registry unreachable: "not checked", allowed', async () => {
    const e = env({ GATETEST_NPM_REGISTRY: 'http://127.0.0.1:1', GATETEST_NPM_DOWNLOADS: 'http://127.0.0.1:1' });
    const r = await h.runHook('guard-install.js', h.bashInput('/x', 'npm install invented-pkg-xyz'), { env: e });
    assert.equal(h.decisionOf(r.json), undefined);
    assert.match(r.json.systemMessage, /not checked/);
  });

  it('GATETEST_INSTALL_CHECK=1 still works', async () => {
    const r = await h.runHook('guard-install.js', h.bashInput('/x', 'npm install invented-pkg-xyz'), { env: env({ ...wire(), GATETEST_INSTALL_CHECK: '1' }) });
    assert.equal(h.decisionOf(r.json), 'deny', r.stdout);
  });

  it('opted out (=0): the invented package is allowed and the server sees no request; control: the default sees one', async () => {
    hits.length = 0;
    const r = await h.runHook('guard-install.js', h.bashInput('/x', 'npm install invented-pkg-xyz'), { env: env({ ...wire(), GATETEST_INSTALL_CHECK: '0' }) });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '');
    assert.deepEqual(hits, [], 'a registry was called although the check is opted out');
    await h.runHook('guard-install.js', h.bashInput('/x', 'npm install invented-pkg-xyz'), { env: env(wire()) });
    assert.ok(hits.length > 0, 'the default asks the registry');
  });
});
