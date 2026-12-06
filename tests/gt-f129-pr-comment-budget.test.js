'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const budget = require('../lib/pr-comment-budget');
const publicComment = require('../lib/public-pr-comment');
const renderer = require('../src/core/pr-comment-renderer');
const action = require('../scripts/post-scan-summary-comment');

function makeNoisyFindings(actionableCount = 50, nitCount = 15, preExistingCount = 0) {
  const list = [];
  for (let i = 0; i < actionableCount; i += 1) {
    list.push({ id: `sec:rule-${i}`, ruleId: `sec:rule-${String(i).padStart(2, '0')}`, module: i < 10 ? 'secrets' : 'security', severity: i < 10 ? 'error' : 'warning', blocking: i < 10, file: `src/mod-${String(i).padStart(2, '0')}.js`, line: i + 1, message: `Actionable issue #${i}`, inDiff: true });
  }
  for (let i = 0; i < nitCount; i += 1) {
    list.push({ id: `style:nit-${i}`, ruleId: `style:nit-${i}`, module: 'lint', severity: 'info', blocking: false, file: `src/nit-${i}.js`, line: i + 1, message: `Style nit marker #${i}`, inDiff: true });
  }
  for (let i = 0; i < preExistingCount; i += 1) {
    list.push({ id: `old:pre-${i}`, ruleId: `old:pre-${i}`, module: 'security', severity: 'warning', blocking: false, file: `src/old-${i}.js`, line: i + 1, message: `Pre-existing issue #${i}`, inDiff: false });
  }
  return list;
}

function fakeHost() {
  const state = { comments: [], requests: [], nextId: 100 };
  state.fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const pathname = new URL(url).pathname;
    const payload = init.body ? JSON.parse(init.body) : null;
    state.requests.push({ method, pathname });
    if (method === 'GET' && /\/issues\/\d+\/comments$/.test(pathname)) return { status: 200, text: async () => JSON.stringify(state.comments) };
    if (method === 'POST' && /\/issues\/\d+\/comments$/.test(pathname)) {
      const c = { id: state.nextId++, body: payload.body, user: { type: 'Bot', login: 'gatetest[bot]' } };
      state.comments.push(c);
      return { status: 201, text: async () => JSON.stringify(c) };
    }
    if (method === 'PATCH' && /\/issues\/comments\/\d+$/.test(pathname)) {
      const c = state.comments.find((x) => x.id === Number(pathname.split('/').pop()));
      if (!c) return { status: 404, text: async () => 'null' };
      c.body = payload.body;
      return { status: 200, text: async () => JSON.stringify(c) };
    }
    return { status: 403, text: async () => '{}' };
  };
  state.prDescriptionEdits = () => state.requests.filter((r) => r.method === 'PATCH' && /\/pulls\/\d+$/.test(r.pathname));
  return state;
}

describe('GT-F.129 — canonical PR comment budget (lib/pr-comment-budget.js)', () => {
  it('enforces cap ceiling, strips style nits and pre-existing findings, and ranks blocking first', () => {
    assert.equal(budget.DEFAULT_MAX_COMMENT_ITEMS, 15);
    assert.equal(budget.MAX_COMMENT_ITEMS_CEILING, 20);
    assert.equal(budget.resolveCommentCap(999), 20);
    const res = budget.applyCommentBudget(makeNoisyFindings(50, 15, 5));
    assert.equal(res.cap, 15);
    assert.equal(res.listed.length, 15);
    assert.equal(res.totalActionable, 50);
    assert.equal(res.omittedCount, 35);
    assert.equal(res.styleNitsFiltered, 15);
    assert.equal(res.preExistingFiltered, 5);
    assert.equal(res.omittedSummary, '...and 35 more findings omitted (capped at 15)');
    assert.ok(res.listed.slice(0, 10).every((f) => f.blocking === true));
    assert.ok(res.listed.every((f) => !budget.isStyleNit(f)));
  });

  it('decides skip / update_clean / upsert and never edits the PR description', () => {
    const clean = budget.decideCommentAction({ actionableCount: 0, hasExistingStickyComment: false });
    assert.equal(clean.action, 'skip');
    assert.equal(clean.createIfMissing, false);
    assert.equal(clean.editsPrDescription, false);
    const stale = budget.decideCommentAction({ actionableCount: 0, hasExistingStickyComment: true });
    assert.equal(stale.action, 'update_clean');
    assert.equal(stale.editsPrDescription, false);
    const noisy = budget.decideCommentAction({ actionableCount: 3, hasExistingStickyComment: false });
    assert.equal(noisy.action, 'upsert');
    assert.equal(noisy.createIfMissing, true);
    assert.equal(noisy.editsPrDescription, false);
  });
});

