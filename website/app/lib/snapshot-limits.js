'use strict';
// The snapshot reader's per-file cap, as a pure constant. One definition: repo-snapshot (node-only,
// spools to disk) and gate-verdict (imported by the client-side playground through free-suite) both
// read it here, so a browser bundle never reaches repo-snapshot -> snapshot-spool -> node:fs.
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024; // single-file cap (matches GitHub Contents API's 1 MB)

module.exports = { DEFAULT_MAX_FILE_BYTES };
