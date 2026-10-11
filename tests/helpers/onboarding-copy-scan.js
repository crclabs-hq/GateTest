'use strict';

/**
 * Onboarding copy scanner (docs/onboarding-audit/05-synthesis.md §6 and
 * §8 PR 1), used by tests/onboarding-copy-guard.test.js.
 *
 * What a visitor reads between landing and a first gated PR must obey the
 * copy rules: no red/orange/amber/yellow/green colour utilities (severity
 * is shape, fill, weight and label), no AI vendor or model names, and no
 * typed number that should be rendered from data — a percentage, a
 * repository count or a duration. The scanner counts offenders per file
 * and per category; the test holds those counts to a baseline that may
 * only go down.
 *
 * A line that is a deliberate exception (a retention policy such as
 * "48 h", not a measured time) carries `copy-guard-ok: <reason>` in a
 * comment on that line or the line above. The reason is mandatory.
 */
const fs = require('node:fs');
const path = require('node:path');
const { FORBIDDEN, GLOBAL_ALLOW, stripIdentifiers } = require('./vendor-names');

const ROOT = path.resolve(__dirname, '..', '..');

// Every surface of the onboarding journey: landing, scanner, sign-in,
// dashboard, the App's install pages, the site scanner, the quickstart and
// the connect pages once they exist, plus the shared chrome and the
// components those pages render.
const SCOPE_DIRS = [
  'website/app/preview/_components',
  'website/app/components/v2', // the landing's sections (Pricing, Rail, Numbers, …) live here
  'website/app/playground',
  'website/app/scan',
  'website/app/login',
  'website/app/dashboard',
  'website/app/github',
  'website/app/web',
  'website/app/quickstart',
  'website/app/connect',
];
const SCOPE_FILES = [
  'website/app/page.tsx',
  ...['SiteChrome.tsx', 'Navbar.tsx', 'Footer.tsx', 'site-nav.ts', 'ThemeToggle.tsx', 'ChatWidget.tsx',
    'PasswordAuthShell.tsx', 'ScanFeedback.tsx', 'FindingsPanel.tsx', 'FindingWrong.tsx', 'UsageMeter.tsx',
    'SiblingProducts.tsx', 'NotifySignup.tsx', 'LiveScanTerminal.tsx', 'UrlScanFlow.tsx',
    'url-scan-flow-cards.tsx', 'url-scan-flow-progress.tsx', 'url-scan-flow-export.tsx']
    .map((f) => `website/app/components/${f}`),
];
const SCAN_EXT = /\.(tsx?|jsx?)$/;

// Colour: Tailwind palette utilities in the forbidden hues, the semantic
// danger/warning/error utilities, and the matching CSS custom properties.
// `success` is not listed: it is the pass state, and pointing that token at
// the accent is a token change, not a usage change.
const UTIL = '(?:text|bg|border(?:-[trblxyse])?|ring(?:-offset)?|from|via|to|fill|stroke|outline|decoration|divide|shadow|accent|caret|placeholder)';
const COLOUR = [
  new RegExp(`\\b${UTIL}-(?:red|orange|amber|yellow|rose|green|emerald|lime)-\\d{2,3}\\b`, 'g'),
  new RegExp(`\\b${UTIL}-(?:danger|warning|error|warn|bad)\\b`, 'g'),
  /var\(--(?:danger|warning|v2-bad|v2-warn|color-danger|color-warning)\)/g,
];
// A typed percentage in prose: "94.1%", "99 percent".
const PERCENT = /(?<![\w.$[-])\d{1,3}(?:\.\d+)?\s?(?:%|percent\b)/g;
// A typed repository count: "19 pinned repositories", "on 5 repos".
const REPO_COUNT = /(?<![\w.$-])\d[\d,]*\+?\s+(?:[A-Za-z-]+\s+){0,3}?(?:repos|repositories|repository|repo)\b/gi;
// A typed duration: "3.1 s", "< 60 s", "under 10 seconds", "3 min". Days are
// policy (a trial, a retention window), not a measured time, and stay out.
const DURATION = /(?<![\w.$-])\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?)\b(?![-\w])/g;

/**
 * Presentational code that legitimately holds numbers with units: class
 * lists, inline styles, SVG geometry, Tailwind arbitrary values, CSS
 * functions and transition timings. Blanked before the number rules run;
 * colour rules run on the raw line, because class lists are where they live.
 */
const PRESENTATIONAL = [
  /\b(?:className|style|width|height|x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|offset|d|viewBox|transform|points|strokeWidth|strokeDasharray|stopColor|sizes|fill|stroke)=(?:"[^"]*"|'[^']*'|\{[^}]*\})/g,
  /\b(?:width|height|minWidth|maxWidth|minHeight|maxHeight|left|right|top|bottom|inset|flexBasis|transform|transition|animation|animationDuration|animationDelay|transitionDuration|backgroundSize|backgroundPosition|gridTemplateColumns)\s*:\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[\d.]+)/g,
  /\[[^\]\s]*\]/g,
  /\b(?:calc|translate[XYZ]?|scale|rotate|linear-gradient|radial-gradient|conic-gradient|color-mix|rgba?|hsla?|cubic-bezier)\([^)]*\)/g,
];

