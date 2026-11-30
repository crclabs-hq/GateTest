'use strict';

/** The probe catalogue, in report order. A probe is `{ id, area, run(ctx) }`; add one here and nowhere else. */
const PROBES = Object.freeze([
  require('./heap-aborts'),
  require('./scan-health'),
  require('./module-crash'),
  require('./queue-wait'),
  require('./timer-liveness'),
  require('./deploy-lag'),
  require('./backup-age'),
  require('./patch-lag'),
  require('./page-5xx'),
  require('./corpus'),
  require('./fp-candidates'),
]);

module.exports = { PROBES };
