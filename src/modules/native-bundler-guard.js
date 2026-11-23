/**
 * Native Bundler Guard — catches native Node addons in bundled projects.
 *
 * Native packages (those with `.node` binary files or `node-pre-gyp` builds)
 * cannot be bundled by bun --bundle, webpack, esbuild, or Rollup. The error
 * only surfaces at runtime — often in production — when the bundler either
 * silently omits the .node file or throws a `require.extensions['.node']`
 * error.
 *
 * This module:
 *   1. Detects bundling scripts in package.json (bun build, webpack, esbuild,
 *      rollup, tsup, ncc, pkg, nexe).
 *   2. Scans dependencies for known-native packages.
 *   3. Flags any native package present alongside a bundler script.
 *   4. Also flags `require('*.node')` calls in source (direct .node load).
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { makeAutoFix } = require('../core/ai-fix-engine');

// ─── well-known native packages ────────────────────────────────────────────

const NATIVE_PACKAGES = new Map([
  // Database
  ['better-sqlite3',     'Uses a compiled .node binary — cannot be bundled; keep as an external.'],
  ['libsql',             'LibSQL native addon — cannot be bundled; use external: ["libsql"] in your bundler config.'],
  ['sqlite3',            'SQLite native addon — cannot be bundled.'],
  ['mysql2',             'Contains optional native bindings — flag as external.'],
  ['bcrypt',             'bcrypt uses a native addon; consider bcryptjs (pure JS) if bundling.'],
  ['argon2',             'argon2 uses a native addon; cannot be bundled.'],
  ['@node-rs/argon2',    '@node-rs/argon2 is a native Rust addon — cannot be bundled.'],
  ['@node-rs/bcrypt',    '@node-rs/bcrypt is a native Rust addon — cannot be bundled.'],
  // Media / graphics
  ['sharp',              'sharp uses libvips native bindings — cannot be bundled; mark as external.'],
  ['canvas',             'canvas uses Cairo native bindings — cannot be bundled.'],
  ['@napi-rs/canvas',    '@napi-rs/canvas is a native addon — cannot be bundled.'],
  ['pdfkit',             'pdfkit uses optional native fs bindings.'],
  // Crypto / compression
  ['node-forge',         'node-forge may use native crypto — test carefully when bundling.'],
  ['zstd-napi',          'zstd-napi is a native Rust/NAPI addon — cannot be bundled.'],
  ['lzma-native',        'lzma-native uses native bindings — cannot be bundled.'],
  // System / OS
  ['fsevents',           'fsevents is macOS-only and native — exclude from non-macOS bundles.'],
  ['chokidar',           'chokidar depends on fsevents on macOS — mark as external when bundling for macOS targets.'],
  ['cpu-features',       'cpu-features is a native addon.'],
  ['node-gyp-build',     'node-gyp-build is a native build helper — presence indicates a native dependency.'],
  ['bindings',           'bindings resolves .node files — presence indicates a native dependency.'],
  // Electron
  ['electron',           'electron is not bundleable — it is the host runtime.'],
  ['@electron/remote',   '@electron/remote requires the electron host.'],
]);

// ─── bundler detection ─────────────────────────────────────────────────────

const BUNDLER_PATTERNS = [
  /\bbun\s+build\b/,
  /\bwebpack\b/,
  /\besbuild\b/,
  /\brollup\b/,
  /\btsup\b/,
  /\bncc\b/,
  /\bnexe\b/,
  /\bpkg\b.*\.js/,
  /\bparcel\s+build\b/,
  /\bvite\s+build\b/,
  /\bnext\s+build\b/,  // Next.js bundles server-side code
];

// ─── Next.js keeps these external by default ───────────────────────────────

/**
 * Next.js does not bundle the packages on its default `serverExternalPackages`
 * list into the server build; it `require`s them at runtime, so a native addon
 * on it is not "inlined into the bundle". SOURCE (measured 2026-11-21): the
 * file `dist/lib/server-external-packages.jsonc` of `next@16.4.5`
 * (`website/node_modules/next`), the list `next.config` option
 * `serverExternalPackages` (before Next 15: `experimental.serverComponentsExternalPackages`)
 * adds to. Read from this table, not from the scanned repo's node_modules,
 * which may be absent. Re-measure it when Next is upgraded.
 */
