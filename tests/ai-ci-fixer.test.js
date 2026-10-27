/**
 * Tests for scripts/ai-ci-fixer.js.
 *
 * No real HTTP, no real GitHub, no real Claude — every external call is
 * injected via dependency injection (deps.callClaude / deps.runner /
 * deps.transport) so tests run hermetically.
 */

'use strict';

const test    = require('node:test');
const assert  = require('node:assert/strict');
const fs      = require('node:fs');
const os      = require('node:os');
const path    = require('node:path');

const http    = require('node:http');

const fixer = require('../scripts/ai-ci-fixer');

// The shipped default flywheel now loads src/core/auto-distill and
// src/core/fix-telemetry, which write under os.homedir(). Point the home
// directory at a temp dir for this file so no test writes into the real
// ~/.gatetest (os.homedir() reads HOME on POSIX, USERPROFILE on Windows).
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ci-fixer-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
test.after(() => { try { fs.rmSync(FAKE_HOME, { recursive: true, force: true }); } catch { /* error-ok: temp dir cleanup only */ } });

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ci-fixer-test-'));
  return dir;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* error-ok — temp dir cleanup; a busy handle on Windows cannot fail the assertion */ }
}

/**
 * Build a fake HTTPS transport that returns the given responses for matched
 * paths. Each entry: { match: /regex/ | string, status, body, headers }.
 */
function fakeTransport(responses) {
  return {
    request(opts, cb) {
      const match = responses.find((r) => {
        if (r.match instanceof RegExp) return r.match.test(opts.path);
        if (typeof r.match === 'string') return opts.path === r.match || opts.path.includes(r.match);
        return false;
      });
      const payload = match || { status: 404, body: { message: 'unmatched' }, headers: {} };
      // Defer to simulate async I/O.
      setImmediate(() => {
        const raw = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
        const res = {
          statusCode: payload.status,
          headers: { 'content-type': 'application/json', ...(payload.headers || {}) },
          on(event, fn) {
            if (event === 'data') fn(Buffer.from(raw));
            if (event === 'end')  fn();
          },
        };
        cb(res);
      });
      return {
        on() {},
        write() {},
        end() {},
        destroy() {},
      };
    },
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

test('runFixer returns disabled when ANTHROPIC_API_KEY is missing', async () => {
  const result = await fixer.runFixer({
    env: { GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'o/r', WORKFLOW_RUN_ID: '1', GITHUB_API_URL: 'https://api.github.com' },
  });
  assert.equal(result.status, 'disabled');
  assert.match(result.reason, /ANTHROPIC_API_KEY/);
});

test('runFixer returns disabled when GITHUB_TOKEN is missing', async () => {
  const result = await fixer.runFixer({
    env: { ANTHROPIC_API_KEY: 'x', GITHUB_REPOSITORY: 'o/r', WORKFLOW_RUN_ID: '1', GITHUB_API_URL: 'https://api.github.com' },
  });
  assert.equal(result.status, 'disabled');
  assert.match(result.reason, /GITHUB_TOKEN/);
});

test('runFixer returns disabled when WORKFLOW_RUN_ID is missing', async () => {
  const result = await fixer.runFixer({
    env: { ANTHROPIC_API_KEY: 'x', GITHUB_TOKEN: 'y', GITHUB_REPOSITORY: 'o/r' },
  });
  assert.equal(result.status, 'disabled');
  assert.match(result.reason, /WORKFLOW_RUN_ID/);
});

test('readEnv parses MAX_FIX_ATTEMPTS and CLAUDE_MODEL', () => {
  const env = {
    ANTHROPIC_API_KEY: 'k',
    GITHUB_TOKEN:      't',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '42',
    MAX_FIX_ATTEMPTS:  '5',
    CLAUDE_MODEL:      'claude-sonnet-5',
  };
  const cfg = fixer.readEnv(env);
  assert.equal(cfg.ok, true);
  assert.equal(cfg.maxAttempts, 5);
  assert.equal(cfg.model, 'claude-sonnet-5');
});

test('readEnv falls back to defaults when MAX_FIX_ATTEMPTS is unset/invalid', () => {
  const cfg1 = fixer.readEnv({
    ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', WORKFLOW_RUN_ID: '1', GITHUB_API_URL: 'https://api.github.com',
  });
  assert.equal(cfg1.maxAttempts, fixer.DEFAULT_MAX_ATTEMPTS);
  assert.equal(cfg1.model, fixer.DEFAULT_MODEL);

  const cfg2 = fixer.readEnv({
    ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', WORKFLOW_RUN_ID: '1', GITHUB_API_URL: 'https://api.github.com',
    MAX_FIX_ATTEMPTS: 'not-a-number',
  });
  assert.equal(cfg2.maxAttempts, fixer.DEFAULT_MAX_ATTEMPTS);
});

test('parseClaudeResponse extracts FILE/PATCH/END_PATCH blocks', () => {
  const text = `FILE: src/foo.js
PATCH:
console.log('hello');
const x = 1;
END_PATCH

FILE: src/bar.js
PATCH:
module.exports = 42;
END_PATCH`;
  const patches = fixer.parseClaudeResponse(text);
  assert.equal(patches.length, 2);
  assert.equal(patches[0].file, 'src/foo.js');
  assert.match(patches[0].content, /console\.log/);
  assert.equal(patches[1].file, 'src/bar.js');
  assert.match(patches[1].content, /module\.exports = 42/);
});

test('parseClaudeResponse rejects path traversal and absolute paths', () => {
  const text = `FILE: ../outside.js
PATCH:
evil = true;
END_PATCH

FILE: /etc/passwd
PATCH:
root::0:0
END_PATCH

FILE: safe.js
PATCH:
ok = 1;
END_PATCH`;
  const patches = fixer.parseClaudeResponse(text);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].file, 'safe.js');
});

test('parseClaudeResponse returns [] for GIVE_UP', () => {
  assert.deepEqual(fixer.parseClaudeResponse('GIVE_UP'), []);
  assert.deepEqual(fixer.parseClaudeResponse('  GIVE_UP \n'), []);
});

test('parseClaudeResponse returns [] for malformed responses without crashing', () => {
  assert.deepEqual(fixer.parseClaudeResponse(''), []);
  assert.deepEqual(fixer.parseClaudeResponse(null), []);
  assert.deepEqual(fixer.parseClaudeResponse(undefined), []);
  assert.deepEqual(fixer.parseClaudeResponse('Just some random text'), []);
  assert.deepEqual(fixer.parseClaudeResponse('FILE: foo.js\nPATCH:\nno end marker'), []);
  assert.deepEqual(fixer.parseClaudeResponse({ not: 'a string' }), []);
});

test('applyPatches writes files to a tmpdir', () => {
  const dir = makeTmpDir();
  try {
    const written = fixer.applyPatches([
      { file: 'a.js',          content: 'console.log("a");' },
      { file: 'sub/b.js',      content: 'console.log("b");' },
    ], dir);
    assert.equal(written.length, 2);
    assert.equal(fs.readFileSync(path.join(dir, 'a.js'), 'utf-8'),     'console.log("a");');
    assert.equal(fs.readFileSync(path.join(dir, 'sub/b.js'), 'utf-8'), 'console.log("b");');
  } finally {
    cleanup(dir);
  }
});

// Regression: applyPatches must snapshot pre-write originalContent +
// newContent to `.gatetest/fix-patches.json` so the downstream
// scripts/post-inline-suggestions.js helper can compute change hunks
// AFTER the fix is applied. Without the snapshot, the helper reads
// disk and gets the FIXED content as "original" → no diff → no
// suggestion ever posted.
test('applyPatches snapshots patches to .gatetest/fix-patches.json', () => {
  const dir = makeTmpDir();
  try {
    // Seed an original file so the snapshot captures the BEFORE content.
    fs.writeFileSync(path.join(dir, 'original.js'), 'console.log("before");\n');

    fixer.applyPatches([
      { file: 'original.js', content: 'console.log("after");\n', reason: 'remove debug log' },
      { file: 'fresh.js',    content: 'export const x = 1;\n' }, // no prior file
    ], dir);

    const snapshotPath = path.join(dir, '.gatetest', 'fix-patches.json');
    assert.ok(fs.existsSync(snapshotPath), 'fix-patches.json must be written');
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
    assert.equal(snapshot.length, 2);

    const originalPatch = snapshot.find((s) => s.file === 'original.js');
    assert.equal(originalPatch.originalContent, 'console.log("before");\n',
      'snapshot must capture pre-write content for existing files');
    assert.equal(originalPatch.newContent, 'console.log("after");\n');
    assert.equal(originalPatch.reason, 'remove debug log');

    const freshPatch = snapshot.find((s) => s.file === 'fresh.js');
    assert.equal(freshPatch.originalContent, '',
      'snapshot for net-new files must have empty originalContent');
    assert.equal(freshPatch.newContent, 'export const x = 1;\n');
  } finally {
    cleanup(dir);
  }
});

test('applyPatches refuses path-traversal patches', () => {
  const dir = makeTmpDir();
  try {
    const written = fixer.applyPatches([
      { file: '../escape.js', content: 'bad' },
      { file: '/etc/passwd',  content: 'bad' },
      { file: 'good.js',      content: 'ok'  },
    ], dir);
    assert.equal(written.length, 1);
    assert.equal(written[0], 'good.js');
    assert.equal(fs.existsSync(path.join(dir, '..', 'escape.js')), false);
  } finally {
    cleanup(dir);
  }
});

