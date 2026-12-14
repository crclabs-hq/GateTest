/**
 * Dependencies Module — polyglot dependency hygiene & supply-chain scanner
 * (manifests, lockfile drift, typosquats, install scripts, extension entry points, agent hooks).
 * Zero network calls (nothing is installed or executed); advisories live in cve-feed.js.
 */

const fs = require('fs');
const { failureDetails } = require('../core/diagnostic');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { parseBunLock } = require('../core/lockfiles/bun-lock');
const { checkTyposquat } = require('../core/supply-chain/typosquat');
const { scanInstallScripts, createDetonationCache } = require('../core/supply-chain/install-scripts');
const { scanExtensionsAndAgentHooks } = require('../core/supply-chain-extensions-hooks');
const { npmLockDrift, yarnLockDrift, pnpmLockDrift } = require('../core/supply-chain/lockfile-drift');
const { presentButUnread } = require('../core/tree-coverage');
const { parsePolicy, judge, lockfilePackages, manifestPackages, LOCKFILES } = require('../core/supply-chain/policy');

// ---------------------------------------------------------------------------
// Known-bad package catalog (curated, static — NO network calls).
// Keep this SHORT and HIGH-CONFIDENCE. The security module handles CVEs.
// ---------------------------------------------------------------------------
const DEPRECATED_PACKAGES = {
  // npm
  'request': 'Deprecated 2020 — use node:fetch, undici, or axios',
  'request-promise': 'Deprecated — parent `request` is deprecated',
  'request-promise-native': 'Deprecated — parent `request` is deprecated',
  'left-pad': 'Infamous supply-chain risk — use String.prototype.padStart',
  'node-uuid': 'Renamed — use `uuid`',
  'istanbul': 'Use `nyc` or `c8`',
  'tslint': 'Deprecated 2019 — migrate to ESLint + @typescript-eslint',
  'bower': 'Deprecated — use npm/yarn/pnpm',
  'grunt': 'Effectively abandoned — use npm scripts or a modern bundler',
  'gulp': 'Maintenance mode only — prefer npm scripts',
  // python
  'distribute': 'Merged back into setuptools — remove',
  'nose': 'Dead since 2015 — use pytest',
  // ruby
  'rvm': 'Prefer rbenv or asdf',
  // php
  'phpunit/php-invoker': 'Abandoned',
};

// Flag `"*"` or `"latest"` version specifiers.
const WILDCARD_SPECIFIERS = new Set(['*', 'latest', '', 'x', 'x.x', 'x.x.x']);

// Patterns that indicate a git/tarball dependency where a registry pin
// would usually be preferable.
const NON_REGISTRY_PATTERN = /^(git\+|git:|https?:|file:|link:|ssh:|github:|gitlab:|bitbucket:)/i;

class DependenciesModule extends BaseModule {
  constructor() {
    super('dependencies', 'Dependencies — supply-chain hygiene across package.json, requirements.txt, go.mod, Cargo.toml, Gemfile, composer.json, pom.xml, build.gradle');
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    const manifests = this._discoverManifests(projectRoot);
    this._checkPolicy(manifests, projectRoot, config, result);
    const extHooks = this._checkExtensionsAndAgentHooks(projectRoot, result);

    if (manifests.length === 0) {
      if (extHooks.checkedTargets === 0 && extHooks.findings.length === 0 && extHooks.unparsedFiles.length === 0) {
        result.addCheck('dependencies:no-manifests', true, {
          severity: 'info', notApplicable: true, message: 'No dependency manifests found — skipping',
        });
      }
      return;
    }

    result.addCheck('dependencies:scanning', true, {
      severity: 'info',
      message: `Scanning ${manifests.length} manifest file(s): ${manifests.map((m) => m.kind).join(', ')}`,
    });

    // Doctrine 6: a clean result here is hygiene only, never an advisory scan.
    result.addCheck('dependencies:advisories:not-checked', true, {
      severity: 'info',
      message: 'known-vulnerability advisories: not checked by this module',
    });

    for (const manifest of manifests) {
      try {
        this._checkManifest(manifest, projectRoot, result);
      } catch (err) {
        result.addCheck(`dependencies:parse-error:${manifest.kind}:${manifest.rel}`, false, {
          severity: 'warning',
          file: manifest.rel,
          ...failureDetails(`Could not parse ${manifest.rel}, so its dependencies were not checked.`, err),
        });
      }
    }

    // Summary roll-up
    const deprecatedCount = result.checks.filter((c) => c.name.startsWith('dependencies:deprecated:')).length;
    const wildcardCount = result.checks.filter((c) => c.name.startsWith('dependencies:wildcard:')).length;
    const lockfileMissing = result.checks.filter((c) => c.name.startsWith('dependencies:no-lockfile:')).length;

    result.addCheck('dependencies:summary', true, {
      severity: 'info',
      message: `Dependencies scan: ${manifests.length} manifests, ${deprecatedCount} deprecated, ${wildcardCount} wildcard pins, ${lockfileMissing} missing lockfile(s)`,
    });
  }

