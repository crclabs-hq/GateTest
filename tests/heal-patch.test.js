// =============================================================================
// STRICT PATCH APPLIER + SHARED DIAGNOSIS MODULE — lib/heal/unified-diff.js,
// lib/heal/diagnose.js (KI #119 rung a)
// =============================================================================
// The surgeon commits only what applies exactly. Control pairs: a valid
// hunk applies (at its stated line, and relocated when the file shifted);
// a hunk whose context differs is refused; a patch for another path is
// refused; an ambiguous match is refused. The diagnosis module is pure:
// fetch is injected and counted, the reply is parsed three-state, and a
// refused call is `ok: false` — never a "Diagnosis unavailable" verdict.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { applyUnifiedDiff, parseUnifiedDiff } = require('../website/app/lib/heal/unified-diff');
const diagnose = require('../website/app/lib/heal/diagnose');
const { CHEAP_MODEL } = require('../website/app/lib/engine-models');
const { allowServerSpend } = require('./helpers/server-ceiling');

const PATH = 'website/app/lib/example.js';
const FILE = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n') + '\n';

function patchFor(p, hunk) {
  return [`--- a/${p}`, `+++ b/${p}`, ...hunk].join('\n');
}

describe('applyUnifiedDiff — applies exactly or refuses with the reason', () => {
  it('applies a valid hunk at its stated line', () => {
    const out = applyUnifiedDiff(FILE, patchFor(PATH, ['@@ -2,3 +2,3 @@', ' b', '-c', '+C', ' d']), { path: PATH });
    assert.equal(out.ok, true);
    assert.equal(out.content, 'a\nb\nC\nd\ne\nf\n');
    assert.equal(out.hunks, 1);
  });

  it('relocates a hunk whose line number is stale when the context matches exactly once', () => {
    const out = applyUnifiedDiff(FILE, patchFor(PATH, ['@@ -5,3 +5,3 @@', ' b', '-c', '+C', ' d']), { path: PATH });
    assert.equal(out.ok, true);
    assert.equal(out.content, 'a\nb\nC\nd\ne\nf\n');
  });

  it('applies two hunks, insertions and deletions, keeping the trailing newline', () => {
    const patch = patchFor(PATH, ['@@ -1,2 +1,3 @@', ' a', '+a2', ' b', '@@ -5,2 +6,1 @@', ' e', '-f']);
    const out = applyUnifiedDiff(FILE, patch, { path: PATH });
    assert.equal(out.ok, true);
    assert.equal(out.content, 'a\na2\nb\nc\nd\ne\n');
    assert.equal(out.hunks, 2);
  });

  it('refuses a hunk whose context does not match — no fuzz', () => {
    const out = applyUnifiedDiff(FILE, patchFor(PATH, ['@@ -2,3 +2,3 @@', ' b', '-x', '+C', ' d']), { path: PATH });
    assert.equal(out.ok, false);
    assert.match(out.reason, /hunk 1: context does not match/);
  });

  it('refuses a hunk that would match in more than one place', () => {
    const twice = 'a\nz\na\nz\n';
    const out = applyUnifiedDiff(twice, patchFor(PATH, ['@@ -9,1 +9,1 @@', '-z', '+y']), { path: PATH });
    assert.equal(out.ok, false);
    assert.match(out.reason, /more than one place/);
  });

  it('refuses a hunk with no context lines — a blind insertion at a stated line is not a verified patch (review H2)', () => {
    const out = applyUnifiedDiff(FILE, patchFor(PATH, ['@@ -2,0 +3,1 @@', '+inserted']), { path: PATH });
    assert.equal(out.ok, false);
    assert.match(out.reason, /hunk 1: no context lines/);
    // control: the same insertion with one context line applies
    const ok = applyUnifiedDiff(FILE, patchFor(PATH, ['@@ -2,1 +2,2 @@', ' b', '+inserted']), { path: PATH });
    assert.equal(ok.ok, true);
    assert.equal(ok.content, 'a\nb\ninserted\nc\nd\ne\nf\n');
  });

  it('refuses a deletion (+++ /dev/null) — the surgeon proposes edits only (review H2)', () => {
    const out = applyUnifiedDiff(FILE, [`--- a/${PATH}`, '+++ /dev/null', '@@ -1,6 +0,0 @@', '-a', '-b', '-c', '-d', '-e', '-f'].join('\n'), { path: PATH });
    assert.equal(out.ok, false);
    assert.match(out.reason, /deletes the file/);
  });

  it('refuses a patch for a different path', () => {
    const out = applyUnifiedDiff(FILE, patchFor('website/app/lib/other.js', ['@@ -2,1 +2,1 @@', '-b', '+B']), { path: PATH });
    assert.equal(out.ok, false);
    assert.match(out.reason, /targets website\/app\/lib\/other\.js, not website\/app\/lib\/example\.js/);
  });

  it('refuses text that is not a unified diff (a prose "patch" from the model)', () => {
    const out = applyUnifiedDiff(FILE, 'Replace user.id with user?.id on line 3.', { path: PATH });
    assert.equal(out.ok, false);
    assert.match(out.reason, /no ---\/\+\+\+ file header/);
    assert.equal(parseUnifiedDiff('--- a/x\n+++ b/x\n').ok, false);
  });

  it('does not touch the original string on refusal (pure)', () => {
    const before = FILE;
    applyUnifiedDiff(FILE, patchFor(PATH, ['@@ -2,1 +2,1 @@', '-nope', '+B']), { path: PATH });
    assert.equal(FILE, before);
  });
});