test('extractFailingFiles parses "at /path/file.js:LINE" patterns', () => {
  const dir = makeTmpDir();
  try {
    const log = `
Error: something blew up
    at ${dir}/src/broken.js:42
    at ${dir}/src/other.js:7:13
    at internal node:internal/foo.js:1
`;
    const files = fixer.extractFailingFiles(log, dir);
    assert.ok(files.includes('src/broken.js'));
    assert.ok(files.includes('src/other.js'));
    // node-internal frames should not appear as repo files
    assert.equal(files.some((f) => f.includes('internal')), false);
  } finally {
    cleanup(dir);
  }
});

test('extractFailingFiles drops node_modules paths', () => {
  const dir = makeTmpDir();
  try {
    const log = `at ${dir}/node_modules/foo/bar.js:1`;
    const files = fixer.extractFailingFiles(log, dir);
    assert.equal(files.length, 0);
  } finally {
    cleanup(dir);
  }
});

test('readFilesForClaude reads existing files and skips missing/huge ones', () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'small.js'), 'small content');
    fs.writeFileSync(path.join(dir, 'huge.js'),  'x'.repeat(60_000));
    const files = fixer.readFilesForClaude(['small.js', 'huge.js', 'missing.js'], dir);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'small.js');
    assert.equal(files[0].content, 'small content');
  } finally {
    cleanup(dir);
  }
});

test('buildClaudePrompt caps input around 8K tokens (~32K chars)', () => {
  const longLog = 'x'.repeat(40_000);
  const files = [
    { path: 'a.js', content: 'y'.repeat(20_000) },
    { path: 'b.js', content: 'z'.repeat(20_000) },
  ];
  const prompt = fixer.buildClaudePrompt(longLog, files);
  // We want a reasonable hard ceiling — exactly the documented budget.
  assert.ok(prompt.length <= fixer.MAX_INPUT_CHARS, `prompt is ${prompt.length} chars, expected <= ${fixer.MAX_INPUT_CHARS}`);
});

test('buildClaudePrompt includes the log and at least one file when within budget', () => {
  const log = 'an error happened';
  const files = [{ path: 'src/foo.js', content: 'function foo() {}' }];
  const prompt = fixer.buildClaudePrompt(log, files);
  assert.match(prompt, /an error happened/);
  assert.match(prompt, /src\/foo\.js/);
  assert.match(prompt, /function foo/);
});

test('tailLines returns the last N lines of a multiline string', () => {
  const text = Array.from({ length: 500 }, (_, i) => `line${i}`).join('\n');
  const tail = fixer.tailLines(text, 50);
  const lines = tail.split('\n');
  assert.equal(lines.length, 50);
  assert.equal(lines[lines.length - 1], 'line499');
});

test('isRateLimited detects 429 and 403-with-zero-remaining', () => {
  assert.equal(fixer.isRateLimited({ status: 429, headers: {} }), true);
  assert.equal(fixer.isRateLimited({ status: 403, headers: { 'x-ratelimit-remaining': '0' } }), true);
  assert.equal(fixer.isRateLimited({ status: 403, body: { message: 'You have exceeded a secondary rate limit' }, headers: {} }), true);
  assert.equal(fixer.isRateLimited({ status: 200, headers: {} }), false);
  assert.equal(fixer.isRateLimited(null), false);
});

test('runFixer caps at MAX_FIX_ATTEMPTS when Claude returns unparseable responses', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'broken file content');

    const env = {
      ANTHROPIC_API_KEY: 'k',
      GITHUB_TOKEN:      't',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '99',
      MAX_FIX_ATTEMPTS:  '2',
    };

    // GitHub responses: run found, jobs returns one failing job, logs return log text.
    const logText = `Error: something\n    at ${dir}/broken.js:1`;
    const transport = fakeTransport([
      { match: /\/actions\/runs\/99$/,          status: 200, body: { html_url: 'http://example/run/99', head_branch: 'feature' } },
      { match: /\/actions\/runs\/99\/jobs/,     status: 200, body: { jobs: [{ id: 1, conclusion: 'failure', name: 'test' }] } },
      { match: /\/actions\/jobs\/1\/logs/,      status: 200, body: logText },
      // We never expect createIssue or createPR to fire here when Claude gives up,
      // but the "give up" path tries to open an issue:
      { match: /\/issues$/,                     status: 201, body: { number: 7, html_url: 'http://example/issue/7' } },
    ]);

    let claudeCalls = 0;
    const result = await fixer.runFixer({
      env,
      repoRoot:    dir,
      transport,
      callClaude:  async () => { claudeCalls += 1; return 'nonsense response with no FILE blocks'; },
      runner:      () => ({ status: 0, stdout: '', stderr: '' }),
      gate:        () => ({ ok: false, stdout: '', stderr: '' }),
      git:         () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      // Stub diagnosis — it's a separate Claude call we don't want
      // counted in this attempt-cap test.
      diagnose:    async () => ({ rootCause: '', plan: '', confidence: 0, ok: false }),
    });

    assert.equal(claudeCalls, 2, `expected exactly 2 Claude calls (MAX_FIX_ATTEMPTS=2), got ${claudeCalls}`);
    assert.ok(['gave-up', 'gave-up-no-issue', 'no-files'].includes(result.status), `unexpected status: ${result.status}`);
  } finally {
    cleanup(dir);
  }
});

test('runFixer exits cleanly when GitHub is rate-limited', async () => {
  const env = {
    ANTHROPIC_API_KEY: 'k',
    GITHUB_TOKEN:      't',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '1',
  };
  const transport = fakeTransport([
    { match: /\/actions\/runs\/1$/, status: 429, body: { message: 'rate limited' }, headers: {} },
  ]);
  const result = await fixer.runFixer({
    env, transport,
    callClaude: async () => 'should not be called',
  });
  assert.equal(result.status, 'rate-limited');
});

test('runFixer exits cleanly when Claude throws on every attempt', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'content');
    const env = {
      ANTHROPIC_API_KEY: 'k',
      GITHUB_TOKEN:      't',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '5',
      MAX_FIX_ATTEMPTS:  '2',
    };
    const logText = `at ${dir}/broken.js:1`;
    const transport = fakeTransport([
      { match: /\/actions\/runs\/5$/,        status: 200, body: { html_url: 'http://example/run/5', head_branch: 'main' } },
      { match: /\/actions\/runs\/5\/jobs/,   status: 200, body: { jobs: [{ id: 1, conclusion: 'failure' }] } },
      { match: /\/actions\/jobs\/1\/logs/,   status: 200, body: logText },
      { match: /\/issues$/,                  status: 201, body: { number: 9 } },
    ]);
    let claudeCalls = 0;
    const result = await fixer.runFixer({
      env, repoRoot: dir, transport,
      callClaude: async () => { claudeCalls += 1; throw new Error('Claude timed out'); },
      git:  () => ({ ok: true, stdout: '', stderr: '' }),
      gate: () => ({ ok: false, stdout: '', stderr: '' }),
      // Stub diagnosis — separate from the attempt loop being tested here.
      diagnose: async () => ({ rootCause: '', plan: '', confidence: 0, ok: false }),
    });
    assert.equal(claudeCalls, 2);
    assert.ok(['gave-up', 'gave-up-no-issue'].includes(result.status));
  } finally {
    cleanup(dir);
  }
});

test('runFixer opens a PR when gate goes green', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'old content');
    const env = {
      ANTHROPIC_API_KEY: 'k',
      GITHUB_TOKEN:      't',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '77',
    };
    const logText = `Error: bug\n    at ${dir}/broken.js:1`;
    let prCreated = false;
    const transport = fakeTransport([
      { match: /\/actions\/runs\/77$/,        status: 200, body: { html_url: 'http://example/run/77', head_branch: 'feature/x' } },
      { match: /\/actions\/runs\/77\/jobs/,   status: 200, body: { jobs: [{ id: 1, conclusion: 'failure' }] } },
      { match: /\/actions\/jobs\/1\/logs/,    status: 200, body: logText },
      { match: /\/pulls$/,                    status: 201, body: { number: 42, html_url: 'http://example/pr/42' } },
    ]);

    const claudeResponse = `FILE: broken.js
PATCH:
new content
END_PATCH`;

    const gitCalls = [];
    const result = await fixer.runFixer({
      env, repoRoot: dir, transport,
      callClaude: async () => claudeResponse,
      git:  (args) => { gitCalls.push(args); return { ok: true, stdout: '', stderr: '' }; },
      gate: () => ({ ok: true, stdout: '', stderr: '' }),
    });
    // Patch should have been written
    assert.equal(fs.readFileSync(path.join(dir, 'broken.js'), 'utf-8'), 'new content');
    assert.equal(result.status, 'pr-opened');
    assert.equal(result.pr.number, 42);
    // Git commit + push should have been attempted
    const commitCall = gitCalls.find((a) => a[0] === 'commit');
    const pushCall   = gitCalls.find((a) => a[0] === 'push');
    assert.ok(commitCall, 'expected git commit');
    assert.ok(pushCall,   'expected git push');
  } finally {
    cleanup(dir);
  }
});

