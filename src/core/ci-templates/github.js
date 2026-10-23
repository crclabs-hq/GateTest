'use strict';
/**
 * GitHub Actions: .github/workflows/gatetest.yml.
 *
 * Changes from the pre-2026-10-15 generator, each one a defect in the file
 * customers were given:
 *   - `npx gatetest` → `npx -p @gatetest/cli gatetest` (wrong package);
 *   - the artifact listed `.gatetest/reports/gatetest-report.html`, which no
 *     reporter writes — it is `gatetest-report-latest.html` (report-files.js);
 *   - `dorny/test-reporter` creates a check run and needs `checks: write`,
 *     which the permissions block did not grant;
 *   - `setup-node`'s `cache: 'npm'` fails the job on a repository with no
 *     package-lock.json, so it is gone and INSTALL_DEPS decides instead.
 */

const { NODE_MAJOR, INSTALL_DEPS, SCANS, REPORTS, DEFAULT_BRANCHES, header } = require('./common');

const ID = 'github';
const BRANCHES = `[${DEFAULT_BRANCHES.join(', ')}]`;

const SETUP = `      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: '${NODE_MAJOR}'

      - name: Install dependencies
        run: ${INSTALL_DEPS}
`;

function render() {
  return `${header(ID)}name: GateTest Quality Gate
on:
  push:
    branches: ${BRANCHES}
  pull_request:
    branches: ${BRANCHES}

permissions:
  contents: read
  checks: write
  security-events: write

jobs:
  gatetest:
    name: Quality Gate
    runs-on: ubuntu-latest
    steps:
${SETUP}
      - name: GateTest - Quick Suite
        if: github.event_name == 'pull_request'
        run: ${SCANS.pullRequest}

      - name: GateTest - Full Suite
        if: github.event_name == 'push'
        run: ${SCANS.defaultBranch}

      - name: Upload SARIF to GitHub Security
        if: always()
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: ${REPORTS.sarif}
          category: gatetest

      - name: Upload reports
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: gatetest-results
          path: |
            ${REPORTS.junit}
            ${REPORTS.json}
            ${REPORTS.html}

      - name: Publish Test Results
        if: always()
        uses: dorny/test-reporter@v1
        with:
          name: GateTest Results
          path: ${REPORTS.junit}
          reporter: java-junit

  security-scan:
    name: Security Deep Scan
    runs-on: ubuntu-latest
    needs: gatetest
    steps:
${SETUP}
      - run: ${SCANS.security}

      - name: Upload Security SARIF
        if: always()
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: ${REPORTS.sarif}
          category: gatetest-security

  performance:
    name: Performance Budget
    runs-on: ubuntu-latest
    needs: gatetest
    steps:
${SETUP}
      - run: ${SCANS.performance}
`;
}

module.exports = { id: ID, label: 'GitHub Actions', path: '.github/workflows/gatetest.yml', render };
