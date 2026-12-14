#!/usr/bin/env node
'use strict';
/**
 * generate-support-facts.js — the support agent's fact sheet, generated from
 * the files that ARE the product's prices, counts and policies (Craig
 * 2026-10-22: the answer engine works from "a fact sheet generated from the
 * real prices/docs/legal pages"; 2026-10-25 "rebuild").
 *
 * Sources (each fact names the one it came from):
 *   website/app/lib/checkout-tiers.ts            TIERS — what Stripe charges
 *   app/data/site-stats.json (website)           measured module counts — an INPUT;
 *                                                this script never writes it
 *   website/app/legal/refunds/refunds-content.ts the Refund & Cancellation Policy
 *   website/app/legal/<doc>/<doc>-content.ts     each legal document's title
 *   website/app/legal/_facts.js                  support e-mail, retention, law
 *
 * Output: website/app/data/support-facts.json — deterministic (no timestamp,
 * sorted keys), so `tests/support-facts.test.js` regenerates it in memory and
 * fails when the committed sheet is stale. `npm run build` regenerates it in
 * the website's prebuild, so a deploy never answers from an older sheet than
 * the code it ships with.
 *
 * One definition per fact: every fact has a unique id, every tier's price is
 * stated by exactly one `price.<tier>` fact, and generation REFUSES (throws)
 * when any source — a tier description, a policy section — states a dollar
 * figure that is not some tier's price. Two sources disagreeing about a price
 * is a build failure, not a fact sheet that says both.
 *
 * Usage:
 *   node scripts/generate-support-facts.js           # write the sheet
 *   node scripts/generate-support-facts.js --check   # exit 1 when stale
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { fileURLToPath } = require('node:url');

const ROOT = path.join(__dirname, '..');
const WEB_APP = path.join(ROOT, 'website', 'app');
// The one file this script writes. Spelled out from ROOT so the deploy's
// self-dirtied check (tests/deploy-self-dirtied.test.js) can read it.
const OUT_PATH = path.join(ROOT, 'website', 'app', 'data', 'support-facts.json');
const STATS_PATH = path.join(WEB_APP, 'data', 'site-stats.json');
const SCHEMA_VERSION = 1;

const { factClaims } = require(path.join(WEB_APP, 'lib', 'support', 'numbers.js'));

const rel = (abs) => path.relative(ROOT, abs).split(path.sep).join('/');

/**
 * The legal content modules are TypeScript ES modules whose imports are
 * extensionless (`../_facts`), the bundler's convention. Node strips the
 * types itself (22.18+); this hook supplies only the bundler's extension
 * resolution, and only for a `.ts` parent inside website/app — nothing else
 * in the process resolves differently.
 */
let hooked = false;
function installTsResolve() {
  if (hooked) return;
  hooked = true;
  if (typeof Module.registerHooks !== 'function') {
    throw new Error(`generate-support-facts: Node ${process.version} has no module.registerHooks — Node 22.15+ is required to read the legal content modules`);
  }
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL && context.parentURL.startsWith('file:') ? fileURLToPath(context.parentURL) : null;
      if (parent && parent.endsWith('.ts') && parent.startsWith(WEB_APP) && /^\.\.?\//.test(specifier) && !path.extname(specifier)) {
        const base = path.resolve(path.dirname(parent), specifier);
        for (const ext of ['.ts', '.js']) {
          if (fs.existsSync(base + ext)) return nextResolve(base + ext, context);
        }
      }
      return nextResolve(specifier, context);
    },
    // Say up front that these files are TypeScript ES modules, the way the
    // bundler reads them — otherwise Node parses each as CommonJS first,
    // fails, re-parses and prints a warning per file into the build log.
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.endsWith('.ts') && fileURLToPath(url).startsWith(WEB_APP)) {
        return nextLoad(url, { ...context, format: 'module-typescript' });
      }
      return nextLoad(url, context);
    },
  });
}

function load(absPath) {
  installTsResolve();
  return require(absPath);
}

/** "US$29" / "US$19.50" from cents — the same rendering the Terms use. */
function usd(cents) {
  return `US$${cents % 100 === 0 ? cents / 100 : (cents / 100).toFixed(2)}`;
}

/** Markdown the legal modules use → plain text: **bold**, [label](href). */
function plain(md) {
  return String(md)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\(mailto:([^)]+)\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/\s+/g, ' ')
    .trim();
}

function blockText(block) {
  if (block.p) return plain(block.p);
  if (block.h3) return `${plain(block.h3)}:`;
  if (block.list) return block.list.map((item) => `- ${plain(item)}`).join(' ');
  if (block.table) {
    const { headers, rows } = block.table;
    return rows.map((r) => r.map((cell, i) => `${plain(headers[i])}: ${plain(cell)}`).join('; ')).join(' | ');
  }
  throw new Error(`generate-support-facts: unknown legal block shape ${JSON.stringify(Object.keys(block))}`);
}

