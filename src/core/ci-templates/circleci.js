'use strict';
/**
 * CircleCI: .circleci/config.yml.
 *
 * The pre-2026-10-15 file keyed a dependency cache on
 * `{{ checksum "package-lock.json" }}`, which assumes every repository has
 * one; INSTALL_DEPS now decides whether there is anything to install, and
 * the cache is left to the customer, who knows their lockfile.
 */

const { NODE_MAJOR, INSTALL_DEPS, SCANS, REPORTS, header } = require('./common');

const ID = 'circleci';

/** cimg/node publishes major.minor tags; 22.12 is a 22 LTS release. */
const IMAGE = `cimg/node:${NODE_MAJOR}.12`;

function render() {
  return `${header(ID)}version: 2.1

executors:
  node:
    docker:
      - image: ${IMAGE}
    working_directory: ~/project

jobs:
  gatetest:
    executor: node
    steps:
      - checkout
      - run:
          name: Install dependencies
          command: ${INSTALL_DEPS}
      - run:
          name: GateTest Quality Gate
          command: ${SCANS.defaultBranch}
      - store_test_results:
          path: ${REPORTS.dir}
      - store_artifacts:
          path: ${REPORTS.dir}
          destination: gatetest-reports

  security:
    executor: node
    steps:
      - checkout
      - run:
          name: Install dependencies
          command: ${INSTALL_DEPS}
      - run:
          name: Security Scan
          command: ${SCANS.security}

workflows:
  quality-pipeline:
    jobs:
      - gatetest
      - security:
          requires:
            - gatetest
`;
}

module.exports = { id: ID, label: 'CircleCI', path: '.circleci/config.yml', render };
