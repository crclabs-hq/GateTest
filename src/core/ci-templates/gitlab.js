'use strict';
/**
 * GitLab CI: .gitlab-ci.yml.
 *
 * A merge request runs the quick suite over its diff. GitLab clones
 * shallow (GIT_DEPTH 20 by default) and fetches only the source branch, so
 * the job asks for full history and fetches the target branch before the
 * scan — otherwise `--diff` has no base to diff against.
 */

const { NODE_MAJOR, INSTALL_DEPS, SCANS, REPORTS, DEFAULT_BRANCHES, header, fetchBaseLine } = require('./common');

const ID = 'gitlab';
const TARGET = '$CI_MERGE_REQUEST_TARGET_BRANCH_NAME';
const ON_DEFAULT_BRANCH = DEFAULT_BRANCHES.map((b) => `$CI_COMMIT_BRANCH == "${b}"`).join(' || ');

const ARTIFACTS = `  artifacts:
    when: always
    reports:
      junit: ${REPORTS.junit}
    paths:
      - ${REPORTS.dir}/
`;

function render() {
  return `${header(ID)}stages:
  - quality
  - security
  - performance

default:
  image: node:${NODE_MAJOR}

gatetest:quick:
  stage: quality
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  variables:
    GIT_DEPTH: "0"
  script:
    - ${INSTALL_DEPS}
    - ${fetchBaseLine(TARGET)}
    - ${SCANS.pullRequest}
${ARTIFACTS}
gatetest:full:
  stage: quality
  rules:
    - if: '${ON_DEFAULT_BRANCH}'
  script:
    - ${INSTALL_DEPS}
    - ${SCANS.defaultBranch}
${ARTIFACTS}
gatetest:security:
  stage: security
  script:
    - ${INSTALL_DEPS}
    - ${SCANS.security}
  allow_failure: false

gatetest:performance:
  stage: performance
  script:
    - ${INSTALL_DEPS}
    - ${SCANS.performance}
`;
}

module.exports = { id: ID, label: 'GitLab CI', path: '.gitlab-ci.yml', render };