test('runFixer returns no-files when log has no parseable file references', async () => {
  const env = {
    ANTHROPIC_API_KEY: 'k',
    GITHUB_TOKEN:      't',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '11',
  };
  const transport = fakeTransport([
    { match: /\/actions\/runs\/11$/,      status: 200, body: { html_url: 'http://example/run/11', head_branch: 'main' } },
    { match: /\/actions\/runs\/11\/jobs/, status: 200, body: { jobs: [{ id: 1, conclusion: 'failure' }] } },
    { match: /\/actions\/jobs\/1\/logs/,  status: 200, body: 'Some abstract error message, no paths.' },
  ]);
  const result = await fixer.runFixer({
    env, transport,
    callClaude: async () => 'never called',
  });
  assert.equal(result.status, 'no-files');
});

// ── Task 2: exponential backoff on Claude 429 / 529 / network errors ───────

/**
 * Build a fake transport that returns a configurable sequence of responses.
 * `entries` is an array; each entry shapes the next request's response:
 *   { status, body, headers, throwOnRequest: true, errorCode: 'ECONNRESET' }
 */
function sequencedClaudeTransport(entries) {
  let i = 0;
  return {
    request(opts, cb) {
      const entry = entries[Math.min(i, entries.length - 1)];
      i++;
      const fakeReq = {
        _errCb: null, _closeCb: null,
        on(event, fn) {
          if (event === 'error') this._errCb = fn;
          if (event === 'close') this._closeCb = fn;
        },
        write() {},
        end() {},
        destroy() { if (this._closeCb) this._closeCb(); },
      };
      if (entry.errorCode) {
        setImmediate(() => {
          const err = new Error(`fake net error ${entry.errorCode}`);
          err.code = entry.errorCode;
          if (fakeReq._errCb) fakeReq._errCb(err);
        });
        return fakeReq;
      }
      setImmediate(() => {
        const status = entry.status || 200;
        const body = entry.body != null
          ? (typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body))
          : JSON.stringify({ content: [{ text: 'OK_TEXT' }] });
        const res = {
          statusCode: status,
          headers: { 'content-type': 'application/json', ...(entry.headers || {}) },
          on(event, fn) {
            if (event === 'data') fn(Buffer.from(body));
            if (event === 'end')  fn();
          },
        };
        cb(res);
        setImmediate(() => { if (fakeReq._closeCb) fakeReq._closeCb(); });
      });
      return fakeReq;
    },
    _count: () => i,
  };
}

test('callClaude retries on 429 then succeeds', async () => {
  const transport = sequencedClaudeTransport([
    { status: 429, body: { error: 'rate limited' } },
    { status: 200, body: { content: [{ text: 'fixed' }] } },
  ]);
  const sleeps = [];
  const fakeSleep = (ms) => { sleeps.push(ms); return Promise.resolve(); };
  const result = await fixer.callClaude({
    apiKey: 'k', model: 'm', system: 's', user: 'u',
    transport, sleep: fakeSleep, timeoutMs: 5_000,
  });
  assert.equal(result, 'fixed');
  assert.equal(transport._count(), 2, 'expected exactly 2 HTTP attempts');
  assert.equal(sleeps.length, 1);
  assert.equal(sleeps[0], 1_000, 'first backoff delay should be 1s');
});

test('callClaude exhausts retries on persistent 529 and throws', async () => {
  const transport = sequencedClaudeTransport([
    { status: 529, body: { error: 'overloaded' } },
    { status: 529, body: { error: 'overloaded' } },
    { status: 529, body: { error: 'overloaded' } },
  ]);
  const sleeps = [];
  const fakeSleep = (ms) => { sleeps.push(ms); return Promise.resolve(); };
  await assert.rejects(
    fixer.callClaude({
      apiKey: 'k', model: 'm', system: 's', user: 'u',
      transport, sleep: fakeSleep, timeoutMs: 5_000,
    }),
    /529/
  );
  assert.equal(transport._count(), 3, 'expected exactly 3 HTTP attempts');
  assert.deepEqual(sleeps, [1_000, 3_000], 'expected backoff ladder 1s, 3s before final attempt');
});

test('callClaude retries on ECONNRESET network error then succeeds', async () => {
  const transport = sequencedClaudeTransport([
    { errorCode: 'ECONNRESET' },
    { status: 200, body: { content: [{ text: 'recovered' }] } },
  ]);
  const sleeps = [];
  const result = await fixer.callClaude({
    apiKey: 'k', model: 'm', system: 's', user: 'u',
    transport, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    timeoutMs: 5_000,
  });
  assert.equal(result, 'recovered');
  assert.equal(transport._count(), 2);
  assert.equal(sleeps.length, 1);
});

test('callClaude honors Retry-After header (numeric seconds)', async () => {
  const transport = sequencedClaudeTransport([
    { status: 429, body: { error: 'rl' }, headers: { 'retry-after': '5' } },
    { status: 200, body: { content: [{ text: 'ok' }] } },
  ]);
  const sleeps = [];
  await fixer.callClaude({
    apiKey: 'k', model: 'm', system: 's', user: 'u',
    transport, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    timeoutMs: 5_000,
  });
  assert.equal(sleeps[0], 5_000, 'Retry-After: 5 should override the 1s backoff');
});

test('callClaude does NOT retry on 400 (non-retryable)', async () => {
  const transport = sequencedClaudeTransport([
    { status: 400, body: { error: 'bad request' } },
  ]);
  await assert.rejects(
    fixer.callClaude({
      apiKey: 'k', model: 'm', system: 's', user: 'u',
      transport, sleep: () => Promise.resolve(), timeoutMs: 5_000,
    }),
    /400/
  );
  assert.equal(transport._count(), 1, 'should NOT retry on 400');
});

test('callClaude does NOT retry on 401 (non-retryable)', async () => {
  const transport = sequencedClaudeTransport([
    { status: 401, body: { error: 'unauthorized' } },
  ]);
  await assert.rejects(
    fixer.callClaude({
      apiKey: 'k', model: 'm', system: 's', user: 'u',
      transport, sleep: () => Promise.resolve(), timeoutMs: 5_000,
    }),
    /401/
  );
  assert.equal(transport._count(), 1);
});

test('_isRetryableClaudeError classifies status codes correctly', () => {
  assert.equal(fixer._isRetryableClaudeError({ _status: 429 }), true);
  assert.equal(fixer._isRetryableClaudeError({ _status: 529 }), true);
  assert.equal(fixer._isRetryableClaudeError({ _status: 503 }), true);
  assert.equal(fixer._isRetryableClaudeError({ _status: 400 }), false);
  assert.equal(fixer._isRetryableClaudeError({ _status: 401 }), false);
  assert.equal(fixer._isRetryableClaudeError({ _status: 500 }), false);
  assert.equal(fixer._isRetryableClaudeError({ code: 'ECONNRESET' }), true);
  assert.equal(fixer._isRetryableClaudeError({ _code: 'ETIMEDOUT' }), true);
  assert.equal(fixer._isRetryableClaudeError({ _code: 'ENOENT' }), false);
  assert.equal(fixer._isRetryableClaudeError(null), false);
});

test('_parseRetryAfter handles numeric seconds and bad input', () => {
  assert.equal(fixer._parseRetryAfter('5'),   5_000);
  assert.equal(fixer._parseRetryAfter('30'),  30_000);
  assert.equal(fixer._parseRetryAfter('0'),   0);
  assert.equal(fixer._parseRetryAfter(''),    null);
  assert.equal(fixer._parseRetryAfter(null),  null);
  assert.equal(fixer._parseRetryAfter(undefined), null);
  // garbage input
  assert.equal(fixer._parseRetryAfter('not-a-number'), null);
  // HTTP-date (rough): a date 5s in the future should be ~5s
  const future = new Date(Date.now() + 5_000).toUTCString();
  const ms = fixer._parseRetryAfter(future);
  if (ms != null) assert.ok(ms >= 1_000 && ms <= 10_000);
});

// ── Task 3: structured per-step log parser ─────────────────────────────────

test('parseStepsFromLog splits on ##[group] markers', () => {
  const log = `##[group]Setup
Setting up Node
##[endgroup]
##[group]Typecheck
tsc --noEmit
##[error]src/foo.ts:42:1 — Type 'string' is not assignable to 'number'
##[endgroup]
##[group]Test
ok
##[endgroup]`;
  const steps = fixer.parseStepsFromLog(log);
  assert.equal(steps.length, 3);
  assert.equal(steps[0].name, 'Setup');
  assert.equal(steps[0].failed, false);
  assert.equal(steps[1].name, 'Typecheck');
  assert.equal(steps[1].failed, true);
  assert.equal(steps[2].name, 'Test');
  assert.equal(steps[2].failed, false);
});

test('parseStepsFromLog identifies a single failing step', () => {
  const log = `##[group]Build
##[error]Compilation failed
##[endgroup]`;
  const steps = fixer.parseStepsFromLog(log);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].failed, true);
});

test('parseStepsFromLog returns [] when no group markers present', () => {
  const log = `error: something broke at src/foo.js:10`;
  const steps = fixer.parseStepsFromLog(log);
  assert.deepEqual(steps, []);
});

