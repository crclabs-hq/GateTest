'use strict';
// A real runner module for the isolated worker's tests. The repository name picks
// the behaviour, so one fixture exercises the success path and every cap.
const fs = require('node:fs');
const path = require('node:path');

async function runScan(repoUrl, tier, opts) {
  if (repoUrl.endsWith('/hang')) { setInterval(() => {}, 1000); await new Promise(() => {}); }
  if (repoUrl.endsWith('/flood')) { for (;;) process.stdout.write('x'.repeat(65536)); }
  if (repoUrl.endsWith('/huge')) return { status: 'complete', blob: 'x'.repeat(2 * 1024 * 1024) };
  if (repoUrl.endsWith('/crash')) throw new Error('parser blew up');
  fs.writeFileSync(path.join(opts.workdir, 'scratch.txt'), 'left behind?');
  if (repoUrl.endsWith('/forge')) return { status: 'complete', evil: '<script>' };
  if (repoUrl.endsWith('/wall')) return { status: 'complete', modules: [{ name: 'x', status: 'passed', checks: 1, issues: 0, duration: 1, injected: 1 }] };
  return {
    status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1,
    engineMeta: { seen: {
      repoUrl, tier, ref: opts.ref || null, token: opts.token || null,
      cwd: process.cwd(), workdir: opts.workdir, uid: process.getuid(),
      envNames: Object.keys(process.env).sort(),
    } },
  };
}
module.exports = { runScan };
