#!/usr/bin/env node
'use strict';

/**
 * Single-command rule-standing regenerator & mirror sync.
 *
 * Parallel precision waves (Waves 3-23+) each add an independent verdict file
 * under reliability-corpus/verdicts/*.json. During rebase or merge-train
 * integration, running `node scripts/sync-rule-standing.js` deterministically
 * regenerates website/app/data/rule-standing.json and mirrors it byte-for-byte
 * to lib/rule-standing.json — eliminating manual JSON merge conflict edits.
 *
 * Pass `--check` to verify both files match the generator output (exit 1 on drift).
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GENERATOR = path.join(ROOT, 'scripts', 'generate-rule-standing.js');
const WEB_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_PATH = path.join(ROOT, 'lib', 'rule-standing.json');

function syncRuleStanding({ root = ROOT, check = false } = {}) {
  const generator = path.join(root, 'scripts', 'generate-rule-standing.js');
  const webPath = path.join(root, 'website', 'app', 'data', 'rule-standing.json');
  const libPath = path.join(root, 'lib', 'rule-standing.json');

  if (check) {
    const beforeWeb = fs.existsSync(webPath) ? fs.readFileSync(webPath, 'utf8') : null;
    const beforeLib = fs.existsSync(libPath) ? fs.readFileSync(libPath, 'utf8') : null;
    if (beforeWeb === null || beforeLib === null) {
      return { ok: false, reason: 'missing rule-standing.json in website/app/data or lib' };
    }
    if (beforeWeb !== beforeLib) {
      return { ok: false, reason: 'lib/rule-standing.json differs from website/app/data/rule-standing.json' };
    }
    try {
      execFileSync(process.execPath, [generator, '--check'], { cwd: root, stdio: 'pipe' });
    } catch (err) {
      return { ok: false, reason: (err.stderr || err.message || 'generator --check failed').toString().trim() };
    }
    return { ok: true, synced: true };
  }

  execFileSync(process.execPath, [generator], { cwd: root, stdio: 'inherit' });
  const fresh = fs.readFileSync(webPath, 'utf8');
  fs.writeFileSync(libPath, fresh);
  const parsed = JSON.parse(fresh);
  const proven = (parsed.rules || []).filter((r) => r.standing === 'proven').length;
  return { ok: true, synced: true, proven, total: (parsed.rules || []).length };
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  const res = syncRuleStanding({ check });
  if (!res.ok) {
    console.error(`[sync-rule-standing] DRIFT: ${res.reason}`);
    process.exit(1);
  }
  console.log(check
    ? '[sync-rule-standing] OK: website/app/data/rule-standing.json and lib/rule-standing.json match generator output'
    : `[sync-rule-standing] SYNCED: ${res.proven} proven of ${res.total} rules -> website/app/data/rule-standing.json & lib/rule-standing.json`);
}

module.exports = { syncRuleStanding, WEB_PATH, LIB_PATH, GENERATOR };