test('parseStepsFromLog identifies a failing step in the middle of the log', () => {
  const log = `##[group]A
ok
##[endgroup]
##[group]B
##[error]boom
##[endgroup]
##[group]C
also ok
##[endgroup]`;
  const steps = fixer.parseStepsFromLog(log);
  assert.equal(steps.length, 3);
  assert.equal(steps[1].name, 'B');
  assert.equal(steps[1].failed, true);
  assert.equal(steps[0].failed, false);
  assert.equal(steps[2].failed, false);
});

test('parseStepsFromLog detects "exit code N" non-zero markers', () => {
  const log = `##[group]Test
running tests...
Process completed with exit code 1
##[endgroup]`;
  const steps = fixer.parseStepsFromLog(log);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].failed, true);
});

test('parseStepsFromLog treats "exit code 0" as success', () => {
  const log = `##[group]Test
running tests...
Process completed with exit code 0
##[endgroup]`;
  const steps = fixer.parseStepsFromLog(log);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].failed, false);
});

test('parseStepsFromLog reports no failures when every step succeeds', () => {
  const log = `##[group]A
done
##[endgroup]
##[group]B
done
##[endgroup]`;
  const steps = fixer.parseStepsFromLog(log);
  assert.equal(steps.filter((s) => s.failed).length, 0);
});

test('parseStepsFromLog handles malformed input (no endgroup) without crashing', () => {
  const log = `##[group]Unterminated
some content here
##[error]boom`;
  const steps = fixer.parseStepsFromLog(log);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].failed, true);
});

test('parseStepsFromLog handles null/empty input', () => {
  assert.deepEqual(fixer.parseStepsFromLog(null), []);
  assert.deepEqual(fixer.parseStepsFromLog(''), []);
  assert.deepEqual(fixer.parseStepsFromLog(undefined), []);
});

test('extractFailingFiles uses the failing-step body when group markers present', () => {
  const dir = makeTmpDir();
  try {
    const log = `##[group]Setup
##[endgroup]
##[group]Typecheck
    at ${dir}/src/failing.ts:42
##[error]Type error
##[endgroup]
##[group]Build (skipped after typecheck)
    at ${dir}/src/never-touched.js:1
##[endgroup]`;
    const files = fixer.extractFailingFiles(log, dir);
    // Should ONLY pull from the failing Typecheck step, not from Build.
    assert.ok(files.includes('src/failing.ts'));
    assert.equal(files.includes('src/never-touched.js'), false,
      'should NOT include files from passing steps');
  } finally {
    cleanup(dir);
  }
});

test('extractFailingFiles falls back to whole-log scan when no group markers exist', () => {
  const dir = makeTmpDir();
  try {
    // No ##[group] markers — old-style runner log.
    const log = `something failed
    at ${dir}/src/broken.js:1`;
    const files = fixer.extractFailingFiles(log, dir);
    assert.ok(files.includes('src/broken.js'));
  } finally {
    cleanup(dir);
  }
});

