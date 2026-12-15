'use strict';
/**
 * The NOT CHECKED facts of the OSV lookup: lockfile formats with no reader, lockfiles that could not be used,
 * lockfiles the hosted loader listed but did not hand over (with the loader's reason), manifests with no
 * readable lockfile, and empty lockfiles. `src/modules/cve-feed.js` emits the checks from these facts so
 * every cveFeed check id stays declared in `src/modules/`.
 */
const fs = require('fs');
const path = require('path');
const { UNREAD_LOCKFILES, lockfileEcosystem, lockfileCoverage } = require('./lockfile-coverage');
const { unreadReasonsOf } = require('../tree-coverage');

/**
 * @param {{root: string, files: string[], deps: object[], lockProblems?: Map<string, {kind: string, why: string}>, config?: object}} input
 * @returns {{unreadFormats: Array<{path: string, name: string}>, lockIssues: Array<{kind: string, rp: string, reasonKind: string, why: string}>, noLockfile: Array<{ecosystem: string, label: string, manifests: string[]}>, empty: boolean, said: boolean}}
 */
function collectLockfileNotChecked({ root, files, deps, lockProblems, config }) {
  const cov = lockfileCoverage(root, files, deps, (f) => { try { return fs.readFileSync(f, 'utf-8'); } catch { return null; } }); // error-ok — a null text is reported as an unreadable file by lockfileCoverage
  // A lockfile that exists but could not be used says why, and its ecosystem is not also called "no lockfile".
  const broken = new Set();
  const lockIssues = [];
  for (const [abs, p] of lockProblems || []) {
    const rp = path.relative(root, abs).split(path.sep).join('/');
    const eco = lockfileEcosystem(path.basename(abs));
    if (eco) broken.add(eco);
    lockIssues.push({ kind: p.kind, rp, reasonKind: 'lockfile-unreadable', why: p.why, ...(p.diagnostic ? { diagnostic: p.diagnostic } : {}) });
  }
  const handedOver = new Set(files.map((f) => path.relative(root, f).split(path.sep).join('/')));
  for (const [rp, why] of unreadReasonsOf(config)) {
    if (handedOver.has(rp)) continue;
    const base = path.posix.basename(rp);
    const eco = lockfileEcosystem(base);
    if (eco) broken.add(eco);
    lockIssues.push({ kind: 'unread', rp, reasonKind: UNREAD_LOCKFILES.includes(base) ? 'lockfile-format' : 'lockfile-not-read', why });
  }
  const noLockfile = cov.noLockfile.filter((n) => !broken.has(n.ecosystem));
  const anyBeforeEmpty = cov.unreadFormats.length + noLockfile.length + lockIssues.length > 0;
  const empty = deps.length === 0 && cov.hasLockfile && !anyBeforeEmpty;
  return { unreadFormats: cov.unreadFormats, lockIssues, noLockfile, empty, said: anyBeforeEmpty || empty };
}

module.exports = { collectLockfileNotChecked };
