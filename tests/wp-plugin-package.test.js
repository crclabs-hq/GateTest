'use strict';

// =============================================================================
// WORDPRESS PLUGIN PACKAGE — what wp.org's reviewers and WordPress's uploader
// check, pinned before either of them sees it.
// =============================================================================
// 2026-09-14 audit of wp-plugin/: the readme sold a $29/month "Starter" tier
// with auto-fix that checkout-tiers.ts has never had (the only WordPress tier
// is wp_health, $19 one-time); every i18n call passed a constant text domain
// (Plugin Check: NonSingularStringLiteralDomain); the header said Tested up
// to 6.7 against a 7.1 current release; and there was no zip at all. These
// pins keep the package honest and installable: the readme agrees with the
// header and with the live tier table, the strings are translatable, and
// the zip unpacks to one plugin folder.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildPluginZip, pluginVersion, collectPluginFiles, listZipEntries, PLUGIN_DIR, PLUGIN_SLUG } = require('../scripts/build-wp-plugin-zip');

const read = (rel) => fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
const header = (text, key) => (new RegExp(`^ \\* ${key}:\\s*(.+?)\\s*$`, 'm').exec(text) || [])[1];
const readmeField = (text, key) => (new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm').exec(text) || [])[1];

describe('wp-plugin readme.txt and plugin header agree', () => {
  const main = read(`${PLUGIN_SLUG}.php`);
  const readme = read('readme.txt');

  it('Stable tag == header Version == GATETEST_HC_VERSION', () => {
    const version = header(main, 'Version');
    assert.match(version, /^\d+\.\d+\.\d+$/, 'header Version must be semver');
    assert.equal(readmeField(readme, 'Stable tag'), version, 'readme Stable tag must match the header Version');
    const constant = /define\('GATETEST_HC_VERSION',\s*'([^']+)'\)/.exec(main);
    assert.ok(constant, 'GATETEST_HC_VERSION define missing');
    assert.equal(constant[1], version, 'GATETEST_HC_VERSION must match the header Version (it is the asset cache-buster)');
  });

  it('Tested up to / Requires at least / Requires PHP are present and identical in both files', () => {
    for (const key of ['Tested up to', 'Requires at least', 'Requires PHP']) {
      const h = header(main, key);
      const r = readmeField(readme, key);
      assert.ok(h, `header ${key} missing`);
      assert.ok(r, `readme ${key} missing`);
      assert.equal(r, h, `${key} differs between readme.txt (${r}) and the header (${h})`);
    }
    const [major, minor] = readmeField(readme, 'Tested up to').split('.').map(Number);
    assert.ok(major > 6 || (major === 6 && minor >= 8), 'Tested up to must not lag the 2026 WordPress line (6.7 was the stale value)');
  });

  it('at most five tags, a Text Domain equal to the slug, and no Domain Path (wp.org ships translations)', () => {
    const tags = readmeField(readme, 'Tags').split(',').map((t) => t.trim()).filter(Boolean);
    assert.ok(tags.length >= 1 && tags.length <= 5, `readme Tags has ${tags.length} entries; the directory reads at most 5`);
    assert.equal(header(main, 'Text Domain'), PLUGIN_SLUG);
    assert.equal(header(main, 'Domain Path'), undefined, 'Domain Path points at a /languages directory that does not exist');
  });
});

describe('wp-plugin readme.txt meets the wordpress.org directory limits', () => {
  const readme = read('readme.txt');
  it('the short description is at most 150 characters (the directory truncates anything longer)', () => {
    const afterHeaders = readme.split(/\r?\n/).slice(1).join('\n');
    const short = afterHeaders.split(/\r?\n\r?\n/).map((b) => b.trim()).filter(Boolean).find((b) => !/^[A-Za-z ]+:/.test(b));
    assert.ok(short && short.length > 20, 'short description not found');
    assert.ok(short.length <= 150, `short description is ${short.length} characters; the limit is 150`);
  });
  it('the external-service disclosure names the endpoint, the data sent, and the terms and privacy pages on gatetest.io', () => {
    const section = readme.split('== External services ==')[1].split(/^== /m)[0];
    for (const needle of ['https://gatetest.io/api/wp/scan', 'gatetest.io/legal/terms', 'gatetest.io/legal/privacy']) {
      assert.ok(section.includes(needle), `External services section lacks ${needle}`);
    }
    assert.ok(!/gatetest\.ai/.test(readme), 'the retired domain must not appear');
  });
});