test('buildPrBody and buildIssueBody render the expected content', () => {
  const pr = fixer.buildPrBody({
    runUrl:     'http://example/run/1',
    logExcerpt: 'line1\nline2\nline3',
    attempt:    2,
    model:      'claude-sonnet-5',
  });
  assert.match(pr, /AI CI-fixer/);
  assert.match(pr, /Failing workflow.*http:\/\/example\/run\/1/);
  assert.match(pr, /Attempt.*2/);
  assert.match(pr, /_Generated by GateTest_/);
  assert.doesNotMatch(pr, /Claude|Anthropic/, "the CI-fixer PR body must not name the AI vendor");

  const issue = fixer.buildIssueBody({
    runUrl:     'http://example/run/1',
    logExcerpt: 'failing log',
    attempted:  [{ attempt: 1, patchCount: 0 }, { attempt: 2, patchCount: 1 }],
    lastError:  new Error('gate red'),
    model:      'claude-sonnet-5',
  });
  assert.match(issue, /couldn't repair/);
  assert.match(issue, /attempt 1: 0 patch/);
  assert.match(issue, /attempt 2: 1 patch/);
  assert.match(issue, /gate red/);
});

test('buildPrBody: renders diagnosis section when supplied', () => {
  const pr = fixer.buildPrBody({
    runUrl:     'http://example/run/1',
    logExcerpt: 'log',
    attempt:    1,
    model:      'claude-sonnet-5',
    diagnosis:  {
      rootCause: 'The validator rejects subdomains.',
      plan: 'Loosen the regex.',
      confidence: 4,
      confidenceReason: 'Single-file regex change.',
      ok: true,
    },
  });
  assert.match(pr, /Diagnosis/);
  assert.match(pr, /Root cause.*validator rejects subdomains/);
  assert.match(pr, /Fix plan.*Loosen the regex/);
  assert.match(pr, /High.*4\/5/);
  assert.match(pr, /Single-file regex change/);
});

test('buildPrBody: omits diagnosis section when none supplied', () => {
  const pr = fixer.buildPrBody({
    runUrl: 'x', logExcerpt: 'y', attempt: 1, model: 'm',
  });
  assert.equal(/Diagnosis/.test(pr), false);
  // Body still produces all the core sections
  assert.match(pr, /AI CI-fixer/);
  assert.match(pr, /Failing workflow/);
});

test('buildPrBody: renders Files changed section with source tags', () => {
  const pr = fixer.buildPrBody({
    runUrl: 'x', logExcerpt: 'y', attempt: 1, model: 'm',
    patches: [
      { file: 'a.js', source: 'flywheel/ast'  },
      { file: 'b.js', source: 'flywheel/rule' },
      { file: 'c.js', source: 'claude'        },
    ],
  });
  assert.match(pr, /Files changed/);
  assert.match(pr, /`AST` `a\.js`/);
  assert.match(pr, /`Rule` `b\.js`/);
  assert.match(pr, /`AI` `c\.js`/);
  assert.doesNotMatch(pr, /`Claude`/, 'the file tag names the layer, not the AI vendor');
});

// ── Flywheel integration ────────────────────────────────────────────────────

test('flywheel: AST layer fix is taken before Claude is ever called', () => {
  // The flywheel try is direct — no async, no I/O. We verify that for a
  // file the AST fixer can handle, the flywheel returns a patch and the
  // file is marked as handled, so the orchestrator wouldn't send it to
  // Claude.
  const flywheel = {
    available: true,
    astFixer: {
      isJsOrTs: (p) => p.endsWith('.js'),
      applyAstTransforms: (content) => ({
        content: content.replace('rejectUnauthorized: false', 'rejectUnauthorized: true'),
        handled: ['issue-1'],
        unhandled: [],
      }),
    },
    ruleFixer: { tryRuleBasedFix: () => null },
    telemetry: { recordFixAttempt: () => {} },
    distill: { distillClaudeFix: () => {} },
  };
  const result = fixer._tryFlywheel({
    files: [{ path: 'src/x.js', content: 'const opts = { rejectUnauthorized: false };' }],
    repoRoot: '/tmp',
    flywheel,
    logExcerpt: 'rejectUnauthorized: false',
  });
  assert.equal(result.patches.length, 1);
  assert.equal(result.patches[0].file, 'src/x.js');
  assert.match(result.patches[0].content, /rejectUnauthorized: true/);
  assert.ok(result.filesHandled.has('src/x.js'));
});

test('flywheel: Rule layer is tried when AST returns no change', () => {
  const flywheel = {
    available: true,
    astFixer: {
      isJsOrTs: () => true,
      applyAstTransforms: (content) => ({ content, handled: [], unhandled: ['x'] }),
    },
    ruleFixer: {
      tryRuleBasedFix: (content) => content + '\n// fixed-by-rule',
    },
    telemetry: { recordFixAttempt: () => {} },
    distill: { distillClaudeFix: () => {} },
  };
  const result = fixer._tryFlywheel({
    files: [{ path: 'src/y.js', content: 'console.log("hi");' }],
    repoRoot: '/tmp',
    flywheel,
    logExcerpt: 'log line',
  });
  assert.equal(result.patches.length, 1);
  assert.match(result.patches[0].content, /fixed-by-rule/);
});

test('flywheel: returns empty when neither layer fires', () => {
  const flywheel = {
    available: true,
    astFixer: {
      isJsOrTs: () => true,
      applyAstTransforms: (content) => ({ content, handled: [], unhandled: ['x'] }),
    },
    ruleFixer: { tryRuleBasedFix: () => null },
    telemetry: { recordFixAttempt: () => {} },
    distill: { distillClaudeFix: () => {} },
  };
  const result = fixer._tryFlywheel({
    files: [{ path: 'src/z.js', content: 'novel pattern' }],
    repoRoot: '/tmp',
    flywheel,
    logExcerpt: '',
  });
  assert.equal(result.patches.length, 0);
  assert.equal(result.filesHandled.size, 0);
});

test('flywheel: crash in AST falls through to Rule, no throw', () => {
  const flywheel = {
    available: true,
    astFixer: {
      isJsOrTs: () => true,
      applyAstTransforms: () => { throw new Error('boom'); },
    },
    ruleFixer: { tryRuleBasedFix: (c) => c + '\n// rule-recovered' },
    telemetry: { recordFixAttempt: () => {} },
    distill: { distillClaudeFix: () => {} },
  };
  const result = fixer._tryFlywheel({
    files: [{ path: 'src/q.js', content: 'x' }],
    repoRoot: '/tmp',
    flywheel,
    logExcerpt: '',
  });
  assert.equal(result.patches.length, 1);
  assert.match(result.patches[0].content, /rule-recovered/);
});

test('flywheel: distillClaudeWins calls auto-distill for every patched file', () => {
  const distilled = [];
  const flywheel = {
    available: true,
    distill: {
      distillClaudeFix: (entry) => distilled.push(entry),
    },
  };
  fixer._distillClaudeWins(
    flywheel,
    [
      { file: 'a.js', content: 'fixed a' },
      { file: 'b.js', content: 'fixed b' },
    ],
    { 'a.js': 'orig a', 'b.js': 'orig b' },
    'claude-sonnet-5',
  );
  assert.equal(distilled.length, 2);
  assert.equal(distilled[0].patchedContent, 'fixed a');
  assert.equal(distilled[0].originalContent, 'orig a');
  assert.equal(distilled[0].provenance.originalModel, 'claude-sonnet-5');
});

test('flywheel: distill silently skips when no original captured', () => {
  const distilled = [];
  const flywheel = {
    available: true,
    distill: { distillClaudeFix: (e) => distilled.push(e) },
  };
  fixer._distillClaudeWins(
    flywheel,
    [{ file: 'unknown.js', content: 'fixed' }],
    {}, // no original
    'claude-sonnet-5',
  );
  assert.equal(distilled.length, 0);
});

test('flywheel: REGRESSION — real AST fixer fires on CI log content (Agent G bug)', (t) => {
  // Agent G's proof doc surfaced that scripts/ai-ci-fixer.js was passing []
  // as the issues array to tryAstFix/tryRuleBasedFix. Both return null on
  // empty issues, so even rejectUnauthorized: false (an AST recipe) paid
  // for Claude. Fix: pass the CI log excerpt as the issue stream so the
  // matches predicates can fire.
  const realFixer = require('../scripts/ai-ci-fixer');
  // The shipped script no longer loads website/ itself (KI #74); a caller
  // that has the layers injects them, which is what this test does.
  // Babel missing used to `return` here, which node:test counts as a PASS.
  // Now it skips with the reason, or fails under GATETEST_REQUIRE_BABEL=1.
  const babel = require('./helpers/babel');
  const status = babel.babelStatus();
  if (!status.available) return babel.babelUnavailable(t, status.reason);
  const lib = (n) => require(path.join(__dirname, '..', 'website', 'app', 'lib', n));
  const flywheel = { available: true, astFixer: lib('ast-fixer'), ruleFixer: lib('rule-based-fixer'), distill: lib('auto-distill'), telemetry: lib('fix-telemetry') };
  const ciLog = [
    'Error: tls-security:js-reject-unauthorized:src/server.js:42',
    '    rejectUnauthorized: false disables TLS cert validation',
    '    at /repo/src/server.js:42:18',
  ].join('\n');
  const result = realFixer._tryFlywheel({
    files: [{
      path: 'src/server.js',
      content: 'const opts = { rejectUnauthorized: false };\nmodule.exports = opts;',
    }],
    repoRoot: '/tmp',
    flywheel,
    logExcerpt: ciLog,
  });
  // The AST fixer should now fire — rejectUnauthorized: false is one of
  // its 10 canonical transforms, and the log excerpt mentions it.
  assert.equal(result.patches.length, 1, 'AST should have produced a patch');
  assert.match(result.patches[0].content, /rejectUnauthorized: true/);
  assert.ok(result.filesHandled.has('src/server.js'));
});

test('REGRESSION: applyPatches now reads `file` key (matches flywheel + Claude output)', () => {
  // The previous bug: flywheel emitted `{path, content}` but applyPatches
  // read `patch.file` — every flywheel patch was silently skipped. The
  // Map-merge step in tryAttempt also collapsed every Claude patch onto
  // the same `undefined` key (because Claude emits `file`, not `path`),
  // dropping all but the last fix in a batch. Both layers now emit
  // `{file, content, source}` and the merge keys on `.file`.
  const tmp = makeTmpDir();
  try {
    const patches = [
      { file: 'a.txt', content: 'fixed a' },
      { file: 'b.txt', content: 'fixed b' },
      { file: 'c.txt', content: 'fixed c' },
    ];
    const written = fixer.applyPatches(patches, tmp);
    assert.equal(written.length, 3, 'all three patches should be written');
    assert.equal(fs.readFileSync(path.join(tmp, 'a.txt'), 'utf-8'), 'fixed a');
    assert.equal(fs.readFileSync(path.join(tmp, 'b.txt'), 'utf-8'), 'fixed b');
    assert.equal(fs.readFileSync(path.join(tmp, 'c.txt'), 'utf-8'), 'fixed c');
  } finally {
    cleanup(tmp);
  }
});

test('REGRESSION: applyPatches silently skips legacy `path`-keyed patches (defensive)', () => {
  // Anyone calling applyPatches with the legacy shape gets nothing — the
  // shape mismatch is real, no silent fallback. This pins the contract so
  // a future refactor that re-introduces `path` will fail this test.
  const tmp = makeTmpDir();
  try {
    const written = fixer.applyPatches([{ path: 'a.txt', content: 'fixed' }], tmp);
    assert.equal(written.length, 0);
    assert.equal(fs.existsSync(path.join(tmp, 'a.txt')), false);
  } finally {
    cleanup(tmp);
  }
});

test('REGRESSION: flywheel patches use `file` key — applyPatches contract honored', () => {
  // End-to-end shape contract: the flywheel returns patches that applyPatches
  // can write. The previous mismatch (path vs file) was a silent killer.
  const flywheel = {
    available: true,
    astFixer: {
      isJsOrTs: (p) => p.endsWith('.js'),
      applyAstTransforms: (content) => ({
        content: content + '\n// ast-fixed',
        handled: ['issue-1'],
        unhandled: [],
      }),
    },
    ruleFixer: { tryRuleBasedFix: () => null },
    telemetry: { recordFixAttempt: () => {} },
    distill: { distillClaudeFix: () => {} },
  };
  const result = fixer._tryFlywheel({
    files: [{ path: 'src/x.js', content: 'const x = 1;' }],
    repoRoot: '/tmp',
    flywheel,
    logExcerpt: 'something',
  });
  assert.equal(result.patches.length, 1);
  assert.equal(typeof result.patches[0].file, 'string', 'patch must have a `file` key');
  assert.equal(result.patches[0].file, 'src/x.js');
  assert.equal(result.patches[0].source, 'flywheel/ast');
});

test('flywheel: the shipped default loads distill + telemetry from src/core, never website/', () => {
  // scripts/ai-ci-fixer.js ships in @gatetest/cli (no website/ in the
  // tarball). Distill and telemetry ship in src/core and must load; the AST
  // and rule fixers do not ship and must be reported as not run.
  const result = fixer._loadFlywheel();
  assert.equal(result.available, true);
  assert.equal(result.distill, require('../src/core/auto-distill'));
  assert.equal(result.telemetry, require('../src/core/fix-telemetry'));
  assert.equal(result.astFixer, null);
  assert.equal(result.ruleFixer, null);
  assert.match(result.reason, /AST and rule fixers not run/);
  assert.ok(result.recipeStorePath, 'distillClaudeFix writes nothing without a store path');
  assert.ok(!result.recipeStorePath.startsWith(path.resolve(__dirname, '..')), 'recipe store must sit outside the repo: openFixPr runs git add -A');
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ai-ci-fixer.js'), 'utf8');
  assert.doesNotMatch(src, /require\([^)]*website/, 'the shipped fixer must not require anything under website/');
});

test('flywheel: tryFlywheel tolerates absent AST / rule fixers (control: a present rule fixer still fires)', () => {
  const files = [{ path: 'src/x.js', content: 'const x = 1;' }];
  for (const flywheel of [
    { available: true, astFixer: null, ruleFixer: null, telemetry: { recordFixAttempt: () => {} } },
    { available: true, telemetry: { recordFixAttempt: () => {} } },
  ]) {
    const r = fixer._tryFlywheel({ files, repoRoot: '/tmp', flywheel, logExcerpt: 'x' });
    assert.deepEqual(r.patches, []);
    assert.equal(r.filesHandled.size, 0);
  }
  // Rule fixer present, AST absent: the rule layer must still run.
  const r = fixer._tryFlywheel({
    files, repoRoot: '/tmp', logExcerpt: 'x',
    flywheel: { available: true, astFixer: null, ruleFixer: { tryRuleBasedFix: (c) => c + ' // rule' }, telemetry: { recordFixAttempt: () => {} } },
  });
  assert.equal(r.patches.length, 1);
  assert.equal(r.patches[0].source, 'flywheel/rule');
});

test('flywheel: distillClaudeWins passes a recipe store path and awaits the remote push', async () => {
  let resolvePush;
  const pushed = new Promise((res) => { resolvePush = res; });
  const seen = [];
  const flywheel = {
    available: true,
    recipeStorePath: '/tmp/store.json',
    distill: { distillClaudeFix: (e) => { seen.push(e); return { written: true, remoteSync: pushed }; } },
  };
  let settled = false;
  const p = fixer._distillClaudeWins(flywheel, [{ file: 'a.js', content: 'b' }], { 'a.js': 'a' }, 'm', { X: '1' })
    .then((t) => { settled = true; return t; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'must wait for the recipe-store PUT before returning');
  resolvePush(true);
  const tally = await p;
  assert.deepEqual(tally, { written: 1, pushed: 1, synced: 1 });
  assert.equal(seen[0].recipeStorePath, '/tmp/store.json');
  assert.equal(seen[0].originalModel, 'm');
  assert.deepEqual(seen[0].env, { X: '1' });
});

// ── Recipe sync control pair (share-learnings / recipe-store-url) ─────────
// action.yml sets GATETEST_RECIPE_STORE_URL from share-learnings +
// recipe-store-url. A gate-passing Claude fix with that URL set must reach
// saveRemoteRecipe (a PUT to the URL); without it, nothing is sent. Runs the
// real default flywheel (no deps.flywheel) against a local HTTP server.

function recipeStoreServer() {
  const puts = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      puts.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, puts, url: `http://127.0.0.1:${server.address().port}/api/recipes` })));
}

