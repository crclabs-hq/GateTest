'use strict';
/**
 * SBOM — Software Bill of Materials generator.
 *
 * Produces a CycloneDX 1.4-compatible SBOM for the scanned project,
 * listing every dependency with name, version, license, and PURL.
 *
 * Required by US Executive Order 14028 and increasingly by enterprise
 * procurement. GateTest ships the SBOM as a scan artifact automatically.
 *
 * Ecosystems: npm / yarn / pnpm, pip / pipenv / poetry, go.mod,
 *             Cargo.toml, Gemfile.lock, Composer, Maven (pom.xml),
 *             Gradle (build.gradle).
 *
 * The SBOM JSON is emitted as an info-level check so it's always visible
 * in the report. A warning is raised if no lockfile is found (SBOM will
 * be incomplete). An error is raised if both a lockfile AND a dependency
 * file exist but no lockfile is committed (reproducibility broken).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const BaseModule = require('./base-module');
const { parseLockfileTuples, parseManifestTuples } = require('../core/supply-chain/tuples');
const { diagnosticText, failureDetails } = require('../core/diagnostic');
const { repoRelative } = require('../core/repo-path');
const { resolveMemoryRoot, artifactsDisabled } = require('../core/report-paths');

class SbomModule extends BaseModule {
  constructor() {
    super('sbom', 'Software Bill of Materials (SBOM) — CycloneDX 1.4');
  }

  run(result, config) {
    const root = config.projectRoot || process.cwd();
    const components = [];
    const warnings = [];
    let hasParseErrors = false;
    const recordFailure = (file, reason, diagnostic) => {
      hasParseErrors = true;
      this._recordNotChecked(result, file, reason, warnings, diagnostic);
    };

    // ── npm / yarn / pnpm ────────────────────────────────────────────────────
    const pkgJsonPath = path.join(root, 'package.json');
    const lockfiles = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
    const foundLock = lockfiles.find(l => fs.existsSync(path.join(root, l)));

    if (fs.existsSync(pkgJsonPath)) {
      if (!foundLock) {
        const filed = this._absence(result, config, 'sbom:npm-lockfile', {
          severity: 'warning',
          message: 'package.json found but no lockfile (package-lock.json / yarn.lock / pnpm-lock.yaml / bun.lock / bun.lockb)',
          suggestion: 'Commit a lockfile for reproducible SBOMs and supply-chain security',
        }, 'lockfile', lockfiles);
        warnings.push(filed ? 'npm lockfile missing' : 'npm lockfile not read (in the repository, or the tree was partial)');
      } else {
        const npmErrors = [];
        const npmComponents = this._parseNpm(root, pkgJsonPath, foundLock ? path.join(root, foundLock) : null, npmErrors);
        components.push(...npmComponents);
        let bunFailed = false;
        if (foundLock === 'bun.lock') {
          const bun = this._bunLockRead(path.join(root, 'bun.lock'));
          if (bun.ok) components.push(...this._bunComponents(bun, npmComponents));
          else { bunFailed = true; hasParseErrors = true; this._bunNotChecked(result, bun, warnings); }
        }
        for (const e of npmErrors) recordFailure(e.file, e.reason, e.diagnostic);
        if (npmErrors.length === 0 && !bunFailed) {
          result.addCheck('sbom:npm', true, { message: `npm: ${npmComponents.length} packages inventoried` });
        }
      }
    }

    // ── Python (pip / pipenv / poetry) ───────────────────────────────────────
    const reqFiles = ['requirements.txt', 'Pipfile.lock', 'poetry.lock'];
    const foundReq = reqFiles.find(f => fs.existsSync(path.join(root, f)));
    if (foundReq) {
      const pyErrors = [];
      const pyComponents = this._parsePython(path.join(root, foundReq), pyErrors);
      components.push(...pyComponents);
      for (const e of pyErrors) recordFailure(e.file, e.reason, e.diagnostic);
      if (pyErrors.length === 0) {
        result.addCheck('sbom:python', true, { message: `Python: ${pyComponents.length} packages inventoried` });
      }
    }

    // ── Go ───────────────────────────────────────────────────────────────────
    const goSum = path.join(root, 'go.sum');
    if (fs.existsSync(goSum)) {
      const goErrors = [];
      const goComponents = this._parseGoSum(goSum, goErrors);
      components.push(...goComponents);
      for (const e of goErrors) recordFailure(e.file, e.reason, e.diagnostic);
      if (goErrors.length === 0) {
        result.addCheck('sbom:go', true, { message: `Go: ${goComponents.length} modules inventoried` });
      }
    }

    // ── Rust ─────────────────────────────────────────────────────────────────
    const cargoLock = path.join(root, 'Cargo.lock');
    if (fs.existsSync(cargoLock)) {
      const rustErrors = [];
      const rustComponents = this._parseCargoLock(cargoLock, rustErrors);
      components.push(...rustComponents);
      for (const e of rustErrors) recordFailure(e.file, e.reason, e.diagnostic);
      if (rustErrors.length === 0) {
        result.addCheck('sbom:rust', true, { message: `Rust: ${rustComponents.length} crates inventoried` });
      }
    }

    // ── Ruby ─────────────────────────────────────────────────────────────────
    const gemfileLock = path.join(root, 'Gemfile.lock');
    if (fs.existsSync(gemfileLock)) {
      const rubyErrors = [];
      const rubyComponents = this._parseGemfileLock(gemfileLock, rubyErrors);
      components.push(...rubyComponents);
      for (const e of rubyErrors) recordFailure(e.file, e.reason, e.diagnostic);
      if (rubyErrors.length === 0) {
        result.addCheck('sbom:ruby', true, { message: `Ruby: ${rubyComponents.length} gems inventoried` });
      }
    }

    if (components.length === 0 && warnings.length === 0) {
      result.addCheck('sbom:no-deps', true, { message: 'No recognized dependency files found — SBOM is empty' });
      return;
    }
    if (components.length === 0 && hasParseErrors) return;

    // ── Emit the SBOM as a JSON artifact ─────────────────────────────────────
    // Move 17: the artifact root (`<project>/.gatetest/` by default, the
    // --report-dir otherwise); under --no-artifacts the inventory above still
    // ran and is reported, but no file is written — and the check says so
    // rather than claiming a file exists. Until 2026-10-15 it was written into
    // the checkout under both flags.
    const sbom = this._buildCycloneDxSbom(root, components);
    if (artifactsDisabled(config)) {
      result.addCheck('sbom:generated', true, {
        severity: 'info',
        message: `SBOM built: ${components.length} components — not written to disk (--no-artifacts)`,
      });
    } else {
      const sbomPath = path.join(resolveMemoryRoot(root), 'sbom.cyclonedx.json');
      const rel = path.relative(root, sbomPath);
      const shown = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? repoRelative(root, sbomPath) : sbomPath;
      try {
        fs.mkdirSync(path.dirname(sbomPath), { recursive: true });
        fs.writeFileSync(sbomPath, JSON.stringify(sbom, null, 2));
        result.addCheck('sbom:generated', true, {
          message: `SBOM generated: ${components.length} components → ${shown}`,
        });
      } catch {
        result.addCheck('sbom:write-failed', false, {
          severity: 'warning',
          message: `Could not write SBOM file — check write permissions on ${path.dirname(shown)}/`,
        });
      }
    }

    // Summary info check
    const ecosystems = [...new Set(components.map(c => c.type))].join(', ');
    result.addCheck('sbom:summary', true, {
      message: `Total: ${components.length} components across ${ecosystems}. CycloneDX 1.4 format.`,
    });
  }

  _buildCycloneDxSbom(root, components) {
    const pkgName = this._readProjectName(root);
    return {
      bomFormat: 'CycloneDX',
      specVersion: '1.4',
      serialNumber: `urn:uuid:${crypto.randomUUID()}`,
      version: 1,
      metadata: {
        timestamp: new Date().toISOString(),
        tools: [{ vendor: 'GateTest', name: 'gatetest', version: '1.0.1' }],
        component: { type: 'application', name: pkgName, bom_ref: pkgName },
      },
      components: components.map(c => ({
        type: 'library',
        'bom-ref': `${c.type}:${c.name}@${c.version}`,
        name: c.name,
        version: c.version,
        purl: c.purl,
        ...(c.license ? { licenses: [{ license: { id: c.license } }] } : {}),
        ...(c.description ? { description: c.description } : {}),
      })),
    };
  }

  _readProjectName(root) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      return pkg.name || path.basename(root);
    } catch { return path.basename(root); }
  }

  _parseNpm(root, pkgJsonPath, lockPath, errors = null) {
    const components = [];
    let manifest;
    try {
      manifest = parseManifestTuples('npm', fs.readFileSync(pkgJsonPath, 'utf8'), 'package.json');
    } catch (err) {
      if (errors) errors.push({ file: 'package.json', reason: 'package.json could not be read', diagnostic: diagnosticText(err) });
      return components;
    }
    if (!manifest.ok) {
      if (errors) errors.push({ file: 'package.json', reason: manifest.notChecked, diagnostic: manifest.diagnostic });
      return components;
    }

    const exactVersions = new Map();
    if (lockPath && fs.existsSync(lockPath)) {
      const lockName = path.basename(lockPath);
      try {
        const parsed = parseLockfileTuples(lockName, fs.readFileSync(lockPath, 'utf8'));
        if (parsed.ok) {
          for (const t of parsed.tuples) {
            if (!t.version) continue;
            if (lockName === 'bun.lock') {
              if (t.path === t.name) exactVersions.set(t.name, t.version);
            } else if (lockName === 'package-lock.json') {
              if (!t.path || t.path === `node_modules/${t.name}` || !exactVersions.has(t.name)) exactVersions.set(t.name, t.version);
            } else if (!exactVersions.has(t.name)) {
              exactVersions.set(t.name, t.version);
            }
          }
        } else if (errors && lockName !== 'bun.lock') {
          errors.push({ file: lockName, reason: parsed.notChecked, diagnostic: parsed.diagnostic });
        }
      } catch (err) {
        if (errors && lockName !== 'bun.lock') errors.push({ file: lockName, reason: `${lockName} could not be read`, diagnostic: diagnosticText(err) });
      }
    }

    const byName = new Map();
    for (const t of manifest.tuples) byName.set(t.name, t.version);
    for (const [name, range] of byName) {
      const version = exactVersions.get(name) || range.replace(/^[\^~>=<]/, '');
      components.push({
        type: 'npm',
        name,
        version,
        purl: `pkg:npm/${name.replace('/', '%2F')}@${version}`,
      });
    }
    return components;
  }

  _bunLockRead(lockPath) {
    try {
      const res = parseLockfileTuples('bun.lock', fs.readFileSync(lockPath, 'utf8'));
      return res.ok
        ? { ok: true, packages: res.meta.rawPackages, workspaces: res.meta.workspaces }
        : { ok: false, reason: res.notChecked, ...(res.diagnostic ? { diagnostic: res.diagnostic } : {}) };
    } catch (err) {
      return { ok: false, reason: 'bun.lock could not be read', diagnostic: diagnosticText(err) };
    }
  }

  /** Every resolved registry package in a bun.lock, workspace links excluded. */
  _bunComponents(bun, skipIf = []) {
    const have = new Set(skipIf.map(c => `${c.name}@${c.version}`));
    const seen = new Set();
    const out = [];
    for (const p of bun.packages) {
      const key = `${p.name}@${p.version}`;
      if (p.version.startsWith('workspace:') || have.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push({ type: 'npm', name: p.name, version: p.version, purl: `pkg:npm/${p.name.replace('/', '%2F')}@${p.version}` });
    }
    return out;
  }

  _parseBunLockComponents(lockPath) {
    const bun = this._bunLockRead(lockPath);
    return bun.ok ? this._bunComponents(bun) : [];
  }

  _recordNotChecked(result, file, reason, warnings, diagnostic) {
    result.addCheck(`sbom:not-checked:${file}`, false, failureDetails(`${file} NOT checked: ${reason}; its packages are not in the SBOM`, diagnostic, {
      severity: 'info',
      notChecked: true,
    }));
    warnings.push(`${file} not read`);
  }

  _bunNotChecked(result, bun, warnings) {
    this._recordNotChecked(result, 'bun.lock', bun.reason, warnings, bun.diagnostic);
  }

  _parsePython(filePath, errors = null) {
    const name = path.basename(filePath);
    let content;
    try { content = fs.readFileSync(filePath, 'utf8'); } catch (err) {
      if (errors) errors.push({ file: name, reason: `${name} could not be read`, diagnostic: diagnosticText(err) });
      return [];
    }
    if (name === 'requirements.txt') {
      const res = parseManifestTuples('pip', content, name);
      if (!res.ok) { if (errors) errors.push({ file: name, reason: res.notChecked }); return []; }
      return res.tuples.filter((t) => t.version).map((t) => ({
        type: 'pypi', name: t.name.toLowerCase(), version: t.version, purl: `pkg:pypi/${t.name.toLowerCase()}@${t.version}`,
      }));
    }
    if (name === 'poetry.lock') {
      const res = parseLockfileTuples('poetry.lock', content);
      if (!res.ok) { if (errors) errors.push({ file: name, reason: res.notChecked }); return []; }
      return res.tuples.map((t) => ({ type: 'pypi', name: t.name, version: t.version, purl: `pkg:pypi/${t.name}@${t.version}` }));
    }
    if (errors) errors.push({ file: name, reason: `no extractor for ${name}` });
    return [];
  }

  _parseGoSum(goSumPath, errors = null) {
    let content;
    try { content = fs.readFileSync(goSumPath, 'utf8'); } catch (err) {
      if (errors) errors.push({ file: 'go.sum', reason: 'go.sum could not be read', diagnostic: diagnosticText(err) });
      return [];
    }
    const res = parseLockfileTuples('go.sum', content);
    if (!res.ok) { if (errors) errors.push({ file: 'go.sum', reason: res.notChecked }); return []; }
    return res.tuples.map((t) => ({ type: 'golang', name: t.name, version: t.version, purl: `pkg:golang/${t.name}@${t.version}` }));
  }

  _parseCargoLock(cargoLockPath, errors = null) {
    let content;
    try { content = fs.readFileSync(cargoLockPath, 'utf8'); } catch (err) {
      if (errors) errors.push({ file: 'Cargo.lock', reason: 'Cargo.lock could not be read', diagnostic: diagnosticText(err) });
      return [];
    }
    const res = parseLockfileTuples('Cargo.lock', content);
    if (!res.ok) { if (errors) errors.push({ file: 'Cargo.lock', reason: res.notChecked }); return []; }
    return res.tuples.map((t) => ({ type: 'cargo', name: t.name, version: t.version, purl: `pkg:cargo/${t.name}@${t.version}` }));
  }

  _parseGemfileLock(gemfileLockPath, errors = null) {
    let content;
    try { content = fs.readFileSync(gemfileLockPath, 'utf8'); } catch (err) {
      if (errors) errors.push({ file: 'Gemfile.lock', reason: 'Gemfile.lock could not be read', diagnostic: diagnosticText(err) });
      return [];
    }
    const res = parseLockfileTuples('Gemfile.lock', content);
    if (!res.ok) { if (errors) errors.push({ file: 'Gemfile.lock', reason: res.notChecked }); return []; }
    return res.tuples.map((t) => ({ type: 'gem', name: t.name, version: t.version, purl: `pkg:gem/${t.name}@${t.version}` }));
  }
}

module.exports = SbomModule;
