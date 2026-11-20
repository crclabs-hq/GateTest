/**
 * The job runner's own limits, defined once. `runJobs` stops waiting for a handler after HANDLER_MS and retries
 * the job while the first run may still be going (it is never cancelled), so a handler that makes outside calls
 * budgets its own worst case under this number (the dispute escalation does: finding-dispute-escalation.js).
 */
export const HANDLER_MS = 30_000;