async function runClaudeWin({ storeUrl, gateOk = true }) {
  const dir = makeTmpDir();
  const recipeStorePath = path.join(makeTmpDir(), 'recipes.json');
  try {
    fs.writeFileSync(path.join(dir, 'server.js'), 'const opts = { rejectUnauthorized: false };\nmodule.exports = opts;\n');
    const env = {
      ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID: '88', MAX_FIX_ATTEMPTS: '1',
      ...(storeUrl ? { GATETEST_RECIPE_STORE_URL: storeUrl } : {}),
    };
    const transport = fakeTransport([
      { match: /\/actions\/runs\/88$/,      status: 200, body: { html_url: 'http://example/run/88', head_branch: 'main' } },
      { match: /\/actions\/runs\/88\/jobs/, status: 200, body: { jobs: [{ id: 1, conclusion: 'failure' }] } },
      { match: /\/actions\/jobs\/1\/logs/,  status: 200, body: `Error: tls\n    at ${dir}/server.js:1` },
      { match: /\/pulls$/,                  status: 201, body: { number: 5, html_url: 'http://example/pr/5' } },
      { match: /\/issues$/,                 status: 201, body: { number: 6, html_url: 'http://example/issue/6' } },
    ]);
    const result = await fixer.runFixer({
      env, repoRoot: dir, transport, recipeStorePath,
      callClaude: async () => 'FILE: server.js\nPATCH:\nconst opts = { rejectUnauthorized: true };\nmodule.exports = opts;\nEND_PATCH',
      diagnose: async () => ({ rootCause: '', plan: '', confidence: 0, ok: false }),
      git:  () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      gate: () => ({ ok: gateOk, stdout: '', stderr: '' }),
    });
    const store = fs.existsSync(recipeStorePath) ? JSON.parse(fs.readFileSync(recipeStorePath, 'utf8')) : null;
    return { result, store };
  } finally {
    cleanup(dir);
    cleanup(path.dirname(recipeStorePath));
  }
}

test('recipe sync: a Claude win with GATETEST_RECIPE_STORE_URL set reaches saveRemoteRecipe (PUT to the store)', async () => {
  const { server, puts, url } = await recipeStoreServer();
  try {
    const { result, store } = await runClaudeWin({ storeUrl: url });
    assert.equal(result.status, 'pr-opened');
    assert.equal(store && store.recipes.length, 1, 'the local store holds the distilled recipe');
    assert.equal(puts.length, 1, 'exactly one recipe PUT reached the store before runFixer returned');
    assert.equal(puts[0].method, 'PUT');
    assert.equal(puts[0].url, '/api/recipes');
    assert.equal(puts[0].body.id, store.recipes[0].id);
    assert.match(puts[0].body.after, /rejectUnauthorized: true/);
  } finally {
    server.close();
  }
});

test('recipe sync control: the same win WITHOUT GATETEST_RECIPE_STORE_URL sends nothing (local store only)', async () => {
  const { server, puts } = await recipeStoreServer();
  try {
    const { result, store } = await runClaudeWin({ storeUrl: '' });
    assert.equal(result.status, 'pr-opened');
    assert.equal(store && store.recipes.length, 1);
    assert.equal(puts.length, 0);
  } finally {
    server.close();
  }
});

test('recipe sync control: a Claude patch that leaves the gate red is not distilled or shared', async () => {
  const { server, puts, url } = await recipeStoreServer();
  try {
    const { result, store } = await runClaudeWin({ storeUrl: url, gateOk: false });
    assert.notEqual(result.status, 'pr-opened');
    assert.equal(store, null, 'no recipe written for a red-gate patch');
    assert.equal(puts.length, 0);
  } finally {
    server.close();
  }
});

// ── Smart default activation (Task 1) ──────────────────────────────────────
// The fixer is enabled whenever ANTHROPIC_API_KEY is present. The
// GATETEST_AI_CI_FIXER variable is an OPT-OUT escape hatch — only "0"
// disables. Any other value (including unset / "1" / "true") leaves the
// fixer enabled.

test('readEnv: ANTHROPIC_API_KEY present + GATETEST_AI_CI_FIXER undefined → enabled', () => {
  const cfg = fixer.readEnv({
    ANTHROPIC_API_KEY: 'k',
    GITHUB_TOKEN:      't',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '1',
    // GATETEST_AI_CI_FIXER deliberately omitted
  });
  assert.equal(cfg.ok, true);
});

test('readEnv: GATETEST_AI_CI_FIXER="0" + key present → disabled with explicit-opt-out reason', () => {
  const cfg = fixer.readEnv({
    ANTHROPIC_API_KEY:    'k',
    GITHUB_TOKEN:         't',
    GITHUB_REPOSITORY:    'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:      '1',
    GATETEST_AI_CI_FIXER: '0',
  });
  assert.equal(cfg.ok, false);
  assert.match(cfg.reason, /opted out/i);
  assert.match(cfg.reason, /GATETEST_AI_CI_FIXER/);
});

test('readEnv: GATETEST_AI_CI_FIXER="1" + key present → enabled (no different from undefined)', () => {
  const cfg = fixer.readEnv({
    ANTHROPIC_API_KEY:    'k',
    GITHUB_TOKEN:         't',
    GITHUB_REPOSITORY:    'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:      '1',
    GATETEST_AI_CI_FIXER: '1',
  });
  assert.equal(cfg.ok, true);
});

test('readEnv: no ANTHROPIC_API_KEY → disabled regardless of GATETEST_AI_CI_FIXER flag', () => {
  // Flag set to "1" should NOT enable the fixer without the key.
  const cfg1 = fixer.readEnv({
    GITHUB_TOKEN:         't',
    GITHUB_REPOSITORY:    'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:      '1',
    GATETEST_AI_CI_FIXER: '1',
  });
  assert.equal(cfg1.ok, false);
  assert.match(cfg1.reason, /ANTHROPIC_API_KEY/);

  // Flag set to "0" → still ANTHROPIC_API_KEY error path (key check runs first).
  const cfg2 = fixer.readEnv({
    GITHUB_TOKEN:         't',
    GITHUB_REPOSITORY:    'o/r',
    GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:      '1',
    GATETEST_AI_CI_FIXER: '0',
  });
  assert.equal(cfg2.ok, false);
  assert.match(cfg2.reason, /ANTHROPIC_API_KEY/);
});

// ── Branch-collision handling (Task 2) ─────────────────────────────────────
// When a previous AI fix-PR for the same workflow run still exists, rotate
// the branch name through ai-fix/<runId>-attempt-2 … -attempt-10 until a
// free slot is found. Cap at 10, then give up.

/**
 * Build a transport that returns the given status for the canonical branch
 * name and for each `-attempt-N` variant. Map keys are branch names; values
 * are HTTP statuses (200 = exists, 404 = free, anything else = treated as
 * exists per the spec).
 */
function branchTransport(statusByBranch) {
  return {
    request(opts, cb) {
      // path looks like /repos/o/r/branches/<branch> (URL-encoded)
      const m = /\/repos\/[^/]+\/[^/]+\/branches\/(.+)$/.exec(opts.path);
      const branch = m ? decodeURIComponent(m[1]) : '';
      const status = statusByBranch[branch] ?? 404;
      const body = status === 200
        ? { name: branch, commit: { sha: 'abc' } }
        : { message: status === 404 ? 'Branch not found' : 'error' };
      setImmediate(() => {
        const raw = JSON.stringify(body);
        const res = {
          statusCode: status,
          headers: { 'content-type': 'application/json' },
          on(event, fn) {
            if (event === 'data') fn(Buffer.from(raw));
            if (event === 'end')  fn();
          },
        };
        cb(res);
      });
      return { on() {}, write() {}, end() {}, destroy() {} };
    },
  };
}

test('findFreeBranchName: free branch on first try returns ai-fix/<runId>', async () => {
  const transport = branchTransport({}); // every branch 404 = free
  const result = await fixer.findFreeBranchName({
    token: 't', repo: 'o/r', baseRunId: '100', transport, apiBase: 'https://api.github.com',
  });
  assert.deepEqual(result, { branch: 'ai-fix/100', attemptNumber: 1 });
});

