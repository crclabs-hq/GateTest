#!/usr/bin/env node
'use strict';
/**
 * Generates website/app/data/pack-catalog.json from packs/<id>/pack.json
 * (one definition, imported; CLAUDE.md "generated over typed").
 *
 * Deliberately copies no rule, `standing` or `defaultVerdict`: a pack's own
 * verdict claims are not measured and must never reach public copy.
 *
 * Usage: node scripts/generate-pack-catalog.js [--check] [--root <dir>] [--out <file>]
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const INPUT_LABELS = {
  'js-ts': 'JavaScript / TypeScript',
  php: 'PHP',
  sql: 'SQL migrations',
  terraform: 'Terraform',
  'ci-yaml': 'CI workflows',
  lockfile: 'Lockfiles',
  go: 'Go',
  rust: 'Rust',
  java: 'Java',
  python: 'Python',
  csharp: 'C#',
  cyclonedx: 'CycloneDX SBOM',
};

/** The one place a pack id becomes a category tag (never typed in the page). */
const CATEGORIES = [
  [/^wordpress-/, 'WordPress'],
  [/^cloud-/, 'Cloud'],
  [/release/, 'Release'],
  [/^tech-dd/, 'Due diligence'],
  [/^mergers-/, 'Due diligence'],
  [/supply-chain-posture/, 'Supply chain'],
  [/oci|agent/, 'Containers'],
  [/appsec|app-rescue|posture/, 'AppSec'],
];
const categoryFor = (id) => (CATEGORIES.find(([re]) => re.test(id)) || [null, 'Audit'])[1];

const REPORT_LABELS = { md: 'Markdown', html: 'HTML', json: 'JSON', sarif: 'SARIF', cyclonedx: 'CycloneDX' };

/**
 * Reviewed public copy, keyed by pack id. A pack's own description is never
 * published as written: it can name frameworks and claims that are not sold.
 * `sourceSha256` is the sha256 of the pack.json name, a newline and the description this text was
 * reviewed against; if the description changes, generation fails until the
 * public copy is reviewed again.
 */
const PUBLIC_DESCRIPTIONS = {
  'ai-app-rescue': {
    sourceSha256: "39dc9282ac09b59c9a6d39b38bedf062f0a36eee9581df6c48afc75e194c19c3",
    name: "AI-Built App Pre-Launch Audit",
    situation: "We built it fast with AI and launch next week",
    text: "Offline checks for rapidly built full-stack web apps (Next.js, Express, Supabase, Firebase, Prisma): AST and taint analysis, SQL migration review, and a plain-English pre-launch readiness scorecard."
  },
  'cloud-iac-supply-chain': {
    sourceSha256: "ee8446cfc66880d77d3e442c9816d141d719a212322a8d4eebd7329408f794a4",
    name: "Cloud IaC and Supply-Chain Audit",
    situation: "Our infrastructure is Terraform and Kubernetes",
    text: "Offline audit of cloud infrastructure and supply chain: Terraform, Kubernetes, SQL row-level-security migrations, and npm, PyPI, PHP, Go and Rust manifests."
  },
  'compliance-posture': {
    sourceSha256: "b0d11aad995b7341bb842acff5e3f03d46071b9599aa95ffff32b5078ad41701",
    name: "Security Posture Audit",
    situation: "A customer wants evidence before they sign",
    text: "Offline posture audit for WordPress and other systems: HTTP, TLS and exposed-file snapshots, wp-config hardening, signed scope-of-engagement checks, and correlation with external SARIF results."
  },
  'polyglot-appsec': {
    sourceSha256: "af6439d6f11584603dff030903361111987bb1e00c3672e5f2448aac23e8eee8",
    name: "Polyglot Application Security Audit",
    situation: "We ship services in Go, Java, Python or Rust",
    text: "Offline application security audit across Go, Rust, Java, C#/.NET, Python and JavaScript/TypeScript, using AST and control-flow analysis with reports for engineers and for executives."
  },
  'sovereign-release-attestation': {
    sourceSha256: "188bc36f1a379ea7e446cc81de02db4bf393c0e01ee91bd8ecb440c70b42da09",
    name: "Release Attestation and SIEM Export",
    situation: "We need a signed record of every release",
    text: "Offline release-gate checks: JS/TS taint analysis, symbol-level VEX reachability, SARIF regression diffing, signed attestation and ledger checks, trend diffing, executive scorecards, PR comments and SIEM exports."
  },
  'tech-dd-license': {
    sourceSha256: "42d04ac1072537d980a311f1dcdbaf984cac6ba30fdbfdb7240ee715a7ef4333",
    name: "M&A Technical Due Diligence and License Review",
    situation: "We are buying a company and need its code checked",
    text: "Offline technical due-diligence review for acquisitions: transitive copyleft license contamination with dependency paths, CycloneDX SBOM and AIBOM, reachable CVEs, and an executive data-room dossier."
  },
  'wordpress-agency': {
    sourceSha256: "1a1378fec6fee61e044d3762c144d6392d11b54a68044828a7f825a2b2a2667c",
    name: "WordPress Plugin Pre-Deploy Check",
    situation: "We deploy WordPress plugins for clients",
    text: "Offline WordPress plugin release checks: previous-release versus new-release supply-chain diff, and Composer dependency and license review across a fleet."
  },
  'wordpress-plugin-cert': {
    sourceSha256: "33cb83a12a26b5164200ea8578db2b6a2baa8284304bdb3ae30099075a9824a1",
    name: "WordPress Plugin Pre-Release Check",
    situation: "We ship a plugin to WordPress.org",
    text: "WordPress.org plugin pre-release check: PHP AST security analysis, release hygiene, previous-release diff review and GPL license compatibility."
  },
  'enterprise-supply-chain-posture': {
    sourceSha256: "37f7595f0be078e6865af76edfd2ee630450c54099ee4aa1dc6e405ef7c3a143",
    name: "Supply-Chain and Web Posture Scorecard",
    situation: "Our security lead wants one scorecard before each release",
    text: "Offline checks of web server security headers (CORS, CSP and HSTS on Next.js, Nginx, Caddy and Apache), staging release integrity, the package supply chain and developer editor extensions, rolled up into one executive scorecard."
  },
  'mergers-dataroom': {
    sourceSha256: "e6be902b624ec3ced1a4ae86bba9a135bff7b959904c7b652a4fea992fd92434",
    name: "M&A Data Room and Board Brief",
    situation: "Our lawyers need the code ready for a deal data room",
    text: "Offline technical due diligence for a transaction: transitive copyleft license paths, CycloneDX 1.6 attribution notices, a data-room manifest for counsel and a briefing for the board."
  },
  'sovereign-oci-agent-zero-trust': {
    sourceSha256: "8a081d398f9cd5535646711df660e45c67ea64ae5c1d708bf558fd85174de51f",
    name: "Container and AI Agent Egress Audit",
    situation: "Our containers and AI agents must never phone home",
    text: "Offline checks of Dockerfile and Compose hardening, the network-egress policies of AI agents and MCP servers, and an incident-readiness dossier for the EU Cyber Resilience Act."
  },
  'sovereign-ai-risk-dossier': {
    sourceSha256: "334b94ab8ea02c15affd995aa0e9106a9067bdb0e5bf8d5642a75e42e1196eac",
    name: "AI Model Inventory and Agent-Policy Audit",
    situation: "We need to show what AI our software uses and what our agents may do",
    text: "Offline audit of the AI in a codebase: an inventory of models, weights, prompts and agent manifests, least-privilege checks on agent policies, conformity readiness, an incident-readiness dossier and a board risk brief."
  }
};

