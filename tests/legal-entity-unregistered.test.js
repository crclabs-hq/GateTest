/**
 * No shipped copy names a registered company for GateTest or Tallrig.
 *
 * Fact (Craig, 2026-10-16): the platform's company "doesn't exist yet", and
 * GateTest has no registered entity either (`_facts.js` LEGAL_ENTITY is the
 * trading name). Until 2026-10-16 `platform-config.js` defaulted the platform
 * entity to a made-up "<name> Labs" + LLC string, and the /legal sub-processor
 * row rendered it — a legal page naming a counterparty that does not exist.
 *
 * The rule this file enforces:
 *   1. the defaults are trading names (no corporate suffix);
 *   2. a registered-entity name reaches the page ONLY through
 *      NEXT_PUBLIC_PLATFORM_ENTITY, set once the company exists;
 *   3. no shipped source (site, public assets, READMEs, listings, packages,
 *      the WordPress plugin) types "<GateTest|Tallrig> [Labs] LLC/Ltd/Inc/…",
 *      or the invented "<GateTest|Tallrig> Labs" name.
 *
 * The scanner has a control pair: it must fire on the planted claims and stay
 * quiet on real third-party entities ("The Constant Company, LLC") and on
 * prose that merely sits next to the brand ("Tallrig corpus").
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CONFIG = path.join(ROOT, 'website', 'app', 'lib', 'platform-config.js');
const FACTS = path.join(ROOT, 'website', 'app', 'legal', '_facts.js');

// Brand case-insensitive; the suffix case-sensitive, so "GateTest limited the
// scan" (prose) is not a company claim while "GateTest Limited" is.
const BRAND = String.raw`\b(?:[Gg][Aa][Tt][Ee][Tt][Ee][Ss][Tt]|[Tt][Aa][Ll][Ll][Rr][Ii][Gg])`;
const SUFFIX = String.raw`(?:LLC\b|L\.L\.C\.?|Ltd\b\.?|LTD\b|Limited\b|LIMITED\b|Inc\b\.?|INC\b|Incorporated\b|Pty\b|PTY\b|GmbH\b|Corp\b\.?|Corporation\b|PBC\b|LLP\b|PLC\b)`;
const ENTITY_CLAIM = new RegExp(`${BRAND}(?:\\s+Labs)?,?\\s+${SUFFIX}`, 'g');
const INVENTED_NAME = new RegExp(`${BRAND}\\s+Labs\\b`, 'g');

/** Every company-entity claim for GateTest / Tallrig in `text`. */
function entityClaims(text) {
  return [...(text.match(ENTITY_CLAIM) || []), ...(text.match(INVENTED_NAME) || [])];
}

const TEXT_EXT = new Set(['.js', '.jsx', '.cjs', '.mjs', '.ts', '.tsx', '.md', '.mdx', '.json', '.txt', '.svg', '.html', '.php', '.yml', '.yaml']);
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'out', 'dist']);

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (TEXT_EXT.has(path.extname(ent.name)) && !/\.test\.[jt]sx?$/.test(ent.name)) out.push(full);
  }
  return out;
}

/** Shipped surfaces: what a customer, a reviewer or an installer can read. */
let shippedCache = null;
function shippedFiles() {
  if (shippedCache) return shippedCache;
  const files = [];
  for (const d of ['website/app', 'website/public', 'integrations/marketplace', 'wp-plugin', 'packages']) {
    walk(path.join(ROOT, d), files);
  }
  for (const f of ['README.md', 'LICENSE', 'action.yml', 'server.json', 'package.json', 'vscode-extension/README.md', 'vscode-extension/LICENSE', 'vscode-extension/package.json']) {
    const full = path.join(ROOT, f);
    if (fs.existsSync(full)) files.push(full);
  }
  shippedCache = files;
  return files;
}

