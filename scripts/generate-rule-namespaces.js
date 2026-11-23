#!/usr/bin/env node
'use strict';

/**
 * The namespaces the engine mints rule ids in (the text before a check name's first `:`), written to
 * website/app/lib/rule-namespaces.json, the one list `isRuleId` (not-checked-copy.js) checks against. Derived, never typed:
 * literals passed to addCheck / _absence or set as `rule:` / `ruleId:` / `name:` in src/modules and src/core, and every registry
 * module id (camel and kebab). `--check` (tests/rule-namespaces.test.js) fails when the file is stale.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'website', 'app', 'lib', 'rule-namespaces.json');
const NS = '[A-Za-z][\\w-]*';
const CALLS = new RegExp(`(?:addCheck|_absence|_finding|_add\\w*|_check\\w*)\\(\\s*(?:[\\w.]+,\\s*){0,2}[\`'"](${NS}):`, 'g');
const KEYS = new RegExp(`\\b(?:rule|ruleId|ruleKey|name|check|id)\\s*:\\s*[\`'"](${NS}):[\\w$-]`, 'g');

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.(?:js|cjs|mjs)$/.test(e.name) ? [p] : [];
  });
}

/** @returns {string[]} sorted, unique */
function collectNamespaces() {
  const found = new Set();
  const scan = (dir, re) => { for (const f of sources(dir)) for (const m of fs.readFileSync(f, 'utf8').matchAll(re)) found.add(m[1]); };
  scan(path.join(ROOT, 'src', 'modules'), CALLS);
  scan(path.join(ROOT, 'src', 'modules'), KEYS);
  scan(path.join(ROOT, 'src', 'core'), KEYS);
  for (const id of Object.keys(require(path.join(ROOT, 'src', 'core', 'registry')).BUILT_IN_MODULES)) {
    found.add(id);
    found.add(id.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase());
  }
  return [...found].sort();
}

const render = (list) => `${JSON.stringify(list)}\n`;

if (require.main === module) {
  const next = render(collectNamespaces());
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(OUT) || fs.readFileSync(OUT, 'utf8') !== next) { process.stderr.write('rule-namespaces.js is stale: run node scripts/generate-rule-namespaces.js\n'); process.exit(1); }
  } else fs.writeFileSync(OUT, next);
}

module.exports = { collectNamespaces, render, OUT };