function publicCopy(p) {
  const entry = PUBLIC_DESCRIPTIONS[p.id];
  if (!entry) throw new Error('pack-catalog: pack ' + p.id + ' has no reviewed public copy; add it to PUBLIC_DESCRIPTIONS');
  const hash = crypto.createHash('sha256').update(String(p.name) + '\n' + String(p.description)).digest('hex');
  if (hash !== entry.sourceSha256) {
    throw new Error('pack-catalog: pack ' + p.id + ' pack.json name or description changed; review its public copy');
  }
  return { name: entry.name, situation: entry.situation, description: entry.text };
}

function buildCatalog(root) {
  const packsDir = path.join(root, 'packs');
  const ids = fs.readdirSync(packsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== '_sdk' && fs.existsSync(path.join(packsDir, d.name, 'pack.json')))
    .map((d) => d.name)
    .sort();
  const packs = ids.map((dir) => {
    const p = JSON.parse(fs.readFileSync(path.join(packsDir, dir, 'pack.json'), 'utf8'));
    return {
      id: p.id,
      version: p.version,
      category: categoryFor(p.id),
      ...publicCopy(p),
      ruleCount: Array.isArray(p.rules) ? p.rules.length : 0,
      // Rule id, CWE and title only: a pack's self-declared standing and default verdict are not published
      // (Phase 1: the measured ledger decides blocking, not the manifest).
      rules: (Array.isArray(p.rules) ? p.rules : []).map((r) => ({ id: r.id, cwe: r.cwe || null, title: r.title })),
      inputs: (p.requiredCoreParsers || []).map((x) => INPUT_LABELS[x] || x),
      reports: (p.reportTemplates || []).map((x) => REPORT_LABELS[x] || String(x).toUpperCase()),
      zeroEgress: p.zeroEgress === true,
    };
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // One rule per line keeps the file reviewable and under the prSize ceiling.
  const rows = packs.map(({ rules, ...rest }) => {
    const body = JSON.stringify(rest, null, 2).split('\n').slice(0, -1).join('\n');
    return `${body.split('\n').map((l) => `    ${l}`).join('\n')},\n      "rules": [\n${rules.map((r) => `        ${JSON.stringify(r)}`).join(',\n')}\n      ]\n    }`;
  });
  return `{\n  "generatedFrom": "packs/*/pack.json",\n  "packs": [\n${rows.join(',\n')}\n  ]\n}\n`;
}

function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const root = path.resolve(arg('--root') || path.join(__dirname, '..'));
  const out = path.resolve(arg('--out') || path.join(__dirname, '..', 'website', 'app', 'data', 'pack-catalog.json'));
  let text;
  try {
    text = buildCatalog(root);
  } catch (err) {
    process.stderr.write(err.message + '\n');
    return 1;
  }
  if (argv.includes('--check')) {
    const have = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null;
    if (have === text) return 0;
    process.stderr.write(`pack-catalog: ${out} differs from packs/*/pack.json; run node scripts/generate-pack-catalog.js\n`);
    return 1;
  }
  fs.writeFileSync(out, text);
  process.stdout.write(`wrote ${out}\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { buildCatalog, INPUT_LABELS };