test('findFreeBranchName: canonical branch taken, attempt-2 free → ai-fix/<runId>-attempt-2', async () => {
  const transport = branchTransport({
    'ai-fix/200': 200,
  });
  const result = await fixer.findFreeBranchName({
    token: 't', repo: 'o/r', baseRunId: '200', transport, apiBase: 'https://api.github.com',
  });
  assert.deepEqual(result, { branch: 'ai-fix/200-attempt-2', attemptNumber: 2 });
});

test('findFreeBranchName: through attempt-9, free on attempt-10', async () => {
  const statusMap = { 'ai-fix/300': 200 };
  for (let n = 2; n <= 9; n++) {
    statusMap[`ai-fix/300-attempt-${n}`] = 200;
  }
  const transport = branchTransport(statusMap);
  const result = await fixer.findFreeBranchName({
    token: 't', repo: 'o/r', baseRunId: '300', transport, apiBase: 'https://api.github.com',
  });
  assert.deepEqual(result, { branch: 'ai-fix/300-attempt-10', attemptNumber: 10 });
});

test('findFreeBranchName: all 10 attempts taken → returns null', async () => {
  const statusMap = { 'ai-fix/400': 200 };
  for (let n = 2; n <= 10; n++) {
    statusMap[`ai-fix/400-attempt-${n}`] = 200;
  }
  const transport = branchTransport(statusMap);
  const result = await fixer.findFreeBranchName({
    token: 't', repo: 'o/r', baseRunId: '400', transport, apiBase: 'https://api.github.com',
  });
  assert.equal(result, null);
});

test('findFreeBranchName: API error on every check → returns null (every branch treated as exists)', async () => {
  // Every call returns 429 — per the spec, "any other status" is treated as
  // exists (safer to rotate than to clobber). After cycling through all 10
  // candidates, we return null.
  const transport = {
    request(opts, cb) {
      setImmediate(() => {
        const raw = JSON.stringify({ message: 'rate limited' });
        const res = {
          statusCode: 429,
          headers: { 'content-type': 'application/json' },
          on(event, fn) {
            if (event === 'data') fn(Buffer.from(raw));
            if (event === 'end')  fn();
          },
        };
        cb(res);
      });
      return { on() {}, write() {}, end() {}, destroy() {} };
    },
  };
  const result = await fixer.findFreeBranchName({
    token: 't', repo: 'o/r', baseRunId: '500', transport, apiBase: 'https://api.github.com',
  });
  assert.equal(result, null);
});

test('findFreeBranchName: transport that throws is treated as exists, eventually returns null', async () => {
  // A transport that throws synchronously simulates a hard network error
  // mid-call. branchExists must catch and treat as exists; findFreeBranchName
  // must walk through all 10 candidates without crashing and return null.
  const transport = {
    request() {
      throw new Error('network down');
    },
  };
  const result = await fixer.findFreeBranchName({
    token: 't', repo: 'o/r', baseRunId: '600', transport, apiBase: 'https://api.github.com',
  });
  assert.equal(result, null);
});

test('openFixPr: uses findFreeBranchName and rotates title when attempt > 1', async () => {
  const dir = makeTmpDir();
  try {
    // GitHub responses: canonical branch exists, -attempt-2 free, pulls 201.
    const transport = fakeTransport([
      { match: /\/branches\/ai-fix%2F700$/,           status: 200, body: { name: 'ai-fix/700' } },
      { match: /\/branches\/ai-fix%2F700-attempt-2$/, status: 404, body: { message: 'not found' } },
      { match: /\/pulls$/,                            status: 201, body: { number: 11, html_url: 'http://example/pr/11' } },
    ]);

    let createdPrPayload = null;
    const captureTransport = {
      request(opts, cb) {
        // Capture POST /pulls body so we can assert the title.
        if (opts.method === 'POST' && opts.path.endsWith('/pulls')) {
          // We need to capture writes to the request body.
          let bodyChunks = '';
          const reqShim = {
            on() {},
            write(chunk) { bodyChunks += chunk; },
            end() {
              try { createdPrPayload = JSON.parse(bodyChunks); } catch { /* error-ok — the fake transport keeps a non-JSON body raw; the assertion below reads it */ }
              setImmediate(() => {
                const raw = JSON.stringify({ number: 11, html_url: 'http://example/pr/11' });
                const res = {
                  statusCode: 201,
                  headers: { 'content-type': 'application/json' },
                  on(event, fn) {
                    if (event === 'data') fn(Buffer.from(raw));
                    if (event === 'end')  fn();
                  },
                };
                cb(res);
              });
            },
            destroy() {},
          };
          return reqShim;
        }
        // Branch checks fall through to fakeTransport-style routing.
        return transport.request(opts, cb);
      },
    };

    const gitCalls = [];
    const result = await fixer.openFixPr({
      token: 't', repo: 'o/r', runId: '700', apiBase: 'https://api.github.com',
      runUrl: 'http://example/run/700',
      logExcerpt: 'log',
      attempt: 1,
      model: 'claude-sonnet-5',
      baseRef: 'main',
      git: (args) => { gitCalls.push(args); return { ok: true, stdout: '', stderr: '' }; },
      transport: captureTransport,
    });
    assert.equal(result.status, 'pr-opened');
    assert.equal(result.httpStatus, 201);
    assert.equal(result.pr.number, 11);
    assert.ok(createdPrPayload, 'PR creation payload should have been captured');
    assert.match(createdPrPayload.title, /\(attempt 2\)/);
    assert.equal(createdPrPayload.head, 'ai-fix/700-attempt-2');
    // Verify git checkout used the rotated branch name.
    const checkoutCall = gitCalls.find((a) => a[0] === 'checkout');
    assert.ok(checkoutCall, 'expected git checkout');
    assert.equal(checkoutCall[checkoutCall.length - 1], 'ai-fix/700-attempt-2');
  } finally {
    cleanup(dir);
  }
});

test('openFixPr: returns all-branches-taken when every slot is occupied', async () => {
  // Build a transport that returns 200 for ai-fix/800 AND every
  // -attempt-N variant. findFreeBranchName will return null and
  // openFixPr should short-circuit before touching git.
  const statusMap = { 'ai-fix/800': 200 };
  for (let n = 2; n <= 10; n++) statusMap[`ai-fix/800-attempt-${n}`] = 200;
  const transport = branchTransport(statusMap);

  let gitCallCount = 0;
  const result = await fixer.openFixPr({
    token: 't', repo: 'o/r', runId: '800', apiBase: 'https://api.github.com',
    runUrl: 'http://example/run/800',
    logExcerpt: 'log',
    attempt: 1,
    model: 'claude-sonnet-5',
    baseRef: 'main',
    git: () => { gitCallCount += 1; return { ok: true, stdout: '', stderr: '' }; },
    transport,
  });
  assert.equal(result.status, 'all-branches-taken');
  assert.equal(gitCallCount, 0, 'should not invoke git when no free branch exists');
});

test('openFixPr: returns pr-failed when GitHub rejects the POST /pulls with non-201', async () => {
  // Regression: this used to fall through as { status: 'pr-opened', pr: <error> }
  // — the workflow reported success and the customer wondered where the PR was.
  // Now any non-201 surfaces as a structured pr-failed result so the orchestrator
  // can open a fallback issue with the real GitHub error attached.
  const transport = fakeTransport([
    { match: /\/branches\/ai-fix%2F900$/, status: 404, body: { message: 'not found' } },
    { match: /\/pulls$/,                  status: 422, body: { message: 'Validation Failed: A pull request already exists for o:ai-fix/900.' } },
  ]);
  const result = await fixer.openFixPr({
    token: 't', repo: 'o/r', runId: '900', apiBase: 'https://api.github.com',
    runUrl: 'http://example/run/900',
    logExcerpt: 'log',
    attempt: 1,
    model: 'claude-sonnet-5',
    baseRef: 'main',
    git: () => ({ ok: true, stdout: '', stderr: '' }),
    transport,
  });
  assert.equal(result.status, 'pr-failed');
  assert.equal(result.httpStatus, 422);
  assert.match(result.error, /already exists/);
});

test('openFixPr: returns push-failed with stderr when git push fails', async () => {
  // Surfaces the actual git push error (e.g. "Permission to o/r.git denied")
  // instead of pretending the PR opened.
  const transport = fakeTransport([
    { match: /\/branches\/ai-fix%2F901$/, status: 404, body: { message: 'not found' } },
  ]);
  const result = await fixer.openFixPr({
    token: 't', repo: 'o/r', runId: '901', apiBase: 'https://api.github.com',
    runUrl: 'http://example/run/901',
    logExcerpt: 'log',
    attempt: 1,
    model: 'claude-sonnet-5',
    baseRef: 'main',
    git: (args) => {
      if (args[0] === 'push') {
        return { ok: false, stdout: '', stderr: 'remote: Permission to o/r.git denied to bot' };
      }
      return { ok: true, stdout: '', stderr: '' };
    },
    transport,
  });
  assert.equal(result.status, 'push-failed');
  assert.match(result.error, /Permission to/);
});