  // -------------------------------------------------------------------------
  // Manifest discovery
  // -------------------------------------------------------------------------

  _discoverManifests(projectRoot) {
    const out = [];
    const candidates = [
      { file: 'package.json', kind: 'npm', lockfiles: ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'] },
      { file: 'requirements.txt', kind: 'pip' },
      { file: 'Pipfile', kind: 'pipenv', lockfiles: ['Pipfile.lock'] },
      { file: 'pyproject.toml', kind: 'pyproject', lockfiles: ['poetry.lock', 'uv.lock'] },
      { file: 'go.mod', kind: 'go', lockfiles: ['go.sum'] },
      { file: 'Cargo.toml', kind: 'cargo', lockfiles: ['Cargo.lock'] },
      { file: 'Gemfile', kind: 'bundler', lockfiles: ['Gemfile.lock'] },
      { file: 'composer.json', kind: 'composer', lockfiles: ['composer.lock'] },
      { file: 'pom.xml', kind: 'maven' },
      { file: 'build.gradle', kind: 'gradle' },
      { file: 'build.gradle.kts', kind: 'gradle' },
    ];

    for (const c of candidates) {
      const full = path.join(projectRoot, c.file);
      if (fs.existsSync(full)) {
        const content = fs.readFileSync(full, 'utf-8');
        out.push({ ...c, rel: c.file, full, content });
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Dispatch by manifest kind
  // -------------------------------------------------------------------------

  _checkManifest(manifest, projectRoot, result) {
    switch (manifest.kind) {
      case 'npm': return this._checkNpm(manifest, projectRoot, result);
      case 'pip': return this._checkPip(manifest, result);
      case 'pipenv': return this._checkPipenv(manifest, projectRoot, result);
      case 'pyproject': return this._checkPyproject(manifest, projectRoot, result);
      case 'go': return this._checkGoMod(manifest, projectRoot, result);
      case 'cargo': return this._checkCargo(manifest, projectRoot, result);
      case 'bundler': return this._checkGemfile(manifest, projectRoot, result);
      case 'composer': return this._checkComposer(manifest, projectRoot, result);
      case 'maven': return this._checkMaven(manifest, result);
      case 'gradle': return this._checkGradle(manifest, result);
      default: return;
    }
  }

  // -------------------------------------------------------------------------
  // npm / package.json
  // -------------------------------------------------------------------------

  _checkNpm(manifest, projectRoot, result) {
    const pkg = JSON.parse(manifest.content);
    const prod = pkg.dependencies || {};
    const dev = pkg.devDependencies || {};
    const peer = pkg.peerDependencies || {};
    const optional = pkg.optionalDependencies || {};

    this._checkLockfile(manifest, projectRoot, result);
    this._checkLockfileDrift(pkg, manifest, projectRoot, result);
    this._checkInstallScripts(projectRoot, result);

    for (const block of [
      ['dependencies', prod],
      ['devDependencies', dev],
      ['peerDependencies', peer],
      ['optionalDependencies', optional],
    ]) {
      const [blockName, deps] = block;
      for (const [name, spec] of Object.entries(deps)) {
        this._flagPackage({ ecosystem: 'npm', name, spec, manifest, blockName, result });
      }
    }

    // Duplicate prod+dev declaration
    for (const name of Object.keys(prod)) {
      if (name in dev) {
        result.addCheck(`dependencies:duplicate:${manifest.kind}:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          message: `"${name}" is declared in BOTH dependencies and devDependencies — pick one`,
          suggestion: 'Delete the devDependencies entry if it ships to production; otherwise delete the dependencies entry.',
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // pip / requirements.txt
  // -------------------------------------------------------------------------

  _checkPip(manifest, result) {
    const ecosystem = 'pypi';
    const lines = manifest.content.split(/\r?\n/);
    let lineNo = 0;
    let hasAnyPin = false;
    for (const rawLine of lines) {
      lineNo += 1;
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('-')) continue;

      // Strip inline comment
      const noComment = line.split('#')[0].trim();
      if (!noComment) continue;

      // Match `name[extras]<op>version`
      const m = noComment.match(/^([A-Za-z0-9_.-]+)(\[[^\]]+\])?\s*([=<>!~]=?.*)?$/);
      if (!m) continue;
      const name = m[1];
      const spec = (m[3] || '').trim();

      if (!spec) {
        result.addCheck(`dependencies:wildcard:pip:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          line: lineNo,
          message: `"${name}" has no version pin — use == for reproducible installs`,
          suggestion: `Pin with ==X.Y.Z, or use a lockfile (pip-compile / uv lock).`,
        });
      } else if (spec.startsWith('==')) {
        hasAnyPin = true;
      }

      this._flagTyposquat(ecosystem, name, spec, manifest, 'requirements', result, lineNo);

      if (DEPRECATED_PACKAGES[name.toLowerCase()]) {
        result.addCheck(`dependencies:deprecated:pip:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          line: lineNo,
          message: `"${name}" is deprecated — ${DEPRECATED_PACKAGES[name.toLowerCase()]}`,
        });
      }
    }

    if (!hasAnyPin) {
      result.addCheck(`dependencies:no-pins:pip:${manifest.rel}`, false, {
        severity: 'info',
        file: manifest.rel,
        message: 'requirements.txt has no pinned versions — builds are non-reproducible',
        suggestion: 'Use pip-compile, uv, or equivalent to generate pinned requirements.',
      });
    }
  }

  _checkPipenv(manifest, projectRoot, result) {
    this._checkLockfile(manifest, projectRoot, result);
    const content = manifest.content;
    // Rough TOML scan for `name = "*"` style deps
    const packagesMatch = content.match(/\[packages\][\s\S]*?(?=\n\[|$)/);
    const section = packagesMatch ? packagesMatch[0] : '';
    const deps = [...section.matchAll(/^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/gm)];
    for (const [, name, spec] of deps) {
      if (WILDCARD_SPECIFIERS.has(spec.trim())) {
        result.addCheck(`dependencies:wildcard:pipenv:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          message: `"${name} = "${spec}"" is a wildcard — Pipfile.lock should pin but the Pipfile shouldn't brag about it`,
        });
      }
      if (DEPRECATED_PACKAGES[name.toLowerCase()]) {
        result.addCheck(`dependencies:deprecated:pipenv:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          message: `"${name}" is deprecated — ${DEPRECATED_PACKAGES[name.toLowerCase()]}`,
        });
      }
    }
  }

  _checkPyproject(manifest, projectRoot, result) {
    this._checkLockfile(manifest, projectRoot, result);
    const content = manifest.content;
    const deps = [...content.matchAll(/^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/gm)];
    for (const [, name, spec] of deps) {
      if (WILDCARD_SPECIFIERS.has(spec.trim())) {
        result.addCheck(`dependencies:wildcard:pyproject:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          message: `"${name} = "${spec}"" is a wildcard — pin the version`,
        });
      }
      if (DEPRECATED_PACKAGES[name.toLowerCase()]) {
        result.addCheck(`dependencies:deprecated:pyproject:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          message: `"${name}" is deprecated — ${DEPRECATED_PACKAGES[name.toLowerCase()]}`,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Go / go.mod
  // -------------------------------------------------------------------------

  _checkGoMod(manifest, projectRoot, result) {
    this._checkLockfile(manifest, projectRoot, result);
    const lines = manifest.content.split(/\r?\n/);
    let lineNo = 0;
    let inRequireBlock = false;

    for (const raw of lines) {
      lineNo += 1;
      const line = raw.trim();
      if (line.startsWith('require (')) { inRequireBlock = true; continue; }
      if (inRequireBlock && line === ')') { inRequireBlock = false; continue; }

      let dep = null;
      if (inRequireBlock && line && !line.startsWith('//')) {
        // `golang.org/x/net v0.17.0` or `foo/bar v0.0.0-20240101-abc // indirect`
        const m = line.match(/^([^\s]+)\s+(v[^\s]+)/);
        if (m) dep = { name: m[1], spec: m[2] };
      } else if (line.startsWith('require ')) {
        const m = line.match(/^require\s+([^\s]+)\s+(v[^\s]+)/);
        if (m) dep = { name: m[1], spec: m[2] };
      }

      if (dep) {
        // v0.0.0 pseudo-versions are a supply-chain smell if unpinned via commit SHA.
        if (/^v0\.0\.0-\d+-[a-f0-9]+$/.test(dep.spec)) {
          result.addCheck(`dependencies:pseudo-version:go:${dep.name}`, false, {
            severity: 'info',
            file: manifest.rel,
            line: lineNo,
            message: `"${dep.name}" pinned to a pseudo-version (${dep.spec}) — OK for modules without releases, but confirm this is intentional`,
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Cargo / Cargo.toml
  // -------------------------------------------------------------------------

  _checkCargo(manifest, projectRoot, result) {
    this._checkLockfile(manifest, projectRoot, result);
    const content = manifest.content;
    const depsSection = content.match(/\[dependencies\][\s\S]*?(?=\n\[|$)/);
    if (!depsSection) return;
    const lines = depsSection[0].split(/\r?\n/);
    let lineNo = 0;
    for (const raw of lines) {
      lineNo += 1;
      const line = raw.trim();
      // Simple: `name = "spec"` or `name = { version = "spec", ... }`
      const simpleMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/);
      if (simpleMatch) {
        const [, name, spec] = simpleMatch;
        if (WILDCARD_SPECIFIERS.has(spec.trim()) || spec.trim() === '*') {
          result.addCheck(`dependencies:wildcard:cargo:${name}`, false, {
            severity: 'warning',
            file: manifest.rel,
            line: lineNo,
            message: `"${name} = "${spec}"" is a wildcard — pin the version`,
            suggestion: 'Cargo supports caret ranges like "1.2" — use those or pin exactly.',
          });
        }
      }
      const tableMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*\{([^}]*)\}/);
      if (tableMatch) {
        const [, name, body] = tableMatch;
        if (/\bgit\s*=/.test(body) && !/\brev\s*=/.test(body) && !/\btag\s*=/.test(body)) {
          result.addCheck(`dependencies:git-no-rev:cargo:${name}`, false, {
            severity: 'warning',
            file: manifest.rel,
            line: lineNo,
            message: `"${name}" is a git dep without rev/tag — builds are non-reproducible`,
            suggestion: 'Add `rev = "..."` or `tag = "..."` to the dependency spec.',
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Bundler / Gemfile
  // -------------------------------------------------------------------------

  _checkGemfile(manifest, projectRoot, result) {
    this._checkLockfile(manifest, projectRoot, result);
    const lines = manifest.content.split(/\r?\n/);
    let lineNo = 0;
    for (const raw of lines) {
      lineNo += 1;
      const line = raw.trim();
      if (!line.startsWith('gem ')) continue;
      // `gem 'rails', '~> 7.1'` or `gem "foo"`
      const m = line.match(/^gem\s+['"]([^'"]+)['"]\s*(?:,\s*['"]([^'"]+)['"])?/);
      if (!m) continue;
      const name = m[1];
      const spec = m[2];
      if (!spec) {
        result.addCheck(`dependencies:wildcard:bundler:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          line: lineNo,
          message: `"gem '${name}'" has no version constraint — at minimum use a pessimistic constraint like "~> 1.2"`,
        });
      }
      if (DEPRECATED_PACKAGES[name.toLowerCase()]) {
        result.addCheck(`dependencies:deprecated:bundler:${name}`, false, {
          severity: 'warning',
          file: manifest.rel,
          line: lineNo,
          message: `"${name}" is deprecated — ${DEPRECATED_PACKAGES[name.toLowerCase()]}`,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Composer / composer.json
  // -------------------------------------------------------------------------

  _checkComposer(manifest, projectRoot, result) {
    this._checkLockfile(manifest, projectRoot, result);
    const data = JSON.parse(manifest.content);
    for (const block of [['require', data.require || {}], ['require-dev', data['require-dev'] || {}]]) {
      const [blockName, deps] = block;
      for (const [name, spec] of Object.entries(deps)) {
        this._flagPackage({ ecosystem: 'composer', name, spec, manifest, blockName, result });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Maven / pom.xml (very coarse regex — no XML parser dep)
  // -------------------------------------------------------------------------

  _checkMaven(manifest, result) {
    // A missing <version> is NOT "resolve whatever is newest" when the
    // version is centrally managed — which is the RECOMMENDED Maven setup:
    // a <parent> POM (spring-boot-starter-parent manages hundreds of
    // versions; spring-petclinic produced a page of these warnings) or a
    // <dependencyManagement> section / imported BOM in this same pom.
    // 2026-08-18 audit residue. Only an unmanaged, versionless dependency
    // is genuinely floating.
    const content = manifest.content;
    const hasParent = /<parent>[\s\S]*?<\/parent>/.test(content);
    const mgmtBlocks = [...content.matchAll(/<dependencyManagement>([\s\S]*?)<\/dependencyManagement>/g)];
    const managedIds = new Set();
    for (const [, block] of mgmtBlocks) {
      for (const [, body] of block.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
        const id = body.match(/<artifactId>\s*([^<]+?)\s*<\/artifactId>/);
        if (id) managedIds.add(id[1].trim());
      }
    }
    // Strip dependencyManagement before scanning: its entries DECLARE
    // versions, they don't resolve them, so they can never float.
    const resolved = content.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '');
    const deps = [...resolved.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)];
    for (const [, body] of deps) {
      const idMatch = body.match(/<artifactId>\s*([^<]+?)\s*<\/artifactId>/);
      const versionMatch = body.match(/<version>\s*([^<]+?)\s*<\/version>/);
      const id = idMatch ? idMatch[1].trim() : 'unknown';
      if (!versionMatch && !hasParent && !managedIds.has(id)) {
        result.addCheck(`dependencies:wildcard:maven:${id}`, false, {
          severity: 'warning',
          file: manifest.rel,
          message: `"${id}" has no <version> element and no parent POM or dependencyManagement entry manages it — Maven will resolve whatever is newest`,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Gradle / build.gradle (regex only)
  // -------------------------------------------------------------------------

  _checkGradle(manifest, result) {
    const lines = manifest.content.split(/\r?\n/);
    let lineNo = 0;
    for (const raw of lines) {
      lineNo += 1;
      const line = raw.trim();
      // `implementation 'group:artifact:version'` or `"group:artifact:+"`
      const m = line.match(/(?:implementation|api|compileOnly|runtimeOnly|testImplementation)\s+['"]([^:'"]+):([^:'"]+):([^'"]+)['"]/);
      if (!m) continue;
      const [, group, artifact, version] = m;
      if (version === '+' || version.endsWith('+') || version.toLowerCase() === 'latest') {
        result.addCheck(`dependencies:wildcard:gradle:${group}:${artifact}`, false, {
          severity: 'warning',
          file: manifest.rel,
          line: lineNo,
          message: `"${group}:${artifact}:${version}" uses a dynamic version — pin it`,
          suggestion: 'Dynamic versions break reproducibility. Pin to a specific version.',
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // dependencyPolicy (#17804): denylist over manifests AND lockfiles
  // -------------------------------------------------------------------------

  _checkPolicy(manifests, projectRoot, config, result) {
    const raw = typeof config.get === 'function' ? config.get('dependencyPolicy') : undefined;
    const policy = parsePolicy(raw);
    for (const p of policy.problems) {
      result.addCheck(`dependencies:policy-invalid:${p.slice(0, 60)}`, false, {
        severity: 'warning',
        message: `.gatetest.json dependencyPolicy: ${p}`,
        suggestion: 'deny: [{ "name", "reason" }]; exempt: [{ "name", "owner", "expires": "YYYY-MM-DD", "reason" }].',
      });
    }
    if (policy.deny.length === 0) return;

    const now = new Date();
    const seen = new Set();
    const consider = (pkg, rel, via) => {
      const v = judge(policy, pkg.ecosystem, pkg.name, now);
      if (!v) return;
      const key = `${pkg.ecosystem}:${pkg.name}:${rel}`;
      if (seen.has(key)) return;
      seen.add(key);
      this._reportPolicyHit(result, v, pkg, rel, via);
    };

    const skipped = [];
    for (const m of [...manifests, ...this._workspaceManifests(projectRoot)]) {
      const list = manifestPackages(m.kind, m.content);
      if (list.notChecked) { skipped.push(`${m.rel} (${m.kind})`); continue; }
      for (const pkg of list) consider(pkg, m.rel, `declared in ${pkg.block}`);
    }
    let lockfiles = 0;
    for (const file of Object.keys(LOCKFILES)) {
      const full = path.join(projectRoot, file);
      if (!fs.existsSync(full)) {
        // In the repository but not read (a hosted loader drops lockfiles): named, never a quiet pass.
        if (presentButUnread(this._cfg, [file]).length) skipped.push(`${file} (in the repository, not read)`);
        continue;
      }
      const list = lockfilePackages(file, fs.readFileSync(full, 'utf-8'));
      if (list.notChecked) { skipped.push(`${file} (${list.notChecked})`); continue; }
      lockfiles += 1;
      for (const pkg of list) consider(pkg, file, 'locked, so possibly transitive');
    }
    result.addCheck('dependencies:policy-checked', true, {
      severity: 'info',
      message: `dependency policy: ${policy.deny.length} denied name(s) checked against ${manifests.length} manifest(s) and ${lockfiles} root lockfile(s)${skipped.length ? `; NOT checked: ${skipped.join(', ')}` : ''}`,
    });
  }

  /** Nested package.json files (workspaces): where a monorepo declares what it really uses. */
  _workspaceManifests(projectRoot) {
    const out = [];
    for (const full of this._collectFiles(projectRoot, ['.json'])) {
      if (path.basename(full) !== 'package.json') continue;
      const rel = repoRelative(projectRoot, full);
      if (rel === 'package.json') continue;
      try { out.push({ kind: 'npm', rel, content: fs.readFileSync(full, 'utf-8') }); } catch { /* unreadable: not part of the policy set */ }
    }
    return out;
  }

  _reportPolicyHit(result, v, pkg, rel, via) {
    const label = `"${pkg.name}"${pkg.version ? `@${pkg.version}` : ''}`;
    if (v.state === 'exempt') {
      result.addCheck(`dependencies:policy-exempt:${pkg.ecosystem}:${pkg.name}:${rel}`, true, {
        severity: 'info',
        file: rel,
        message: `${label} is denied (${v.rule.reason}) but exempt until ${v.exemption.expires}, owner ${v.exemption.owner}${v.exemption.reason ? `: ${v.exemption.reason}` : ''}`,
      });
      return;
    }
    const expired = v.state === 'expired'
      ? ` Its exemption (owner ${v.exemption.owner}) EXPIRED on ${v.exemption.expires}.`
      : '';
    result.addCheck(`dependencies:policy-denied:${pkg.ecosystem}:${pkg.name}:${rel}`, false, {
      severity: 'error',
      file: rel,
      message: `${label} is on the dependency denylist (${v.rule.reason}): ${via} in ${rel}.${expired}`,
      suggestion: v.state === 'expired'
        ? `Remove ${pkg.name}, or have ${v.exemption.owner} renew the exemption with a new "expires" date.`
        : `Remove ${pkg.name} (and whatever pulls it in). A deliberate, time-boxed use takes dependencyPolicy.exempt: { "name", "owner", "expires", "reason" }.`,
    });
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------

  _flagPackage({ ecosystem, name, spec, manifest, blockName, result }) {
    const lowerName = name.toLowerCase();
    const trimmedSpec = String(spec || '').trim();

    if (DEPRECATED_PACKAGES[lowerName]) {
      result.addCheck(`dependencies:deprecated:${ecosystem}:${name}`, false, {
        severity: 'warning',
        file: manifest.rel,
        message: `"${name}" (${blockName}) is deprecated — ${DEPRECATED_PACKAGES[lowerName]}`,
      });
    }

    this._flagTyposquat(ecosystem, name, trimmedSpec, manifest, blockName, result);

    if (WILDCARD_SPECIFIERS.has(trimmedSpec)) {
      result.addCheck(`dependencies:wildcard:${ecosystem}:${name}`, false, {
        severity: 'warning',
        file: manifest.rel,
        message: `"${name}": "${trimmedSpec}" is a wildcard/latest pin — supply-chain risk`,
        suggestion: 'Pin to a specific version or semver range (e.g. "^1.2.3").',
      });
    } else if (NON_REGISTRY_PATTERN.test(trimmedSpec)) {
      result.addCheck(`dependencies:non-registry:${ecosystem}:${name}`, false, {
        severity: 'info',
        file: manifest.rel,
        message: `"${name}": "${trimmedSpec}" resolves outside the registry — confirm this is intentional`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Supply-chain checks (offline; see src/core/supply-chain/)
  // -------------------------------------------------------------------------

  _flagTyposquat(ecosystem, name, spec, manifest, blockName, result, line) {
    if (ecosystem !== 'npm' && ecosystem !== 'pypi') return;
    if (ecosystem === 'npm' && /^(workspace:|file:|link:|npm:|git|https?:|github:)/i.test(spec)) return;
    const hit = checkTyposquat(ecosystem, name);
    if (!hit) return;
    result.addCheck(`dependencies:typosquat:${ecosystem}:${name}`, false, {
      severity: 'warning',
      file: manifest.rel,
      ...(line ? { line } : {}),
      message: `"${name}" (${blockName}) looks like a typosquat of "${hit.target}" (${hit.kind}) - typosquats are a common way malware reaches a build`,
      suggestion: `If you meant "${hit.target}", fix the name. If "${name}" is deliberate (a private or genuinely different package), confirm it on the registry and silence this check name in .gatetestignore.`,
    });
  }

  _checkLockfileDrift(pkg, manifest, projectRoot, result) {
    const lockfiles = [
      ['package-lock.json', npmLockDrift],
      ['yarn.lock', yarnLockDrift],
      ['pnpm-lock.yaml', pnpmLockDrift],
    ];
    let any = false;
    for (const [file, drift] of lockfiles) {
      const full = path.join(projectRoot, file);
      if (!fs.existsSync(full)) {
        if (presentButUnread(this._cfg, [file]).length) {
          any = true;
          result.addCheck(`dependencies:lockfile-drift:not-checked:${file}`, true, {
            severity: 'info',
            file,
            message: `lockfile drift: not checked for ${file} (in the repository, not read by this scan)`,
          });
        }
        continue;
      }
      any = true;
      const found = drift(pkg, fs.readFileSync(full, 'utf-8'));
      if (found.notChecked) {
        result.addCheck(`dependencies:lockfile-drift:not-checked:${file}`, true, {
          severity: 'info',
          file,
          message: `lockfile drift: not checked for ${file} (${found.notChecked})`,
        });
        continue;
      }
      for (const f of found) this._reportDrift(f, file, manifest, result);
    }
    if (!any) {
      for (const [bun, why] of [['bun.lock', 'drift is not computed for bun lockfiles'], ['bun.lockb', 'binary lockfile']]) {
        if (fs.existsSync(path.join(projectRoot, bun))) {
          result.addCheck(`dependencies:lockfile-drift:not-checked:${bun}`, true, { severity: 'info', file: bun, message: `lockfile drift: not checked for ${bun} (${why})` });
        }
      }
    }
  }

  _reportDrift(f, file, manifest, result) {
    const text = {
      missing: `"${f.name}" ("${f.spec}") is declared in ${manifest.rel} but missing from ${file} - the lockfile is stale and a clean install will resolve it fresh`,
      mismatch: `"${f.name}" drifted: ${f.detail}`,
      orphan: `${file} locks "${f.name}" (${f.spec}) but nothing in ${manifest.rel} reaches it - an orphaned entry installs code nobody asked for`,
    }[f.kind];
    result.addCheck(`dependencies:lockfile-drift:${f.kind}:${f.name}`, false, {
      severity: 'warning',
      file,
      message: text,
      suggestion: f.kind === 'orphan'
        ? 'Regenerate the lockfile (npm install) and review the diff; an orphan you cannot explain deserves a look.'
        : 'Re-run the package manager install and commit the updated lockfile so CI installs exactly what you tested.',
    });
  }

  _checkInstallScripts(projectRoot, result) {
    const cache = this._detonationCache || (this._detonationCache = createDetonationCache());
    const scan = scanInstallScripts(projectRoot, { cache });
    if (scan.notChecked) {
      result.addCheck('dependencies:install-script:not-checked', true, { severity: 'info', message: `install-script check: not checked (${scan.notChecked})` });
      return;
    }
    for (const f of scan.findings) {
      const details = [`${f.hook}: ${f.command}`, ...(f.stage0Signals ? [`stage0 (${f.stage0Verdict}, score ${f.stage0Score}): ${f.stage0Signals.join(', ')}`] : [])];
      result.addCheck(`dependencies:install-script:${f.name}`, false, {
        severity: 'warning', file: `${f.dir}/package.json`, details,
        message: `${f.name}@${f.version} runs a "${f.hook}" script that ${f.reasons.join('; ')} - the shape of install-time malware`,
        suggestion: `Read what ${f.name} runs at install time. If it is not expected, remove it and rotate secrets present on any machine that installed it; otherwise install with --ignore-scripts.`,
      });
    }
    if (scan.unparsed && scan.unparsed.length > 0) {
      const sample = scan.unparsed.slice(0, 3).map((u) => `${u.name}:${u.file} (${u.reason})`).join('; ');
      result.addCheck('dependencies:install-script:not-checked', true, { severity: 'info', notChecked: true, message: `install-script check: ${scan.unparsed.length} hook script(s) not checked (${sample})` });
    }
    const s0 = scan.stage0 ? `, stage0 ${scan.stage0.analyzed} analyzed` : '';
    result.addCheck('dependencies:install-script:checked', true, { severity: 'info', stage0: scan.stage0 || null, message: `install-script check: ${scan.checked} installed package(s) inspected, ${scan.findings.length} flagged${s0}` });
  }
  _checkExtensionsAndAgentHooks(projectRoot, result) {
    const scan = scanExtensionsAndAgentHooks(projectRoot);
    for (const f of scan.findings) {
      const checkName = f.surface === 'extension' ? `dependencies:extension-persistence:${f.code}:${f.file}` : `dependencies:agent-hook-persistence:${f.code}:${f.file}`;
      result.addCheck(checkName, false, {
        severity: 'warning', file: f.file, ...(f.line ? { line: f.line } : {}),
        message: `${f.hook} (${f.file}): ${f.message}`,
        suggestion: 'Audit this extension entry point or hook command before running or distributing; remove unexpected persistence/C2 payloads.',
      });
    }
    if (scan.unparsedFiles.length > 0) {
      const sample = scan.unparsedFiles.slice(0, 3).map((u) => `${u.file} (${u.reason})`).join('; ');
      result.addCheck('dependencies:extension-hooks:not-checked', true, { severity: 'info', notChecked: true, message: `extension/hook persistence check: ${scan.unparsedFiles.length} file(s) not checked (${sample})` });
    }
    return scan;
  }

  _checkLockfile(manifest, projectRoot, result) {
    if (!manifest.lockfiles || manifest.lockfiles.length === 0) return;
    const found = manifest.lockfiles.some((lf) => fs.existsSync(path.join(projectRoot, lf)));
    if (found) {
      this._checkBunLockReadable(projectRoot, result);
    } else {
      this._absence(result, this._cfg, `dependencies:no-lockfile:${manifest.kind}:${manifest.rel}`, {
        severity: 'warning',
        file: manifest.rel,
        message: `${manifest.rel} has no matching lockfile (${manifest.lockfiles.join(' / ')}) — builds are non-reproducible`,
        suggestion: `Generate and commit a lockfile so every CI run uses the same versions.`,
      }, 'lockfile', manifest.lockfiles);
    }
  }

  /** A present bun.lock that cannot be read is not checked; it is never "no lockfile" and never a pass. */
  _checkBunLockReadable(projectRoot, result) {
    const full = path.join(projectRoot, 'bun.lock');
    if (!fs.existsSync(full)) return;
    const lock = parseBunLock(fs.readFileSync(full, 'utf-8'));
    if (lock.ok) return;
    result.addCheck('dependencies:lockfile:not-checked:bun.lock', false, failureDetails(`bun.lock NOT checked: ${lock.reason}`, lock.diagnostic, {
      severity: 'info',
      notChecked: true,
      file: 'bun.lock',
    }));
  }
}

module.exports = DependenciesModule;
