'use strict';

// ADR-034: the engine's default standing mode is report-first (only a proven rule blocks). A test file
// that pins "this finding BLOCKS the gate" (a planted secret is BLOCKED, an eval fails the run, an
// override un-blocks it) asserts the behaviour of `strict` mode, the mode where every error-severity
// finding blocks, so it says so: `require('./helpers/standing-strict')` as its first line. The default is
// pinned by tests/report-first-standing.test.js, which clears this variable per case.
// Set before anything is loaded, so spawned children (the CLI, the hooks) inherit it.
process.env.GATETEST_STANDING_MODE = 'strict';
