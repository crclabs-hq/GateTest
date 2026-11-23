#!/usr/bin/env node
'use strict';
/**
 * record-released-version.js — writes website/app/data/released.json from the
 * npm registry (`npm view @gatetest/cli version`), the one source that says
 * what customers can actually install. The repo cannot know it: package.json
 * and the release tag both exist before the publish succeeds (v1.64.0 was
 * tagged while npm still served 1.63.0). /changelog reads this file to label a
 * version "Prepared, not yet released", and says "not checked" when the file is
 * missing or old. Run it at release time; it needs the network.
 *   node scripts/record-released-version.js [--out <file>]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, '..', 'website', 'app', 'data', 'released.json');
const PACKAGE = '@gatetest/cli';

function main() {
  const i = process.argv.indexOf('--out');
  const out = i > 0 ? path.resolve(process.argv[i + 1]) : OUT;
  const version = execFileSync('npm', ['view', PACKAGE, 'version'], { encoding: 'utf8', timeout: 60000 }).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`unexpected version from npm: ${JSON.stringify(version)}`);
  const body = { source: 'scripts/record-released-version.js', package: PACKAGE, checkedAt: new Date().toISOString(), version };
  fs.writeFileSync(out, `${JSON.stringify(body, null, 2)}\n`);
  process.stderr.write(`record-released-version: ${PACKAGE} ${version}\n`);
}

try { main(); } catch (err) {
  process.stderr.write(`record-released-version: ${err.message}\n`);
  process.exit(1);
}