test('runFixer routes PR-failed through to fallback issue with real GitHub error', async () => {
  // End-to-end: gate goes green, openFixPr fails with 422, the orchestrator
  // must open a fallback issue containing the GitHub error message rather
  // than silently report "pr-opened".
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'old content');
    const env = {
      ANTHROPIC_API_KEY: 'k',
      GITHUB_TOKEN:      't',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.com', WORKFLOW_RUN_ID:   '950',
      MAX_FIX_ATTEMPTS:  '1',
    };
    const logText = `Error: bug\n    at ${dir}/broken.js:1`;
    let issueBody = null;
    const transport = {
      request(opts, cb) {
        // Capture the issue creation POST body so we can assert it contains
        // the real GitHub error.
        if (opts.method === 'POST' && opts.path.endsWith('/issues')) {
          let bodyChunks = '';
          const reqShim = {
            on() {},
            write(chunk) { bodyChunks += chunk; },
            end() {
              try { issueBody = JSON.parse(bodyChunks); } catch { /* error-ok — the fake transport keeps a non-JSON body raw; the assertion below reads it */ }
              setImmediate(() => {
                const raw = JSON.stringify({ number: 99, html_url: 'http://example/issue/99' });
                const res = {
                  statusCode: 201,
                  headers: { 'content-type': 'application/json' },
                  on(event, fn) {
                    if (event === 'data') fn(Buffer.from(raw));
                    if (event === 'end')  fn();
                  },
                };
                cb(res);
              });
            },
            destroy() {},
          };
          return reqShim;
        }
        // Everything else: scripted responses.
        const responses = [
          { match: /\/actions\/runs\/950$/,        status: 200, body: { html_url: 'http://example/run/950', head_branch: 'main' } },
          { match: /\/actions\/runs\/950\/jobs/,   status: 200, body: { jobs: [{ id: 1, conclusion: 'failure' }] } },
          { match: /\/actions\/jobs\/1\/logs/,     status: 200, body: logText },
          { match: /\/branches\/ai-fix%2F950$/,    status: 404, body: { message: 'not found' } },
          { match: /\/pulls$/,                     status: 403, body: { message: 'Resource not accessible by integration' } },
        ];
        const r = responses.find((x) => x.match.test(opts.path));
        const payload = r || { status: 404, body: { message: 'unmatched: ' + opts.path }, headers: {} };
        setImmediate(() => {
          const raw = JSON.stringify(payload.body);
          const res = {
            statusCode: payload.status,
            headers: { 'content-type': 'application/json' },
            on(event, fn) {
              if (event === 'data') fn(Buffer.from(raw));
              if (event === 'end')  fn();
            },
          };
          cb(res);
        });
        return { on() {}, write() {}, end() {}, destroy() {} };
      },
    };

    const claudeResponse = `FILE: broken.js
PATCH:
new content
END_PATCH`;

    const result = await fixer.runFixer({
      env, repoRoot: dir, transport,
      callClaude: async () => claudeResponse,
      git:  () => ({ ok: true, stdout: '', stderr: '' }),
      gate: () => ({ ok: true, stdout: '', stderr: '' }),
    });
    assert.equal(result.status, 'gave-up');
    assert.ok(issueBody, 'fallback issue should have been opened');
    assert.match(issueBody.body, /HTTP 403/);
    assert.match(issueBody.body, /Resource not accessible by integration/);
  } finally {
    cleanup(dir);
  }
});

// ── MOVE 8 (2026-10-15): a green gate is not yet a fix ──────────────────────
// Red on the old fixer: it opened a PR the moment its gate went green — a
// patch that emptied the catch that threw shipped as a "repair" — and the PR
// body carried no output from the command it re-ran.

function capturingTransport(runId, logText) {
  const posted = { pr: null, issue: null };
  const scripted = [
    { match: new RegExp(`/actions/runs/${runId}$`),      status: 200, body: { html_url: `http://example/run/${runId}`, head_branch: 'main' } },
    { match: new RegExp(`/actions/runs/${runId}/jobs`),  status: 200, body: { jobs: [{ id: 1, conclusion: 'failure' }] } },
    { match: /\/actions\/jobs\/1\/logs/,                 status: 200, body: logText },
  ];
  const respond = (cb, status, body) => setImmediate(() => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    cb({ statusCode: status, headers: { 'content-type': 'application/json' }, on(ev, fn) { if (ev === 'data') fn(Buffer.from(raw)); if (ev === 'end') fn(); } });
  });
  const transport = {
    request(opts, cb) {
      if (opts.method === 'POST' && (opts.path.endsWith('/pulls') || opts.path.endsWith('/issues'))) {
        let chunks = '';
        return {
          on() {}, destroy() {},
          write(c) { chunks += c; },
          end() {
            const key = opts.path.endsWith('/pulls') ? 'pr' : 'issue';
            posted[key] = JSON.parse(chunks);
            respond(cb, 201, { number: 7, html_url: 'http://example/7' });
          },
        };
      }
      const hit = scripted.find((r) => r.match.test(opts.path));
      if (hit) respond(cb, hit.status, hit.body); else respond(cb, 404, { message: 'not found' });
      return { on() {}, write() {}, end() {}, destroy() {} };
    },
  };
  return { transport, posted };
}

// GITHUB_API_URL: readEnv is host-aware and runs disabled without a host (src/core/git-host-api.js).
const FIXER_ENV = (runId) => ({ ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', WORKFLOW_RUN_ID: runId, GITHUB_API_URL: 'https://api.github.com' });
const NO_DIAGNOSIS = async () => ({ rootCause: '', plan: '', confidence: 0, ok: false });

test('MOVE 8 — a patch that turns the gate green by emptying a catch is withheld: no PR, and the issue says why', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'load.js'), 'function load(p) {\n  return JSON.parse(read(p));\n}\n');
    const { transport, posted } = capturingTransport('801', `Error: bad json\n    at ${dir}/load.js:2`);
    const symptom = 'FILE: load.js\nPATCH:\nfunction load(p) {\n  try {\n    return JSON.parse(read(p));\n  } catch (e) {}\n}\nEND_PATCH';
    const gitCalls = [];
    const result = await fixer.runFixer({
      env: FIXER_ENV('801'), repoRoot: dir, transport, flywheel: null, diagnose: NO_DIAGNOSIS,
      callClaude: async () => symptom,
      git: (args) => { gitCalls.push(args); return { ok: true, stdout: '', stderr: '' }; },
      gate: () => ({ ok: true, stdout: 'GATE: PASSED', stderr: '' }),
    });
    assert.notEqual(result.status, 'pr-opened', 'a symptom patch never reaches a PR');
    assert.equal(posted.pr, null);
    assert.ok(gitCalls.some((a) => a[0] === 'checkout' && a[1] === '--'), 'the symptom patch is rolled back');
    assert.match(posted.issue.body, /Symptom patch withheld on attempt \d: load\.js: symptom patch: Empty catch block added/);
    assert.match(posted.issue.body, /attempt 1: 1 patch\(es\) proposed/, 'the withheld patch still counts as proposed');
  } finally {
    cleanup(dir);
  }
});

test('MOVE 8 — control: an honest patch opens the PR with the verdict and the before/after of the re-run command', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'load.js'), 'function load(p) {\n  return JSON.parse(read(p) + "}");\n}\n');
    const { transport, posted } = capturingTransport('802', `Error: bad json\n    at ${dir}/load.js:2`);
    const honest = 'FILE: load.js\nPATCH:\nfunction load(p) {\n  return JSON.parse(read(p));\n}\nEND_PATCH';
    let gateCalls = 0;
    const result = await fixer.runFixer({
      env: FIXER_ENV('802'), repoRoot: dir, transport, flywheel: null, diagnose: NO_DIAGNOSIS,
      callClaude: async () => honest,
      git: () => ({ ok: true, stdout: '', stderr: '' }),
      gate: () => (++gateCalls === 1
        ? { ok: false, stdout: `GATE: BLOCKED — 1 error in ${dir}/load.js`, stderr: '' }
        : { ok: true, stdout: 'GATE: PASSED', stderr: '' }),
    });
    assert.equal(result.status, 'pr-opened');
    assert.equal(gateCalls, 2, 'the same gate command ran before the patch and after it');
    const body = posted.pr.body;
    assert.match(body, /### Symptom-patch check[\s\S]*\| `load\.js` \| \+1 −\d \| ● clean \|/);
    assert.match(body, /\| GateTest quick suite \(local re-run\) \| failed \| passed \| ● failed before, passes after \|/);
    assert.match(body, /Command: `node bin\/gatetest\.js --suite quick`/);
    assert.match(body, /Before the fix:\n\n```\nGATE: BLOCKED — 1 error in <repo>\/load\.js\n```/, 'before output, local path scrubbed');
    assert.match(body, /After the fix:\n\n```\nGATE: PASSED\n```/);
  } finally {
    cleanup(dir);
  }
});

test('MOVE 8 — a re-run that was already green before the patch says it does not reproduce the CI failure', () => {
  const proof = require('../lib/ai-ci-fixer-proof');
  const out = proof.renderProofSections({
    fixProof: { lineCap: null, verdicts: [] },
    gateBefore: { ok: true, stdout: 'GATE: PASSED' },
    gateAfter: { ok: true, stdout: 'GATE: PASSED' },
  });
  assert.match(out, /◐ passed before and after — this run does not show the bug/);
  assert.match(out, /does not reproduce the CI failure/);
  assert.match(proof.renderProofSections({}), /◌ \*\*Not run\*\* — the fixer did not re-run a command/);
});