/**
 * Names a customer uses for each tier, beyond its checkout name. The tier
 * keys are fixed identifiers (checkout, Stripe metadata), so an alias is
 * keyed by them; a tier that is renamed in checkout-tiers.ts keeps its key
 * and therefore its aliases.
 */
const TIER_ALIASES = Object.freeze({
  quick: ['Quick Scan'],
  full: ['Full Scan'],
  scan_fix: ['Scan + Fix', 'Scan+Fix', 'Scan and Fix'],
  nuclear: ['Forensic Scan', 'Forensic', 'Nuclear'],
  web_scan: ['Website Scan — Full Report', 'Website Scan', 'website full report'],
  wp_health: ['WordPress Health Check — Full Report', 'WordPress Health Check', 'WordPress full report'],
  continuous: ['Continuous'],
  mcp: ['GateTest MCP', 'hosted MCP'],
  starter: ['Starter', 'Starter plan', 'Starter org plan'],
  growth: ['Growth', 'Growth plan', 'Growth org plan'],
  scale: ['Scale', 'Scale plan', 'Scale org plan'],
  agency_wp: ['Agency / WP', 'Agency WP suite', 'WordPress pack suite'],
  appsec_cloud: ['AppSec & Cloud', 'AppSec and Cloud suite'],
  sovereign_compliance: ['Sovereign & Compliance', 'Sovereign and Compliance suite'],
});

function fact(f) {
  return { ...f, claims: factClaims(f) };
}

function tierFacts(TIERS) {
  const out = [];
  for (const [key, tier] of Object.entries(TIERS)) {
    if (!Number.isInteger(tier.priceInCents) || tier.priceInCents <= 0) {
      throw new Error(`generate-support-facts: tier ${key} has no positive integer priceInCents`);
    }
    const aliases = TIER_ALIASES[key];
    if (!aliases) throw new Error(`generate-support-facts: tier ${key} has no entry in TIER_ALIASES — add the names customers use for it`);
    const subject = `tier:${key}`;
    const names = [...new Set([tier.name, ...aliases])];
    const billing = tier.recurring ? 'per month, a recurring subscription' : 'as a one-time payment';
    out.push(fact({
      id: `price.${key}`,
      topic: 'pricing',
      subject,
      names,
      title: `${tier.name} price`,
      text: `${tier.name} costs ${usd(tier.priceInCents)} ${billing}.`,
      source: 'website/app/lib/checkout-tiers.ts#TIERS.' + key + '.priceInCents',
      url: '/pricing',
    }));
    out.push(fact({
      id: `tier.${key}`,
      topic: 'plans',
      subject,
      names,
      title: `What ${tier.name} includes`,
      text: `${tier.name}: ${tier.description}`,
      source: 'website/app/lib/checkout-tiers.ts#TIERS.' + key + '.description',
      url: '/pricing',
    }));
  }
  return out;
}

/**
 * The No-Slop Gate (ADR-011) is a licensed module sold as an inline
 * subscription, so it has no entry in checkout-tiers.ts. Its one price home
 * is no-slop-gate-product.js; the fact is derived from it, read-only.
 */
function noSlopFacts(product) {
  const usd = product.NO_SLOP_GATE_USD_PER_MONTH;
  if (!Number.isInteger(usd) || usd <= 0) {
    throw new Error('generate-support-facts: no-slop-gate-product.js has no positive integer NO_SLOP_GATE_USD_PER_MONTH');
  }
  return [fact({
    id: 'price.no_slop',
    topic: 'pricing',
    subject: 'product:no-slop-gate',
    names: ['No-Slop Gate', 'No Slop Gate', 'no-slop', 'noSlop'],
    title: 'No-Slop Gate price',
    text: `The No-Slop Gate costs $${usd} per month per organisation, a recurring subscription that covers every repository under the same owner.`,
    source: 'website/app/lib/no-slop-gate-product.js#NO_SLOP_GATE_USD_PER_MONTH',
    url: '/no-slop',
  })];
}

function moduleFacts(stats) {
  const total = stats && stats.modules && stats.modules.total;
  const full = stats && stats.suites && stats.suites.full;
  if (!Number.isInteger(total) || !Number.isInteger(full)) {
    throw new Error('generate-support-facts: site-stats.json has no integer modules.total / suites.full — run scripts/generate-site-stats.js');
  }
  return [
    fact({
      id: 'modules.total',
      topic: 'product',
      subject: 'engine',
      names: ['modules', 'checks'],
      title: 'Number of modules in the engine',
      text: `The GateTest engine has ${total} modules (checks).`,
      source: `${rel(STATS_PATH)}#modules.total`,
      url: '/modules',
    }),
    fact({
      id: 'modules.full_suite',
      topic: 'product',
      subject: 'tier:full',
      names: ['Full Scan', 'full suite'],
      title: 'Modules a hosted Full Scan runs',
      text: `A hosted Full Scan runs the engine's full suite: ${full} of the ${total} modules.`,
      source: `${rel(STATS_PATH)}#suites.full`,
      url: '/modules',
    }),
  ];
}

