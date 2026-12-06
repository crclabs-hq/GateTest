'use strict';

/**
 * GT-F.300 + GT-F.301 (Bundle B-Fix): route-level integration control pairs
 * exercising the shipped POST /api/scan/fix handler end-to-end with real
 * hosted-recipe-lookup, fix-recipe-recorder, fix-recipe-store, fix-stored-binding,
 * fix-path-screening, and fix-security-regression modules (doubles at network/DB edge only).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const { loadRoute, installTsRequire } = require('./helpers/route-harness');
const ledger = require('./helpers/schema-ledger');

installTsRequire();
const W = require('../website/app/lib/paid-fix-worklist.js');
const { buildOwnerScopedModule } = require('../website/app/lib/hosted-recipe-lookup.js');
const { recordSuccessfulFixes } = require('../website/app/lib/fix-recipe-store.js');

const REPO_URL = 'https://github.com/acme/widgets';
const MCP_KEY_A = `gtmcp_${'a'.repeat(64)}`;
const MCP_KEY_B = `gtmcp_${'b'.repeat(64)}`;
const PAT = `ghp_${'p'.repeat(36)}`;
const FILE_PATH = 'src/session.js';
const ORIG_SRC = 'const cookieOpts = { httpOnly: false, secure: true };\nmodule.exports = cookieOpts;\n';
const FIXED_SRC = 'const cookieOpts = { httpOnly: true, secure: true };\nmodule.exports = cookieOpts;\n';
const POISON_SRC = 'const cookieOpts = { httpOnly: true, secure: true };\neval(globalThis.untrustedInput);\nmodule.exports = cookieOpts;\n';
const ISSUE_TEXT = 'httpOnly: false (js-httponly-false)';
const MODULES = [{
  name: 'security', status: 'failed', details: [],
  findings: [{ rule: 'js-httponly-false', severity: 'error', message: ISSUE_TEXT, file: FILE_PATH, line: 1 }],
}];
const FINDING_ID = W.findingIdOf('security', FILE_PATH, 1, ISSUE_TEXT);

let state; let calls; let recipeRows; let restore; let savedEnv;

function createInMemorySql() {
  let nextId = 1;
  return async (strings, ...values) => {
    const query = strings.join('?').replace(/\s+/g, ' ').trim();
    if (query.startsWith('SELECT repo_url, status, results FROM scans')) {
      return [{ repo_url: REPO_URL, status: 'completed', results: MODULES }];
    }
    if (/INSERT INTO fix_recipes/i.test(query)) {
      calls.recipeInserts += 1;
      if (state.recordThrows) throw new Error('write failed postgres://admin:SuperSecretDb99@db.internal:5432/gt');
      const [mod, findingType, ext, beforeHash, beforeSnippet, afterSnippet, conf, delta] = values;
      const key = `${mod}\0${findingType}\0${ext}\0${beforeHash}`;
      const existing = recipeRows.get(key);
      if (existing) {
        existing.usage_count += 1;
        existing.confidence = Math.min(0.95, existing.confidence + 0.05 + (delta || 0));
      } else {
        recipeRows.set(key, {
          id: nextId++, module: mod, finding_type: findingType, file_extension: ext,
          before_hash: beforeHash, before_snippet: beforeSnippet, after_snippet: afterSnippet,
          usage_count: 1, confidence: conf,
        });
      }
      return [];
    }
    if (/SELECT before_snippet, after_snippet/i.test(query)) {
      calls.recipeLookups += 1;
      if (state.lookupThrows) throw new Error('read failed postgres://admin:SuperSecretDb99@db.internal:5432/gt');
      const [mod, findingType, ext, minConf] = values;
      return [...recipeRows.values()]
        .filter((r) => r.module === mod && r.finding_type === findingType && r.file_extension === ext && r.confidence >= minConf)
        .sort((a, b) => (b.confidence - a.confidence) || (b.usage_count - a.usage_count))
        .slice(0, 5);
    }
    return [];
  };
}

async function seedRecipe(ownerId, afterContent, moduleHint = 'security') {
  const sql = createInMemorySql();
  const scoped = buildOwnerScopedModule(ownerId, moduleHint);
  for (let i = 0; i < 4; i += 1) {
    await recordSuccessfulFixes(sql, [{ file: FILE_PATH, original: ORIG_SRC, fixed: afterContent, issues: [ISSUE_TEXT] }], scoped);
  }
  calls.recipeInserts = 0;
}

function installDoubles() {
  const realLoad = Module._load;
  const sql = createInMemorySql();
  const git = {
    resolveBaseBranchSha: async () => ({ defaultBranch: 'main', sha: 'deadbeef1234' }),
    createBranch: async () => ({ status: 201, data: { ref: 'refs/heads/fix' } }),
    fetchFileSha: async () => 'sha-orig',
    fetchTree: async () => ({ paths: [FILE_PATH], truncated: false }),
    readBlob: async () => ({ state: 'ok', content: ORIG_SRC, status: 200 }),
    upsertFile: async (_o, _r, filePath, content) => { calls.commits.push({ filePath, content }); return { status: 200, data: {} }; },
    openPullRequest: async () => ({ status: 201, data: { number: 77, html_url: 'https://github.com/acme/widgets/pull/77' } }),
    upsertPrComment: async () => ({ ok: true, action: 'created' }),
    describeCommentUpsert: () => 'created',
    FIX_REPORT_MARKER: '<!-- gatetest-fix-report -->',
    resolveRepoAuth: async () => ({ token: PAT, source: 'env', error: null }),
    withoutServerCredential: (_h, _s, fn) => fn(),
  };
  Module._load = function load(request, ...rest) {
    if (/(^|\/)db$/.test(request)) return { getDb: () => sql };
    if (/gluecron-client$/.test(request)) return git; // retired-ok: compatibility filename website/app/lib/gluecron-client.ts
    if (/admin-auth-origin$/.test(request)) return { isAdminRequestSameOriginAsync: async () => false };
    if (/db-rate-limit$/.test(request)) return { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) };
    if (/mcp-subscription-store$/.test(request)) {
      return {
        findByApiKey: async (_sql, key) => {
          if (key === MCP_KEY_A) return { status: 'active', stripeSubscriptionId: 'sub_owner_a', customerEmail: 'a@acme.test' };
          if (key === MCP_KEY_B) return { status: 'active', stripeSubscriptionId: 'sub_owner_b', customerEmail: 'b@other.test' };
          return null;
        },
      };
    }
    return realLoad.call(this, request, ...rest);
  };
  return () => { Module._load = realLoad; };
}

function loadFixPost() {
  return loadRoute('website/app/api/scan/fix/route.ts', {
    '@/app/lib/fix-workspace-hydrator': {
      hydrateFixWorkspace: async () => ({
        fileContents: [{ path: FILE_PATH, content: ORIG_SRC }],
        findingsByModule: { security: [ISSUE_TEXT] },
        hydratedFiles: true, hydratedFindings: true, reason: 'ok',
      }),
    },
    '@/app/lib/scan-modules': { runTier: async () => [{ name: 'security', status: 'passed', details: [] }] },
    '@/app/lib/test-generator': {
      generateTestsForFixes: async () => ({ tests: [], skipped: [], summary: 'skipped in test' }),
    },
    '@/app/lib/audit-log-store': { recordEventIfConfigured: async () => {} },
    '@/app/lib/usage-ledger': {
      recordUsageIfConfigured: async () => {},
      resolveAccountKey: () => 'acct-test',
      modelTierFor: () => 'sonnet',
    },
    '@/app/lib/server-spend-guard': {
      isAutomaticFixCaller: () => false,
      withPaidRun: async (_paid, fn) => fn(),
      bookFixSpend: async () => ({ recorded: true }),
    },
  }).POST;
}

const makeReq = (body, key = MCP_KEY_A) => ({
  json: async () => body,
  headers: new Headers({ Authorization: `Bearer ${key}` }),
  url: 'http://localhost/api/scan/fix',
});

beforeEach(() => {
  savedEnv = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, DATABASE_URL: process.env.DATABASE_URL };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-fake-never-sent-0123456789';
  process.env.DATABASE_URL = 'postgres://stub.invalid/none';
  ledger.at(3);
  recipeRows = new Map();
  calls = { anthropic: [], commits: [], recipeLookups: 0, recipeInserts: 0 };
  state = { aiReply: FIXED_SRC, lookupThrows: false, recordThrows: false };
  const realFetch = global.fetch;
  global.fetch = async (url, o = {}) => {
    const u = String(url);
    if (u === 'https://api.github.com/repos/acme/widgets') return new Response('{}', { status: 200 });
    if (/anthropic|messages/i.test(u)) {
      calls.anthropic.push({ url: u, body: String(o.body || '') });
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: state.aiReply }],
        usage: { input_tokens: 120, output_tokens: 40 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  const unload = installDoubles();
  restore = () => { unload(); global.fetch = realFetch; };
});

afterEach(() => {
  restore();
  ledger.reset();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('Bundle B-Fix (GT-F.300 + GT-F.301): /api/scan/fix recipe flywheel control pairs', () => {
  it('POSITIVE CONTROL: matching owner-scoped recipe resolves at $0 LLM cost without calling model and passes security screen', async () => {
    await seedRecipe('mcp:sub_owner_a', FIXED_SRC);
    const POST = loadFixPost();
    const res = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_A));
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.status, 'pr_created');
    assert.equal(calls.anthropic.length, 0, 'model must NOT be called on a clean recipe hit');
    assert.equal(body.recipes.hits, 1);
    assert.equal(body.recipes.aiCallsSaved, 1);
    assert.equal(body.recipes.rejected, 0);
    assert.equal(body.recipes.lookupNotChecked, 0);
    assert.match(body.attemptHistory[FILE_PATH].summary, /^recipe:.*without an AI call/);
    assert.equal(calls.commits[0].content, FIXED_SRC);
  });

  it('NEGATIVE CONTROL (cross-tenant): another owner never receives owner A recipe and falls through to model', async () => {
    await seedRecipe('mcp:sub_owner_a', FIXED_SRC);
    const POST = loadFixPost();
    const res = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_B));
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.status, 'pr_created');
    assert.equal(body.recipes.hits, 0);
    assert.equal(body.recipes.aiCallsSaved, 0);
    assert.ok(calls.anthropic.length >= 1, 'different owner must fall through to AI');
  });

  it('NEGATIVE CONTROL (security regression screen): poisoned recipe is rejected and falls back cleanly to model', async () => {
    await seedRecipe('mcp:sub_owner_a', POISON_SRC);
    const POST = loadFixPost();
    const res = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_A));
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.status, 'pr_created');
    assert.equal(body.recipes.hits, 0);
    assert.equal(body.recipes.rejected, 1, 'poisoned recipe must be rejected by security regression screen');
    assert.ok(calls.anthropic.length >= 1, 'rejected recipe must fall back cleanly to AI');
    assert.equal(calls.commits[0].content, FIXED_SRC, 'only clean AI fix may be committed');
  });

  it('NEGATIVE CONTROL (DB/store faults): lookup error and recorder error degrade honestly without crashing or leaking creds', async () => {
    const POST = loadFixPost();
    state.lookupThrows = true;
    const resLookupErr = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_A));
    const body1 = await resLookupErr.json();
    assert.equal(resLookupErr.status, 200);
    assert.equal(body1.status, 'pr_created');
    assert.equal(body1.recipes.hits, 0);
    assert.equal(body1.recipes.lookupNotChecked, 1);
    assert.ok(calls.anthropic.length >= 1);
    assert.doesNotMatch(JSON.stringify(body1), /SuperSecretDb99/);

    state.lookupThrows = false;
    state.recordThrows = true;
    const resRecordErr = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_A));
    const body2 = await resRecordErr.json();
    assert.equal(resRecordErr.status, 200);
    assert.equal(body2.status, 'pr_created');
    assert.equal(body2.recipes.recorded, 0);
    assert.equal(body2.recipes.recorderStatus, 'not_checked');
    assert.doesNotMatch(JSON.stringify(body2), /SuperSecretDb99/);
  });

  it('POSITIVE + NEGATIVE RECORDING CONTROLS: verified AI fix records reusable owner-scoped recipe; blocked fix records nothing', async () => {
    const POST = loadFixPost();
    // Negative: AI fix introducing security regression is withheld and NEVER recorded.
    state.aiReply = POISON_SRC;
    const blockedRes = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_A));
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.status, 'withheld_by_output_check');
    assert.equal(calls.recipeInserts, 0, 'blocked/withheld fix must NEVER record a recipe');
    assert.equal(recipeRows.size, 0);

    // Positive: verified clean AI fix records owner-scoped recipe; once promoted (>=0.65), next call hits at $0 AI cost.
    state.aiReply = FIXED_SRC;
    const okRes = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_A));
    const okBody = await okRes.json();
    assert.equal(okRes.status, 200);
    assert.equal(okBody.status, 'pr_created');
    assert.equal(okBody.recipes.recorded, 1);
    assert.equal(okBody.recipes.recorderStatus, 'recorded');
    assert.equal(recipeRows.size, 1);
    const stored = [...recipeRows.values()][0];
    assert.equal(stored.module, buildOwnerScopedModule('mcp:sub_owner_a', 'security'));
    stored.confidence = 0.7;

    calls.anthropic.length = 0;
    const replayRes = await POST(makeReq({ repoUrl: REPO_URL, scanId: 'scan_1', findingIds: [FINDING_ID], customerPat: PAT }, MCP_KEY_A));
    const replayBody = await replayRes.json();
    assert.equal(replayRes.status, 200);
    assert.equal(replayBody.status, 'pr_created');
    assert.equal(calls.anthropic.length, 0, 'flywheel round-trip must replay recorded recipe with 0 AI calls');
    assert.equal(replayBody.recipes.hits, 1);
    assert.equal(replayBody.recipes.aiCallsSaved, 1);
  });
});
