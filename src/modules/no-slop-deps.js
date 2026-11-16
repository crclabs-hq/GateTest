'use strict';
/** Rule 10, dep-unexplained: dependencies a package.json adds that no commit message names. */

const path = require('path');
const { HARNESS_DIR_RE } = require('../core/scan-scope');
const { resolveDiffBase } = require('../core/diff-base');
const Code = require('./no-slop-code');

const { lineStarts, lineOf, readText } = require('./no-slop-lex');

/** Rule 10. Returns `{ issues, note }`; `note` is the "not checked" clause, or ''. */
function checkDependencies(mod, root, config, result) {
  const mc = config.getModuleConfig ? config.getModuleConfig('noSlop') || {} : {};
  const ro = config._runnerOptions || {};
  const base = resolveDiffBase({ projectRoot: root, explicit: ro.against, incrementalSince: ro.incrementalSince, hosted: mod.hosted === true });
  if (!base) return { issues: 0, note: 'dependency additions not checked: no diff base' };
  const changed = mod._git(root, ['diff', '--name-status', '--relative', base.mergeBase, '--', '.']);
  const log = mod._git(root, ['log', `${base.mergeBase}..HEAD`, '--format=%B']);
  if (changed.exitCode !== 0 || log.exitCode !== 0) {
    return { issues: 0, note: 'dependency additions not checked: git could not read the diff' };
  }
  const allow = Array.isArray(mc.allowDeps) ? mc.allowDeps.map(String) : [];
  let issues = 0;
  let unread = 0;
  for (const entry of changedManifests(mod, changed.stdout)) {
    const added = addedIn(mod, root, base, entry);
    if (added === null) { unread += 1; continue; }
    issues += reportDeps(root, entry.rel, added, { log: log.stdout, allow, base, result });
  }
  return { issues, note: unread ? `dependency additions not checked in ${unread} package.json file(s) git could not read` : '' };
}

function changedManifests(mod, nameStatus) {
  const out = [];
  for (const line of nameStatus.split(/\r?\n/)) {
    const [status, rel] = line.split('\t');
    if (!rel || path.basename(rel) !== 'package.json' || !/^[AM]/.test(status)) continue;
    if (rel.split('/').includes('node_modules') || mod._isTestPath(rel) || HARNESS_DIR_RE.test(rel)) continue;
    out.push({ rel, added: status[0] === 'A' });
  }
  return out.slice(0, 25);
}

/** Dependency names `entry` adds against the base, or null when git could not read it. */
function addedIn(mod, root, base, entry) {
  const nowText = readText(path.join(root, entry.rel));
  const now = nowText === null ? null : Code.parseJson(nowText);
  if (!now) return null;
  if (entry.added) return Code.addedDependencies(null, now);
  const before = mod._git(root, ['show', `${base.mergeBase}:./${entry.rel}`]);
  const then = before.exitCode === 0 ? Code.parseJson(before.stdout) : null;
  return then ? Code.addedDependencies(then, now) : null;
}

function reportDeps(root, rel, added, { log, allow, base, result }) {
  const text = readText(path.join(root, rel)) || '';
  const starts = lineStarts(text);
  let n = 0;
  for (const name of added) {
    if (allow.includes(name) || Code.mentionedIn(name, log)) continue;
    const at = text.indexOf(`"${name}"`);
    const line = at < 0 ? 1 : lineOf(starts, at);
    result.addCheck(`noSlop:dep-unexplained:${rel}:${line}`, false, {
      severity: 'warning',
      file: rel,
      line,
      message: `Dependency "${name}" was added but no commit since ${base.ref} names it`,
      fix: 'Say why it is needed in the commit message, or list it in .gatetest.json modules.noSlop.allowDeps.',
    });
    n += 1;
  }
  return n;
}

module.exports = { checkDependencies };