/** Load platform-config + _facts in a fresh process with a chosen env. */
function loadWith(entityEnv) {
  const env = { ...process.env };
  delete env.NEXT_PUBLIC_PLATFORM_ENTITY;
  delete env.NEXT_PUBLIC_PLATFORM_NAME;
  if (entityEnv !== undefined) env.NEXT_PUBLIC_PLATFORM_ENTITY = entityEnv;
  const code = `
    const cfg = require(${JSON.stringify(CONFIG)});
    const f = require(${JSON.stringify(FACTS)});
    const row = f.SUB_PROCESSORS.find((s) => s.name === cfg.PLATFORM_NAME);
    process.stdout.write(JSON.stringify({ entity: cfg.PLATFORM_ENTITY, rowEntity: row && row.entity, legal: f.LEGAL_ENTITY }));
  `;
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { env, encoding: 'utf8' }));
}

describe('legal entity — the scanner (control pair)', () => {
  it('fires on planted company claims for GateTest and Tallrig', () => {
    for (const planted of [
      '© 2026 Tallrig Labs LLC',
      'operated by GateTest Ltd.',
      'Tallrig, Inc. processes',
      'GateTest Limited, Auckland',
      'GATETEST LLC',
      'tallrig L.L.C.',
      'Tallrig Labs runs the box',
    ]) {
      assert.ok(entityClaims(planted).length > 0, `the scanner missed: ${planted}`);
    }
  });
  it('stays quiet on third-party entities and plain prose next to the brand', () => {
    for (const fine of [
      "{ name: 'Vultr', entity: 'The Constant Company, LLC' }",
      'Slack Technologies, LLC',
      'Stripe, Inc.',
      'Tallrig corpus 053',
      'GateTest limited the scan to changed files',
      'Copyright (c) 2026 GateTest',
      '© 2026 GateTest. All rights reserved.',
      "entity: 'Tallrig'",
    ]) {
      assert.deepStrictEqual(entityClaims(fine), [], `false positive on: ${fine}`);
    }
  });
});

describe('legal entity — defaults are trading names, the env is the only way in', () => {
  it('the platform default entity is the trading name "Tallrig"', () => {
    const { PLATFORM_DEFAULTS } = require(CONFIG);
    assert.strictEqual(PLATFORM_DEFAULTS.entity, 'Tallrig');
  });
  it("GateTest's own LEGAL_ENTITY stays the trading name", () => {
    const facts = require(FACTS);
    assert.strictEqual(facts.LEGAL_ENTITY, 'GateTest');
    assert.deepStrictEqual(entityClaims(facts.LEGAL_ENTITY), []);
  });
  it('with the env unset, the /legal sub-processor row renders the trading name', () => {
    const got = loadWith(undefined);
    assert.strictEqual(got.entity, 'Tallrig');
    assert.strictEqual(got.rowEntity, 'Tallrig');
    assert.deepStrictEqual(entityClaims(got.rowEntity), []);
  });
  it('with NEXT_PUBLIC_PLATFORM_ENTITY set, the row renders exactly that value', () => {
    const registered = 'Tallrig Example LLC';
    const got = loadWith(registered);
    assert.strictEqual(got.entity, registered);
    assert.strictEqual(got.rowEntity, registered, 'the registered name must come through the env, untouched');
  });
});

describe('legal entity — no shipped source types a company for GateTest or Tallrig', () => {
  it('scans a real file set', () => {
    const files = shippedFiles();
    assert.ok(files.length > 200, `only ${files.length} shipped files found — the walker is broken, not the copy clean`);
    assert.ok(files.some((f) => f.endsWith(path.join('legal', '_facts.js'))), 'the legal facts file must be in scope');
    assert.ok(files.some((f) => f.endsWith(path.join('components', 'Footer.tsx'))), 'the footer must be in scope');
  });
  it('finds no "<brand> [Labs] LLC/Ltd/Inc/…" or "<brand> Labs" string', () => {
    const hits = [];
    for (const file of shippedFiles()) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        for (const m of entityClaims(line)) hits.push(`${path.relative(ROOT, file)}:${i + 1}: ${m}`);
      });
    }
    assert.deepStrictEqual(hits, [], `company names for an unregistered entity (Craig 2026-10-16) — use the trading name, or NEXT_PUBLIC_PLATFORM_ENTITY once the company exists:\n${hits.join('\n')}`);
  });
});