describe('wp-plugin copy describes the offer that exists', () => {
  const files = collectPluginFiles(PLUGIN_DIR);
  const all = files.map((f) => `${f}\n${read(f)}`).join('\n');

  it('no tier, price or capability the tier table does not sell', () => {
    // checkout-tiers.ts: wp_health is the ONLY WordPress tier — $19, one-time.
    for (const stale of ['$29', 'Starter', 'auto-fix', 'Continuous tier', '/account', 'gatetest.io/pricing']) {
      assert.ok(!all.includes(stale), `"${stale}" is back in the plugin — nothing like that is for sale to WordPress users (see website/app/lib/checkout-tiers.ts wp_health)`);
    }
    // The price and the checkout path are the server's to state (sales can be
    // paused): the plugin renders paywall.ctaUrl / fullReportPriceUsd from the
    // scan response and hardcodes neither.
    assert.ok(!/\$\d/.test(all), 'the plugin must not hardcode a price; the scan response carries it');
    assert.ok(!all.includes('/checkout?tier='), 'the plugin must not hardcode a checkout path; the scan response carries ctaUrl only while sales are open');
  });

  it("every module count the plugin states equals the engine's wp suite", () => {
    // src/core/config.js suites.wp is what /api/wp/scan runs (runSuite("wp")) and
    // what website/app/data/site-stats.json suites.wp reports; the plugin cannot
    // import it at runtime, so this test is where the two are tied.
    const { suites } = require('../src/core/config').DEFAULT_CONFIG;
    const count = suites.wp.length;
    assert.equal(require('../website/app/data/site-stats.json').suites.wp, count, 'site-stats.json suites.wp is stale; run scripts/generate-site-stats.js');
    const quoted = /(\d+) modules, plain-language report/.exec(read('includes/admin-page.php'));
    assert.ok(quoted, 'admin-page.php must quote the module count');
    assert.equal(Number(quoted[1]), count, `admin-page.php says ${quoted[1]} modules; the wp suite has ${count}`);
    const described = /with (\d+) security, performance/.exec(read(`${PLUGIN_SLUG}.php`));
    assert.ok(described, 'the plugin header Description must state the check count');
    assert.equal(Number(described[1]), count, `the plugin header says ${described[1]}; the wp suite has ${count} (said 18+ while it had 29-31)`);
    assert.ok(!/\b(?:18|30)\+/.test(all), 'a stale "18+" / "30+" count is back in the plugin');
  });

  it('every translation call uses the literal text domain, and no internal note is in the public header', () => {
    assert.ok(!all.includes('GATETEST_HC_TEXT_DOMAIN'), 'Plugin Check fails NonSingularStringLiteralDomain on a constant text domain');
    const i18nCalls = all.match(/\b(?:__|_e|esc_html__|esc_html_e|esc_attr__|esc_attr_e)\(\s*'(?:[^'\\]|\\[\s\S])*'\s*,\s*([^)]+?)\)/g) || [];
    assert.ok(i18nCalls.length > 20, `expected the plugin's i18n calls to be found (${i18nCalls.length})`);
    for (const call of i18nCalls) {
      assert.match(call, /,\s*'gatetest-health-check'\s*\)$/, `text domain must be the literal slug: ${call}`);
    }
    assert.ok(!all.includes('Pre-authorisation'), 'internal authorisation notes do not ship in the plugin header');
  });
});

