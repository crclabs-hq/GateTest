#!/usr/bin/env node
'use strict';
/**
 * Generates src/core/module-manifest.json: every built-in module's one-line
 * description, read from the module itself. The registry serves `--list` from
 * this file so no module file loads just to be listed (GT-F.106).
 *
 *   node scripts/generate-module-manifest.js          write the file
 *   node scripts/generate-module-manifest.js --check  exit 1 when it is stale
 */
const fs = require('fs');
const path = require('path');
const { ModuleRegistry } = require('../src/core/registry');

const FILE = path.join(__dirname, '..', 'src', 'core', 'module-manifest.json');

function build() {
  const registry = new ModuleRegistry().loadBuiltIn();
  const manifest = {};
  for (const name of registry.list()) {
    const mod = registry.get(name);
    if (!mod) throw new Error(`module "${name}" did not load; the manifest would hide it`);
    manifest[name] = mod.description || '';
  }
  return JSON.stringify(manifest, null, 2) + '\n';
}

if (require.main === module) {
  const text = build();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '';
    if (current !== text) {
      process.stderr.write('src/core/module-manifest.json is stale: run node scripts/generate-module-manifest.js\n');
      process.exit(1);
    }
  } else {
    fs.writeFileSync(FILE, text);
    process.stdout.write(`wrote ${FILE}\n`);
  }
}

module.exports = { build };