const NEXT_DEFAULT_EXTERNAL_PACKAGES = new Set([
  '@alinea/generated', '@appsignal/nodejs', '@aws-sdk/client-s3', '@aws-sdk/s3-presigned-post',
  '@blockfrost/blockfrost-js', '@highlight-run/node', '@huggingface/transformers',
  '@jpg-store/lucid-cardano', '@libsql/client', '@mikro-orm/core', '@mikro-orm/knex',
  '@node-rs/argon2', '@node-rs/bcrypt', '@prisma/client', '@react-pdf/renderer',
  '@sentry/profiling-node', '@sparticuz/chromium', '@sparticuz/chromium-min',
  '@statsig/statsig-node-core', '@swc/core', '@xenova/transformers', '@zenstackhq/runtime',
  'argon2', 'autoprefixer', 'aws-crt', 'bcrypt', 'better-sqlite3', 'canvas',
  'chromadb-default-embed', 'config', 'cpu-features', 'cypress', 'dd-trace', 'eslint', 'express',
  'firebase-admin', 'htmlrewriter', 'import-in-the-middle', 'isolated-vm', 'jest', 'jsdom', 'keyv',
  'libsql', 'mdx-bundler', 'mongodb', 'mongoose', 'newrelic', 'next-mdx-remote', 'next-seo',
  'node-cron', 'node-pty', 'node-web-audio-api', 'onnxruntime-node', 'oslo', 'pg', 'pino',
  'pino-pretty', 'pino-roll', 'playwright', 'playwright-core', 'postcss', 'prettier', 'prisma',
  'puppeteer', 'puppeteer-core', 'ravendb', 'require-in-the-middle', 'rimraf', 'sharp', 'shiki',
  'sqlite3', 'thread-stream', 'ts-morph', 'ts-node', 'typescript', 'vscode-oniguruma', 'webpack',
  'websocket', 'zeromq',
]);

const NEXT_CONFIG_FILES = ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts', 'next.config.mts'];

/** Packages named in `serverExternalPackages` / `serverComponentsExternalPackages` of next.config.*. */
function nextConfiguredExternals(projectRoot) {
  const out = new Set();
  for (const name of NEXT_CONFIG_FILES) {
    let src;
    try { src = fs.readFileSync(path.join(projectRoot, name), 'utf-8'); } catch { continue; }
    src = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s{};,])\/\/.*$/gm, '$1');
    const re = /\b(?:serverExternalPackages|serverComponentsExternalPackages)\s*:\s*\[([^\]]*)\]/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      for (const q of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) out.add(q[1]);
    }
  }
  return out;
}

/** Does any bundler script other than `next build` run? (Next's own exemption only covers Next's bundle.) */
function hasNonNextBundler(scripts) {
  const others = BUNDLER_PATTERNS.filter((re) => !/next/.test(re.source));
  return Object.values(scripts).some((s) => typeof s === 'string' && others.some((re) => re.test(s)));
}

function hasBundlerScript(scripts) {
  return Object.values(scripts).some(s =>
    typeof s === 'string' && BUNDLER_PATTERNS.some(re => re.test(s))
  );
}

function detectBundlerTools(scripts) {
  const tools = new Set();
  for (const s of Object.values(scripts)) {
    if (typeof s !== 'string') continue;
    if (/\bbun\s+build\b/.test(s))     tools.add('bun');
    if (/\bwebpack\b/.test(s))         tools.add('webpack');
    if (/\besbuild\b/.test(s))         tools.add('esbuild');
    if (/\brollup\b/.test(s))          tools.add('rollup');
    if (/\btsup\b/.test(s))            tools.add('tsup');
    if (/\bncc\b/.test(s))             tools.add('ncc');
    if (/\bnext\s+build\b/.test(s))    tools.add('next');
  }
  return [...tools];
}

// ─── module ────────────────────────────────────────────────────────────────


/**
 * Is `name` a whole path SEGMENT of `rel`? `rel.includes('node_modules')`
 * is a substring test — it also matches a directory merely CONTAINING the
 * word. Same mistake as `.includes('.git')` matching `.github`.
 */