describe('diagnoseWithClaude — pure, counted, three-state', () => {
  let restoreCeiling;
  beforeEach(() => { restoreCeiling = allowServerSpend(); }); // D-C: a blank ceiling is not checked
  afterEach(() => restoreCeiling());
  const target = {
    errorType: 'TypeError', message: 'x', culprit: 'c', file: PATH, lineno: 3, functionName: 'f', frames: [],
    issueUrl: '', issueTitle: '', repoName: null, sentryIssueId: 's1',
  };

  it('with no API key it calls nothing and says so', async () => {
    let calls = 0;
    const out = await diagnose.diagnoseWithClaude(target, { fetch: async () => { calls += 1; }, env: {} });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'ANTHROPIC_API_KEY not set');
    assert.equal(calls, 0);
    assert.equal(out.inputTokens, 0);
  });

  it('sends ONE request with CHEAP_MODEL and parses the three fields and the usage', async () => {
    const seen = [];
    const fetch = async (url, init) => {
      seen.push({ url, init });
      return {
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'DIAGNOSIS: root cause.\nPATCH:\n```diff\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+b\n```\nCONFIDENCE: medium' }],
          usage: { input_tokens: 12, output_tokens: 34 },
        }),
      };
    };
    const out = await diagnose.diagnoseWithClaude(target, { fetch, env: { ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key' } }); // gluecron:allow-secret
    assert.equal(seen.length, 1);
    const body = JSON.parse(seen[0].init.body);
    assert.equal(body.model, CHEAP_MODEL);
    assert.equal(seen[0].init.headers['x-api-key'], 'sk-ant-fixture-not-a-key'); // gluecron:allow-secret
    assert.equal(out.ok, true);
    assert.equal(out.diagnosis, 'root cause.');
    assert.equal(out.patch, '--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+b');
    assert.equal(out.confidence, 'MEDIUM');
    assert.equal(out.inputTokens, 12);
    assert.equal(out.outputTokens, 34);
    assert.equal(out.model, CHEAP_MODEL);
  });

  it('a refused call is ok: false with the HTTP status — never a fake diagnosis', async () => {
    const out = await diagnose.diagnoseWithClaude(target, {
      fetch: async () => ({ ok: false, status: 529, json: async () => ({}) }),
      env: { ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key' }, // gluecron:allow-secret
    });
    assert.equal(out.ok, false);
    assert.match(out.reason, /HTTP 529/);
    assert.ok(!('diagnosis' in out));
  });

  it('the prompt asks for a unified diff against the fetched source, with the excerpt and its line range', () => {
    const excerpt = diagnose.sourceExcerpt('l1\nl2\nl3\nl4\nl5', 3, 1);
    assert.deepEqual(excerpt, { startLine: 2, endLine: 4, text: 'l2\nl3\nl4' });
    const prompt = diagnose.buildPrompt(target, { path: PATH, excerpt });
    assert.match(prompt, new RegExp(`--- a/${PATH.replace(/\//g, '\\/')}`));
    assert.match(prompt, /lines 2-4 of the file/);
    assert.match(prompt, /l2\nl3\nl4/);
    const bare = diagnose.buildPrompt(target, null);
    assert.doesNotMatch(bare, /--- a\//);
    assert.match(bare, /minimal code fix or precise description/);
  });
});
