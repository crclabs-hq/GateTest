'use strict';
/**
 * Bitbucket Pipelines: bitbucket-pipelines.yml.
 *
 * New 2026-10-15 (the Fifty move 9 — the launch board's "Missing: a
 * Bitbucket pipe or pipelines template"). Bitbucket specifics, each from
 * its pipeline reference:
 *   - pull-request pipelines clone only the source branch, shallow; the
 *     step asks for full history and fetches the destination branch so
 *     `--diff` has a base (BITBUCKET_PR_DESTINATION_BRANCH);
 *   - test reports are read only from conventional directories such as
 *     `test-results/`, so an after-script (which runs even when the scan
 *     failed) copies the JUnit file there;
 *   - artifacts keep the whole report directory for download.
 */

const {
  NODE_MAJOR, INSTALL_DEPS, SCANS, REPORTS, DEFAULT_BRANCHES, header, fetchBaseLine, copyJunitLine,
} = require('./common');

const ID = 'bitbucket';
const DESTINATION = '$BITBUCKET_PR_DESTINATION_BRANCH';

/** One `- step:` block, indented for a pipeline's step list. */
function step({ name, scripts, fullClone = false, publishJunit = false }) {
  const pad = ' '.repeat(10);
  const lines = ['      - step:', `${pad}name: ${name}`];
  if (fullClone) lines.push(`${pad}clone:`, `${pad}  depth: full`);
  lines.push(`${pad}script:`, ...scripts.map((s) => `${pad}  - ${s}`));
  if (publishJunit) lines.push(`${pad}after-script:`, `${pad}  - ${copyJunitLine()}`);
  lines.push(`${pad}artifacts:`, `${pad}  - ${REPORTS.dir}/**`);
  return lines.join('\n');
}

const SECURITY = step({ name: 'GateTest - Security', scripts: [INSTALL_DEPS, SCANS.security] });

const PULL_REQUEST = [
  step({
    name: 'GateTest - Quick Suite',
    scripts: [INSTALL_DEPS, fetchBaseLine(DESTINATION), SCANS.pullRequest],
    fullClone: true,
    publishJunit: true,
  }),
  SECURITY,
].join('\n');

const DEFAULT_BRANCH = [
  step({ name: 'GateTest - Full Suite', scripts: [INSTALL_DEPS, SCANS.defaultBranch], publishJunit: true }),
  SECURITY,
  step({ name: 'GateTest - Performance', scripts: [INSTALL_DEPS, SCANS.performance] }),
].join('\n');

function render() {
  const branches = DEFAULT_BRANCHES.map((b) => `    ${b}:\n${DEFAULT_BRANCH}`).join('\n');
  return `${header(ID)}image: node:${NODE_MAJOR}

pipelines:
  pull-requests:
    '**':
${PULL_REQUEST}
  branches:
${branches}
`;
}

module.exports = { id: ID, label: 'Bitbucket Pipelines', path: 'bitbucket-pipelines.yml', render };