function refundFacts(doc) {
  const out = [fact({
    id: 'refunds.effective',
    topic: 'refunds',
    subject: 'policy:refunds',
    names: [doc.title],
    title: `${doc.title} effective date`,
    text: `The ${doc.title} is effective from ${doc.effective}.`,
    source: 'website/app/legal/refunds/refunds-content.ts#DOC.effective',
    url: '/legal/refunds',
  })];
  for (const section of doc.sections) {
    out.push(fact({
      id: `refunds.${section.id}`,
      topic: 'refunds',
      subject: 'policy:refunds',
      names: [doc.title],
      title: plain(section.heading),
      text: section.body.map(blockText).join(' '),
      source: `website/app/legal/refunds/refunds-content.ts#${section.id}`,
      url: `/legal/refunds#${section.id}`,
    }));
  }
  return out;
}

/** Every legal page: the directory under website/app/legal with a page.tsx, titled by its content module. */
function readLegalPages() {
  const legalDir = path.join(WEB_APP, 'legal');
  return fs.readdirSync(legalDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(legalDir, e.name, 'page.tsx')))
    .map((e) => e.name)
    .sort()
    .map((slug) => {
      const content = path.join(legalDir, slug, `${slug}-content.ts`);
      if (!fs.existsSync(content)) throw new Error(`generate-support-facts: /legal/${slug} has no ${slug}-content.ts to take its title from`);
      const { DOC } = load(content);
      if (!DOC || typeof DOC.title !== 'string') throw new Error(`generate-support-facts: ${rel(content)} exports no DOC.title`);
      return { slug, title: DOC.title };
    });
}

function legalIndexFact(pages) {
  const entries = pages.map((p) => `${p.title} (/legal/${p.slug})`);
  return fact({
    id: 'legal.pages',
    topic: 'legal',
    subject: 'policy:index',
    names: ['legal', 'terms', 'privacy', 'policy'],
    title: 'Legal documents',
    text: `GateTest's legal documents are: ${entries.join('; ')}.`,
    source: 'website/app/legal/*/page.tsx',
    url: '/legal/terms',
  });
}

function legalFacts(F) {
  const need = (name) => {
    if (F[name] === undefined || F[name] === null) throw new Error(`generate-support-facts: _facts.js no longer exports ${name}`);
    return F[name];
  };
  return [
    fact({
      id: 'support.email',
      topic: 'support',
      subject: 'support',
      names: ['support', 'email', 'contact'],
      title: 'Support e-mail address',
      text: `GateTest support is reached by e-mail at ${need('SUPPORT_EMAIL')}.`,
      source: 'website/app/legal/_facts.js#SUPPORT_EMAIL',
      url: '/legal/refunds#contact',
    }),
    fact({
      id: 'session.length',
      topic: 'account',
      subject: 'account',
      names: ['session', 'sign in', 'log in', 'logged out'],
      title: 'How long a sign-in lasts',
      text: `A signed-in session on the website lasts ${need('SESSION_DAYS')} days, then you sign in again.`,
      source: 'website/app/legal/_facts.js#SESSION_DAYS',
      url: '/legal/cookies',
    }),
    fact({
      id: 'privacy.ai_retention',
      topic: 'privacy',
      subject: 'privacy',
      names: ['retention', 'AI', 'data'],
      title: 'How long the AI provider keeps content',
      text: `Content sent to our AI provider for analysis or fixes is kept by that provider for up to ${need('AI_PROVIDER_RETENTION_DAYS')} days (standard API retention, not zero-data retention).`,
      source: 'website/app/legal/_facts.js#AI_PROVIDER_RETENTION_DAYS',
      url: '/legal/privacy',
    }),
    fact({
      id: 'privacy.hosted_unsafe_modules',
      topic: 'privacy',
      subject: 'engine',
      names: ['hosted', 'mutation', 'chaos', 'run my code'],
      title: 'Modules the hosted engine never runs',
      text: `The hosted engine never runs these modules on our servers, because they would execute your code: ${need('HOSTED_UNSAFE_MODULES').join(', ')}. They run in your own CI or on your machine.`,
      source: 'website/app/legal/_facts.js#HOSTED_UNSAFE_MODULES',
      url: '/legal/privacy',
    }),
    fact({
      id: 'privacy.telemetry_opt_out',
      topic: 'privacy',
      subject: 'engine',
      names: ['telemetry', 'opt out', 'CLI'],
      title: 'Turning off CLI telemetry',
      text: `CLI telemetry is turned off with the environment variable ${need('TELEMETRY_OPT_OUT_ENV')}=1 or ${need('TELEMETRY_OPT_OUT_CONFIG')} in .gatetest.json.`,
      source: 'website/app/legal/_facts.js#TELEMETRY_OPT_OUT_ENV',
      url: '/legal/privacy',
    }),
    fact({
      id: 'legal.governing_law',
      topic: 'legal',
      subject: 'policy:terms',
      names: ['governing law', 'jurisdiction'],
      title: 'Governing law',
      text: `The Terms of Service are governed by the law of ${need('GOVERNING_LAW')}.`,
      source: 'website/app/legal/_facts.js#GOVERNING_LAW',
      url: '/legal/terms',
    }),
  ];
}

