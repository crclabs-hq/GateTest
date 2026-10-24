'use strict';
/**
 * Gluecron workflows: .gluecron/workflows/gatetest.yml.
 *
 * New 2026-10-15 (the Fifty move 9). GateTest's own merge gate runs on
 * Gluecron (.gluecron/workflows/ci.yml), and this file follows the runner
 * contract that gate has proven there:
 *   - `runs-on: self` and only `run:` steps — `uses:` steps do not run on
 *     a runner with its own checkout;
 *   - `timeout-minutes` on the job, else each step is capped at ten minutes;
 *   - step `if:` reads `github.event_name` and `always()` (Gluecron
 *     src/lib/workflow-runner.ts passes the run's event into the condition
 *     context; reland-5634 test covers step `if:` and `always()`);
 *   - a pull_request run exports GITHUB_BASE_REF when the base resolves
 *     (Gluecron workflow-pr-base-env test), which src/core/diff-base.js
 *     reads; the base is fetched only when the merge-base does not resolve.
 * Gluecron has no artifact store a workflow can upload to yet, so the last
 * step lists where the reports are instead of pretending to publish them.
 */

const { INSTALL_DEPS, SCANS, REPORTS, DEFAULT_BRANCHES, header, fetchBaseLine } = require('./common');

const ID = 'gluecron';
const BRANCHES = `[${DEFAULT_BRANCHES.join(', ')}]`;
const BASE = '${GITHUB_BASE_REF:-main}';
const LIST_REPORTS = `ls -l ${REPORTS.dir} 2> /dev/null || echo "GateTest wrote no reports in ${REPORTS.dir}"`;

function render() {
  return `${header(ID)}name: GateTest Quality Gate
on:
  push:
    branches: ${BRANCHES}
  pull_request:
    branches: ${BRANCHES}

jobs:
  gatetest:
    runs-on: self
    timeout-minutes: 30
    steps:
      - name: Install dependencies
        run: ${INSTALL_DEPS}

      - name: Base branch for the diff
        if: github.event_name == 'pull_request'
        run: ${fetchBaseLine(BASE)}

      - name: GateTest - Quick Suite
        if: github.event_name == 'pull_request'
        run: ${SCANS.pullRequest}

      - name: GateTest - Full Suite
        if: github.event_name == 'push'
        run: ${SCANS.defaultBranch}

      - name: GateTest - Security
        run: ${SCANS.security}

      - name: GateTest - Performance
        run: ${SCANS.performance}

      - name: Where the reports are
        if: always()
        run: ${LIST_REPORTS}
`;
}

module.exports = { id: ID, label: 'Gluecron', path: '.gluecron/workflows/gatetest.yml', render };
