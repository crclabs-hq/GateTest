'use strict';

// Holdout b (2026-11-25): ci-security:shell-injection judged 0 true / 12 false positives. The rule now reports a
// `github.event.*` expansion only when the field is on GitHub's list of attacker-controlled contexts
// (src/core/ci-attacker-contexts.js). Every FIRES row is a field an outsider fills; every QUIET row is a field
// an admin or the platform sets, or an expression that can only yield true/false.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CiSecurityModule = require('../src/modules/ci-security');
const { isAttackerControlledEventLeaf, normaliseContextExpr } = require('../src/core/ci-attacker-contexts');

async function injections(root, runLine) {
  const dir = path.join(root, '.github', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'w.yml'), ['name: x', 'permissions: { contents: read }', 'on: pull_request_target', 'jobs:', '  go:', '    runs-on: ubuntu-latest', '    steps:', '      - run: |', `          ${runLine}`, ''].join('\n'));
  const checks = [];
  await new CiSecurityModule().run({ addCheck(n, p) { checks.push({ n, p }); } }, { projectRoot: root });
  return checks.filter((c) => !c.p && c.n.startsWith('ci-security:shell-injection:')).length;
}

const FIRES = [
  'pull_request.title', 'pull_request.body', 'pull_request.head.ref', 'pull_request.head.label',
  'pull_request.head.repo.default_branch', 'pull_request.head.repo.description', 'pull_request.head.repo.homepage',
  'issue.title', 'issue.body', 'comment.body', 'review.body', 'review_comment.body', 'discussion.title', 'discussion.body',
  'pages[0].page_name', 'commits[0].message', 'commits[0].author.email', 'commits[0].author.name',
  'head_commit.message', 'head_commit.author.email', 'head_commit.author.name', 'head_commit.committer.name',
  'workflow_run.head_branch', 'workflow_run.head_commit.message', 'workflow_run.head_repository.description',
  'workflow_run.display_title', 'release.name', 'release.body', 'client_payload.cmd',
  // a fork's repository and owner names, the text an edit replaced, and the pull requests a workflow_run carries
  'pull_request.head.repo.full_name', 'pull_request.head.repo.name', 'pull_request.head.user.login',
  'changes.title.from', 'changes.body.from', 'workflow_run.pull_requests[0].head.ref', 'workflow_run.pull_requests[0].head.label',
  // bracket spellings of the same fields
  "pull_request['title']", "pull_request['head']['ref']", "issue['body']", "pull_request.head['label']",
  'pull_request["title"]', "comment['body']", "commits[0]['message']",
];
const QUIET = [
  'repository.name', 'repository.full_name', 'repository.owner.login', 'repository.default_branch',
  'repository.description', 'pull_request.number', 'pull_request.head.sha', 'pull_request.base.sha',
  'pull_request.base.ref', 'pull_request.user.login', 'sender.login', "repository['name']",
  'action', 'number', 'issue.number', 'comment.id',
];

describe('ci-security shell-injection: one allow-list of attacker-controlled contexts', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ciattack-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  for (const leaf of FIRES) {
    it(`FIRES: github.event.${leaf}`, async () => {
      assert.equal(await injections(tmp, `echo "\${{ github.event.${leaf} }}"`), 1);
      assert.equal(isAttackerControlledEventLeaf(normaliseContextExpr(leaf)), true);
    });
  }
  for (const leaf of QUIET) {
    it(`QUIET: github.event.${leaf}`, async () => {
      assert.equal(await injections(tmp, `echo "\${{ github.event.${leaf} }}"`), 0);
    });
  }
  it('QUIET: the real kubernetes-ingress line (build-artifacts.yml, repository.name as an argument)', async () => {
    assert.equal(await injections(tmp, 'echo "json=$(.github/scripts/binary-json.sh ${{ github.workspace }}/dist ${{ github.event.repository.name }} "nginx-ingress")" >> $GITHUB_OUTPUT'), 0);
  });
  it('FIRES: the quiet field beside a fireable one on the same line', async () => {
    assert.equal(await injections(tmp, 'echo "${{ github.event.repository.name }} ${{ github.event.issue.title }}"'), 1);
  });
  it('FIRES: the whole github context spelled with brackets', async () => {
    assert.equal(await injections(tmp, "echo \"${{ github['event']['pull_request']['title'] }}\""), 1);
  });
  it('FIRES: inside a function wrapper', async () => {
    assert.equal(await injections(tmp, 'echo "${{ format(\'{0}\', github.event.pull_request.title) }}"'), 1);
  });
});