/** Recursively sort object keys so the JSON is byte-stable. */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]));
  }
  return value;
}

/** The sources, read from disk as they are now. */
function readSources() {
  return {
    TIERS: load(path.join(WEB_APP, 'lib', 'checkout-tiers.ts')).TIERS,
    noSlop: load(path.join(WEB_APP, 'lib', 'no-slop-gate-product.js')),
    stats: JSON.parse(fs.readFileSync(STATS_PATH, 'utf8')),
    refunds: load(path.join(WEB_APP, 'legal', 'refunds', 'refunds-content.ts')).DOC,
    legalPages: readLegalPages(),
    F: load(path.join(WEB_APP, 'legal', '_facts.js')),
  };
}

/**
 * The fact sheet for `sources` (default: the files on disk). Pure given its
 * sources, so a test can hand it a changed source and watch the sheet move.
 */
function buildFactSheet(sources = readSources()) {
  const facts = [
    ...tierFacts(sources.TIERS),
    ...noSlopFacts(sources.noSlop),
    ...moduleFacts(sources.stats),
    ...refundFacts(sources.refunds),
    legalIndexFact(sources.legalPages),
    ...legalFacts(sources.F),
  ];
  const ids = new Set();
  for (const f of facts) {
    if (ids.has(f.id)) throw new Error(`generate-support-facts: duplicate fact id ${f.id}`);
    ids.add(f.id);
  }
  // One definition per price: any dollar figure any source states must be
  // the price some tier is actually charged at. A policy page quoting an
  // old price fails the build here instead of reaching a customer.
  const prices = new Set([
    ...Object.values(sources.TIERS).map((t) => `money:${t.priceInCents / 100}`),
    `money:${sources.noSlop.NO_SLOP_GATE_USD_PER_MONTH}`,
  ]);
  for (const f of facts) {
    for (const token of f.claims) {
      if (token.startsWith('money:') && !prices.has(token)) {
        throw new Error(`generate-support-facts: ${f.source} states ${token}, which is no tier's price in checkout-tiers.ts`);
      }
      if (token.startsWith('money-other:') || token.startsWith('unreadable:')) {
        throw new Error(`generate-support-facts: ${f.source} states ${token} — every price is charged in US dollars, written in ASCII digits`);
      }
    }
  }
  return stable({
    schema: SCHEMA_VERSION,
    note: 'Generated by scripts/generate-support-facts.js from the sources each fact names. Do not hand-edit; run the script.',
    sources: [...new Set(facts.map((f) => f.source.split('#')[0]))].sort(),
    facts,
  });
}

/**
 * One fact per line: a source change shows in review as the one fact it
 * changed, and the file stays a few dozen lines however long the policy
 * text grows (the gate's per-file diff ceiling counts lines).
 */
function serialise(sheet) {
  const head = Object.keys(sheet).filter((k) => k !== 'facts')
    .map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(sheet[k])}`);
  const facts = sheet.facts.map((f) => `    ${JSON.stringify(f)}`).join(',\n');
  return `{\n${head.join(',\n')},\n  "facts": [\n${facts}\n  ]\n}\n`;
}

function main(argv) {
  const sheet = serialise(buildFactSheet());
  if (argv.includes('--check')) {
    const current = fs.existsSync(OUT_PATH) ? fs.readFileSync(OUT_PATH, 'utf8') : '';
    if (current !== sheet) {
      process.stderr.write(`${rel(OUT_PATH)} is stale — run: node scripts/generate-support-facts.js\n`);
      return 1;
    }
    process.stdout.write(`${rel(OUT_PATH)} is current\n`);
    return 0;
  }
  fs.writeFileSync(OUT_PATH, sheet);
  process.stdout.write(`wrote ${rel(OUT_PATH)}\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { buildFactSheet, readSources, serialise, OUT_PATH };