describe('GT-F.129 — public PR comment surface (lib/public-pr-comment.js)', () => {
  it('stays quiet on clean or nit-only PRs and caps noisy PRs with omitted summary', () => {
    const cleanPlan = publicComment.planPublicComment({ findings: makeNoisyFindings(0, 10, 4), scopeKnown: true });
    assert.equal(cleanPlan.action, 'quiet');
    assert.equal(cleanPlan.decision.action, 'skip');
    assert.equal(cleanPlan.editsPrDescription, false);
    const stalePlan = publicComment.planPublicComment({ findings: [], scopeKnown: true, hasExistingStickyComment: true });
    assert.equal(stalePlan.decision.action, 'update_clean');
    assert.equal(stalePlan.editsPrDescription, false);
    const noisyPlan = publicComment.planPublicComment({ findings: makeNoisyFindings(50, 15, 3), scopeKnown: true });
    assert.equal(noisyPlan.action, 'post');
    assert.equal(noisyPlan.findings.length, 15);
    assert.equal(noisyPlan.totalFindings, 50);
    assert.equal(noisyPlan.omittedCount, 35);
    assert.equal(noisyPlan.styleNitsFiltered, 15);
    assert.equal(noisyPlan.omittedSummary, '...and 35 more findings omitted (capped at 15)');
    assert.equal(noisyPlan.editsPrDescription, false);
  });
});

describe('GT-F.129 — renderer / App / bridge surface (src/core/pr-comment-renderer.js)', () => {
  it('is silent when clean, updates stale sticky comment, and caps noisy PRs without style nits', () => {
    const clean = renderer.shouldPostComment({ verdict: 'PASSED', findings: makeNoisyFindings(0, 8, 2), notCheckedModules: [] });
    assert.equal(clean.action, 'skip');
    assert.equal(clean.editsPrDescription, false);
    const stale = renderer.shouldPostComment({ verdict: 'PASSED', findings: [], notCheckedModules: [] }, { hasExistingStickyComment: true });
    assert.equal(stale.action, 'update_clean');
    assert.equal(stale.editsPrDescription, false);
    const noisyScan = { findings: makeNoisyFindings(50, 15), notCheckedModules: [] };
    assert.equal(renderer.shouldPostComment(noisyScan).action, 'upsert');
    assert.equal(renderer.shouldPostComment(noisyScan).editsPrDescription, false);
    const md = renderer.renderMarkdownSummary(noisyScan);
    assert.equal(md.split('\n').filter((l) => /^\| `src\//.test(l)).length, 15);
    assert.equal(md.includes('Style nit marker'), false);
    assert.ok(md.includes('...and 35 more findings omitted (capped at 15)'));
  });
});

describe('GT-F.129 — Action surface (scripts/post-scan-summary-comment.js)', () => {
  async function runAction(findings, host, { privateRepo = false, silentWhenClean = false } = {}) {
    const dir = makeTempDir('gt-f129-action-');
    fs.mkdirSync(path.join(dir, '.gatetest', 'reports'), { recursive: true });
    const blockingErrors = findings.filter((f) => f.blocking === true).length;
    const report = {
      gatetest: { gateStatus: blockingErrors > 0 ? 'BLOCKED' : 'PASSED' },
      summary: { modules: { total: 5, passed: blockingErrors > 0 ? 4 : 5 }, checks: { errors: blockingErrors, warnings: findings.length - blockingErrors, blockingErrors }, enforcing: true },
      provenance: { scope: { diffOnly: true, baseline: null } },
      findings,
    };
    fs.writeFileSync(path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json'), JSON.stringify(report));
    const eventPath = path.join(dir, 'event.json');
    fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 }, repository: { private: privateRepo } }));
    return action.main([], {
      cwd: dir, fetchImpl: host.fetchImpl,
      env: {
        GITHUB_EVENT_NAME: 'pull_request', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'acme/app',
        GITHUB_EVENT_PATH: eventPath, GITHUB_WORKSPACE: dir,
        GITHUB_API_URL: 'https://api.github.com', GITHUB_SERVER_URL: 'https://github.com',
        ...(silentWhenClean ? { GATETEST_SILENT_WHEN_CLEAN: '1' } : {}),
      },
    });
  }

  it('clean PR posts nothing; noisy PR posts one capped comment; follow-up clean PR updates sticky in place', async () => {
    const cleanHost = fakeHost();
    assert.equal((await runAction(makeNoisyFindings(0, 12), cleanHost)).posted, false);
    assert.equal(cleanHost.comments.length, 0);
    assert.equal(cleanHost.prDescriptionEdits().length, 0);
    const host = fakeHost();
    assert.equal((await runAction(makeNoisyFindings(50, 15), host, { privateRepo: true, silentWhenClean: true })).posted, true);
    assert.equal(host.comments.length, 1);
    assert.equal(host.comments[0].body.split('\n').filter((l) => /^- [■◆◐○] /.test(l)).length, 15);
    assert.equal(host.comments[0].body.includes('Style nit marker'), false);
    assert.ok(host.comments[0].body.includes('...and 35 more findings omitted (capped at 15)'));
    assert.equal(host.prDescriptionEdits().length, 0);
    assert.equal((await runAction([], host, { privateRepo: true, silentWhenClean: true })).posted, true);
    assert.equal(host.comments.length, 1);
    assert.match(host.comments[0].body, /no new findings in this change/);
    assert.equal(host.prDescriptionEdits().length, 0);
  });
});