describe('wp-plugin meets the wordpress.org licence, naming and claims rules', () => {
  const main = read(`${PLUGIN_SLUG}.php`);
  const readme = read('readme.txt');
  const phpFiles = collectPluginFiles(PLUGIN_DIR).filter((f) => f.endsWith('.php'));
  // Third-party products the copy must never name (the control below proves the matcher fires).
  const VENDORS = /\b(wordfence|yoast|wp[ -]?rocket|sucuri|updraftplus|cloudflare|jetpack|akismet|all in one seo|rank math)\b/i;

  it('is licensed GPLv2 or later in the header and in readme.txt, with the standard notice', () => {
    assert.equal(header(main, 'License'), 'GPLv2 or later');
    assert.equal(header(main, 'License URI'), 'https://www.gnu.org/licenses/gpl-2.0.html');
    assert.equal(readmeField(readme, 'License'), 'GPLv2 or later');
    assert.equal(readmeField(readme, 'License URI'), 'https://www.gnu.org/licenses/gpl-2.0.html');
    assert.match(main, /GNU General Public License as published by the Free\s+\*\s+Software Foundation; either version 2/);
    assert.ok(!/\bMIT\b/.test(main + readme), 'the MIT licence is not GPL-compatible for the directory flow as declared; it must not be named');
  });

  it('names no third-party product in readme.txt or any plugin file (control: the matcher fires on a real name)', () => {
    assert.ok(VENDORS.test('use Wordfence for the firewall'), 'control: matcher must fire on a vendor name');
    assert.ok(!VENDORS.test('your firewall, SEO and caching plugins'), 'control: matcher must stay quiet on neutral wording');
    for (const f of ['readme.txt', ...collectPluginFiles(PLUGIN_DIR)]) {
      const hit = VENDORS.exec(read(f));
      assert.ok(!hit, `${f} names a third-party product (${hit && hit[0]})`);
    }
  });

  it('the version is the same in the header, the constant, Stable tag and the top changelog entry', () => {
    const version = header(main, 'Version');
    assert.equal(pluginVersion(), version);
    const changelog = readme.split('== Changelog ==')[1].split(/^== /m)[0];
    assert.equal((/^= (\d+\.\d+\.\d+) =$/m.exec(changelog) || [])[1], version, 'the first changelog entry must be the current version');
    const upgrade = readme.split('== Upgrade Notice ==')[1] || '';
    assert.ok(upgrade.includes(`= ${version} =`), 'Upgrade Notice must carry the current version');
  });

  it('every PHP file has the ABSPATH guard (uninstall.php uses the WP_UNINSTALL_PLUGIN guard)', () => {
    assert.ok(phpFiles.length >= 5, `found ${phpFiles.length} PHP files`);
    for (const f of phpFiles) {
      const guard = f === 'uninstall.php' ? /defined\('WP_UNINSTALL_PLUGIN'\)/ : /defined\('ABSPATH'\)/;
      assert.match(read(f), guard, `${f} lacks its direct-access guard`);
    }
  });

  it('readme.txt has the sections the directory requires and no Screenshots section without screenshots', () => {
    for (const h of ['== Description ==', '== Installation ==', '== Frequently Asked Questions ==', '== Changelog ==', '== Upgrade Notice ==', '== External services ==']) {
      assert.ok(readme.includes(h), `readme.txt lacks ${h}`);
    }
    assert.ok(!readme.includes('== Screenshots =='), 'a Screenshots section needs screenshot files, and none ship');
  });

  it('readme.txt states the module count only as the wp suite size, and claims no check the engine lacks', () => {
    const count = require('../src/core/config').DEFAULT_CONFIG.suites.wp.length;
    const stated = [...readme.matchAll(/\b(\d+)[- ]modules?\b/g)].map((m) => Number(m[1]));
    assert.ok(stated.includes(count), `readme.txt must state the ${count}-module suite size`);
    for (const n of stated) assert.equal(n, count, `readme.txt states ${n} modules; the wp suite has ${count}`);
    for (const falseClaim of ['axe-core', 'curated 2024-2026', 'Core Web Vitals', 'known theme CVEs', 'TLS configuration']) {
      assert.ok(!readme.includes(falseClaim), `readme.txt claims "${falseClaim}", which the hosted wp scan does not do`);
    }
  });
});

describe('the plugin zip unpacks to one plugin folder', () => {
  it('every entry is under gatetest-health-check/, the main file is at its root, and no dev files ride along', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-wp-zip-'));
    try {
      const outFile = path.join(dir, `${PLUGIN_SLUG}.zip`);
      const { entries } = buildPluginZip({ outFile });
      const listed = listZipEntries(outFile).map((e) => e.name);
      assert.deepEqual(listed, entries, 'the central directory must list exactly what was written');
      assert.ok(listed.length >= 5, `too few files in the zip: ${listed.join(', ')}`);
      for (const name of listed) {
        assert.ok(name.startsWith(`${PLUGIN_SLUG}/`), `${name} is not under the plugin folder — WordPress would install a nameless plugin`);
        assert.ok(!/(^|\/)\./.test(name), `${name}: dotfiles do not ship`);
      }
      assert.ok(listed.includes(`${PLUGIN_SLUG}/${PLUGIN_SLUG}.php`), 'main plugin file must sit at the folder root');
      assert.ok(listed.includes(`${PLUGIN_SLUG}/readme.txt`), 'readme.txt must ship');
      assert.ok(listed.includes(`${PLUGIN_SLUG}/uninstall.php`), 'uninstall.php must ship');
      // A wp.org build must be small; the readme says "less than 50KB".
      assert.ok(fs.statSync(outFile).size < 50 * 1024, 'zip must stay under 50KB');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the plugin zip is deterministic and versioned', () => {
  it('two builds are byte-identical, and the default file name carries the version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-wp-zip-det-'));
    try {
      const saved = process.env.SOURCE_DATE_EPOCH;
      delete process.env.SOURCE_DATE_EPOCH;
      try {
        buildPluginZip({ outFile: path.join(dir, 'a.zip') });
        buildPluginZip({ outFile: path.join(dir, 'b.zip') });
      } finally {
        if (saved !== undefined) process.env.SOURCE_DATE_EPOCH = saved;
      }
      assert.ok(fs.readFileSync(path.join(dir, 'a.zip')).equals(fs.readFileSync(path.join(dir, 'b.zip'))), 'same files must give the same bytes');
      const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-wp-plugin-zip.js'), 'utf8');
      assert.match(src, /\$\{PLUGIN_SLUG\}-\$\{pluginVersion\(\)\}\.zip/, 'default output name must carry the version');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