function hasSegment(rel, name) {
  return typeof rel === 'string' && rel.split(/[\\/]+/).includes(name);
}

class NativeBundlerGuard extends BaseModule {
  constructor() {
    super('nativeBundlerGuard', 'Native Bundler Guard — catches native Node addons that cannot be bundled');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;

    const pkgPath = path.join(projectRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      result.addCheck('native-bundler-guard:no-package-json', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No package.json found — bundler guard skipped',
      });
      return;
    }

    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')); } catch {
      result.addCheck('native-bundler-guard:parse-error', true, { severity: 'info', notChecked: true, message: 'NOT CHECKED: could not parse package.json' });
      return;
    }

    const scripts = pkg.scripts || {};
    if (!hasBundlerScript(scripts)) {
      result.addCheck('native-bundler-guard:no-bundler', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No bundler scripts detected — native addon guard not applicable',
      });
      return;
    }

    const bundlerTools = detectBundlerTools(scripts);
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.optionalDependencies,
    };

    let issueCount = 0;
    // Next keeps its default list (and next.config's own list) external: the
    // exemption holds only when `next build` is the SOLE bundler in play.
    const nextOnly = Boolean(allDeps.next) && !hasNonNextBundler(scripts);
    const nextConfigured = nextOnly ? nextConfiguredExternals(projectRoot) : new Set();
    const externalByNext = [];

    for (const [pkg_name, warning] of NATIVE_PACKAGES) {
      if (allDeps[pkg_name]) {
        if (nextOnly && (NEXT_DEFAULT_EXTERNAL_PACKAGES.has(pkg_name) || nextConfigured.has(pkg_name))) {
          externalByNext.push(pkg_name);
          continue;
        }
        issueCount++;
        result.addCheck(`native-bundler-guard:${pkg_name}`, false, {
          severity: 'error',
          message: `Native package \`${pkg_name}\` found alongside bundler (${bundlerTools.join(', ')}). ${warning}`,
          file: 'package.json',
          fix: `Add \`${pkg_name}\` to the \`external\` array in your ${bundlerTools[0] || 'bundler'} config so it is not inlined into the bundle.`,
          autoFix: makeAutoFix(
            pkgPath,
            'native-bundler-guard',
            `${pkg_name} is a native package that cannot be bundled`,
            undefined,
            `Add "${pkg_name}" to the external array in your bundler config`
          ),
        });
      }
    }

    // Also scan source for require('*.node')
    const jsFiles = this._collectFiles(projectRoot, ['.js', '.ts', '.mjs', '.cjs']);
    for (const file of jsFiles) {
      const rel = repoRelative(projectRoot, file);
      if (hasSegment(rel, 'node_modules')) continue;
      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }

      let m;
      const re = /require\s*\(\s*['"`][^'"]+\.node['"`]\s*\)/g;
      while ((m = re.exec(content)) !== null) {
        const lineNo = content.slice(0, m.index).split(/\r?\n/).length;
        issueCount++;
        result.addCheck(`native-bundler-guard:dot-node:${rel}:${lineNo}`, false, {
          severity: 'error',
          message: `Direct \`.node\` binary load in \`${rel}:${lineNo}\` cannot be bundled`,
          file: rel,
          line: lineNo,
          fix: 'Remove the .node require or mark this file as a bundler external.',
          autoFix: makeAutoFix(file, 'native-bundler-guard:dot-node', `Direct .node binary load cannot be bundled`, lineNo, 'Mark this module as external in your bundler config'),
        });
      }
    }

    // Always say what was examined: a diff-scoped run drops a finding anchored in an
    // unchanged package.json, and a module left with zero checks reads "produced no checks".
    const kept = externalByNext.length > 0
      ? `; ${externalByNext.join(', ')} kept external by Next.js (default serverExternalPackages or next.config)`
      : '';
    result.addCheck('native-bundler-guard:examined', true, {
      severity: 'info',
      evidence: true,
      message: issueCount === 0
        ? `No native packages found alongside bundler (${bundlerTools.join(', ')})${kept}`
        : `Examined package.json dependencies against ${NATIVE_PACKAGES.size} known native packages (${bundlerTools.join(', ')})${kept}`,
    });
  }
}

module.exports = NativeBundlerGuard;