/**
 * Blank comments while keeping every newline, so line numbers survive. Only
 * comment shapes that start a line or follow a statement character are
 * treated as comments; `//` inside a URL in a string is left alone.
 */
function stripComments(src) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return src
    .replace(/^﻿/, ' ') // a BOM would hide a line-1 comment from the `^` anchors
    .replace(/^[ \t]*\{?\/\*[\s\S]*?\*\/\}?/gm, blank)
    .replace(/([;{}(,>])([ \t]*\{?\/\*[\s\S]*?\*\/\}?)/g, (_, pre, c) => pre + blank(c))
    .replace(/^[ \t]*\/\/[^\n]*/gm, blank)
    .replace(/([;{}(,])([ \t]*\/\/[^\n]*)/g, (_, pre, c) => pre + blank(c));
}

function neutraliseVendors(line) {
  let s = line;
  for (const a of GLOBAL_ALLOW) s = s.split(a).join(' ');
  return stripIdentifiers(s);
}

function blankPresentational(line) {
  return PRESENTATIONAL.reduce((s, re) => s.replace(re, ' '), line);
}

// The exception marker, with a reason that starts with a word character.
const EXEMPT = /copy-guard-ok:\s*\w/;

/** Offenders in one source text, as if it lived at `rel`. */
function scanSource(rel, src) {
  const raw = src.split('\n');
  const lines = stripComments(src).split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (EXEMPT.test(raw[i]) || (i > 0 && EXEMPT.test(raw[i - 1]))) return;
    const add = (category, m) => out.push({ rel, line: i + 1, category, match: m, text: raw[i].trim().slice(0, 140) });
    for (const re of COLOUR) for (const m of line.match(re) || []) add('colour', m);
    const vendor = neutraliseVendors(line).match(new RegExp(FORBIDDEN.source, 'gi'));
    for (const m of vendor || []) add('vendor', m);
    const prose = blankPresentational(line);
    for (const m of prose.match(PERCENT) || []) add('percent', m);
    for (const m of prose.match(REPO_COUNT) || []) add('repo-count', m);
    for (const m of prose.match(DURATION) || []) add('duration', m);
  });
  return out;
}

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** Repo-relative paths in scope, sorted. Directories that do not exist yet (connect) add nothing. */
function scopeFiles(root = ROOT) {
  const files = new Set();
  for (const d of SCOPE_DIRS) {
    const abs = path.join(root, d);
    if (!fs.existsSync(abs)) continue;
    for (const f of walk(abs, [])) {
      const rel = path.relative(root, f).replace(/\\/g, '/');
      if (SCAN_EXT.test(rel)) files.add(rel);
    }
  }
  for (const f of SCOPE_FILES) if (fs.existsSync(path.join(root, f))) files.add(f);
  return [...files].sort();
}

/** Every offender in scope. */
function scanScope(root = ROOT) {
  return scopeFiles(root).flatMap((rel) => scanSource(rel, fs.readFileSync(path.join(root, rel), 'utf8')));
}

/** `{ "<file>": { "<category>": n } }`, files and categories sorted, zeros left out. */
function countByFile(offenders) {
  const counts = {};
  for (const o of offenders) {
    counts[o.rel] = counts[o.rel] || {};
    counts[o.rel][o.category] = (counts[o.rel][o.category] || 0) + 1;
  }
  const sorted = {};
  for (const rel of Object.keys(counts).sort()) {
    sorted[rel] = {};
    for (const c of Object.keys(counts[rel]).sort()) sorted[rel][c] = counts[rel][c];
  }
  return sorted;
}

function total(counts) {
  return Object.values(counts).reduce((n, byCat) => n + Object.values(byCat).reduce((a, b) => a + b, 0), 0);
}

/**
 * Compare measured counts with the baseline. `grew` is a new offender (the
 * failure that matters); `shrank` is an offender fixed without lowering the
 * baseline, which must be lowered in the same change so the slack cannot be
 * spent later.
 */
function compareToBaseline(counts, baseline) {
  const grew = [];
  const shrank = [];
  const keys = new Set([...Object.keys(counts), ...Object.keys(baseline)]);
  for (const rel of [...keys].sort()) {
    const cats = new Set([...Object.keys(counts[rel] || {}), ...Object.keys(baseline[rel] || {})]);
    for (const cat of [...cats].sort()) {
      const now = (counts[rel] || {})[cat] || 0;
      const pinned = (baseline[rel] || {})[cat] || 0;
      if (now > pinned) grew.push({ rel, category: cat, now, pinned });
      else if (now < pinned) shrank.push({ rel, category: cat, now, pinned });
    }
  }
  return { grew, shrank };
}

module.exports = {
  ROOT, SCOPE_DIRS, SCOPE_FILES,
  stripComments, scanSource, scopeFiles, scanScope, countByFile, total, compareToBaseline,
};
