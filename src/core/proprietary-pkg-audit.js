'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STATUS = Object.freeze({
  PASSED: 'PASSED',
  BLOCKED: 'BLOCKED',
  NOT_CHECKED: 'NOT CHECKED',
});

const PROPRIETARY_LICENSE_RE = /^(?:UNLICENSED|SEE\s+LICENSE\s+IN\s+[^\s]+(?:\s+[^\s]+)*)$/i;
const UNKNOWN_LICENSE_RE = /^(?:UNKNOWN|NONE|NOASSERTION|UNSPECIFIED|\?)$/i;
const SEE_LICENSE_RE = /^SEE\s+LICENSE\s+IN\b/i;

const COPYLEFT_RE = /^(?:A?L?GPL(?:-[0-9.]+(?:-(?:only|or-later)|\+)?|v[0-9.]+\+?|\+)?|SSPL(?:-[0-9.]+)?|BUSL(?:-[0-9.]+)?|EUPL(?:-[0-9.]+)?|OSL(?:-[0-9.]+)?|CPAL(?:-[0-9.]+)?|EPL(?:-[0-9.]+)?|CDDL(?:-[0-9.]+)?|CPL(?:-[0-9.]+)?|Elastic-2\.0|FSL(?:-[0-9.]+(?:-[A-Za-z0-9.]+)?)?|Commons-Clause|PolyForm-[A-Za-z0-9.-]+|Server-Side-Public-License)$/i;
const MPL_RE = /^MPL(?:-[0-9.]+)?$/i;
const PERMISSIVE_RE = /^(?:MIT(?:-[0-9.]+)?|ISC|Apache-2\.0|BSD-[234]-Clause(?:-[A-Za-z0-9.-]+)?|0BSD|CC0-1\.0|CC-BY-[0-9.]+|Unlicense|WTFPL|Zlib|BSL-1\.0|BlueOak-1\.0\.0|Python-2\.0|Artistic-2\.0|Public-Domain|JSON)$/i;

const RAW_ENGINE_SOURCE_RE = /^src\/(?:(?:modules|core)\/.*|index|cli|engine|app-server)\.(?:[cm]?js|tsx?)$/i;
const SOURCE_MAP_RE = /\.map$/i;
const INTERNAL_TEST_RE = /^(?:tests|__tests__|test)\/|\.(?:test|spec)\.(?:[cm]?js|tsx?)$/i;
const ENV_FILE_RE = /(?:^|\/)\.env(?:\.[^/]+)?$/i;
const GOVERNANCE_SECRET_DOC_RE = /^(?:docs\/ops\/|docs\/handoff\/LEDGER\.json$|(?:AGENTS|CLAUDE|GEMINI)\.md$|(?:\.github\/|docs\/)?CODEOWNERS$|\.githooks\/|scripts\/enforce-goal-guardrails\.mjs$)|\.(?:pem|key|p12|pfx)$/i;
const COMPILED_ARTIFACT_RE = /\.(?:[cm]?js|wasm|node)$/i;

const TARBALL_RULES = [
  { re: RAW_ENGINE_SOURCE_RE, rule: 'raw-engine-source', detail: 'Uncompiled engine source must not be packed' },
  { re: SOURCE_MAP_RE, rule: 'source-map-leak', detail: 'Source map leaks original engine code' },
  { re: INTERNAL_TEST_RE, rule: 'internal-test-leak', detail: 'Internal test file must not be packed' },
  { re: ENV_FILE_RE, rule: 'env-file-leak', detail: 'Environment file must not be packed' },
  { re: GOVERNANCE_SECRET_DOC_RE, rule: 'governance-or-secret-doc-leak', detail: 'Governance or secrets document must not be packed' },
];

function combineStatuses(statuses) {
  if (statuses.includes(STATUS.BLOCKED)) return STATUS.BLOCKED;
  if (statuses.includes(STATUS.NOT_CHECKED)) return STATUS.NOT_CHECKED;
  return STATUS.PASSED;
}

function isProprietaryTopLevelLicense(rawLicense) {
  if (typeof rawLicense !== 'string') return false;
  const trimmed = rawLicense.trim();
  return Boolean(trimmed) && !trimmed.includes('..') && PROPRIETARY_LICENSE_RE.test(trimmed);
}

function tokenizeSpdx(expr) {
  const tokens = [];
  const raw = expr.replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 'WITH' && i + 1 < raw.length) { i += 1; continue; }
    tokens.push(raw[i]);
  }
  return tokens;
}

function classifySingleLicense(id, allowMpl) {
  if (UNKNOWN_LICENSE_RE.test(id)) return { verdict: 'unknown', reason: 'unknown-license' };
  if (MPL_RE.test(id)) {
    return allowMpl ? { verdict: 'clean' } : { verdict: 'blocked', matched: id, reason: 'weak-copyleft' };
  }
  if (COPYLEFT_RE.test(id)) return { verdict: 'blocked', matched: id, reason: 'copyleft-or-source-available' };
  if (PERMISSIVE_RE.test(id)) return { verdict: 'clean' };
  return { verdict: 'unknown', reason: 'unrecognized-license' };
}

function createSpdxParser(tokens, allowMpl) {
  let pos = 0;
  const parseAtom = () => {
    if (pos >= tokens.length) return { verdict: 'unknown', reason: 'malformed-spdx' };
    if (tokens[pos] === '(') {
      pos += 1;
      const inner = parseOr();
      if (tokens[pos] !== ')') return { verdict: 'unknown', reason: 'malformed-spdx' };
      pos += 1;
      return inner;
    }
    const tok = tokens[pos];
    if (tok === ')' || tok === 'AND' || tok === 'OR') return { verdict: 'unknown', reason: 'malformed-spdx' };
    pos += 1;
    return classifySingleLicense(tok, allowMpl);
  };
  const parseAnd = () => {
    const items = [parseAtom()];
    while (tokens[pos] === 'AND') { pos += 1; items.push(parseAtom()); }
    return items.find((r) => r.verdict === 'blocked')
      || items.find((r) => r.verdict === 'unknown')
      || { verdict: 'clean' };
  };
  const parseOr = () => {
    const items = [parseAnd()];
    while (tokens[pos] === 'OR') { pos += 1; items.push(parseAnd()); }
    if (items.some((r) => r.verdict === 'clean')) return { verdict: 'clean' };
    return items.find((r) => r.verdict === 'unknown') || items[0];
  };
  return () => {
    const result = parseOr();
    return pos === tokens.length ? result : { verdict: 'unknown', reason: 'malformed-spdx' };
  };
}

function classifyDepLicense(rawLicense, allowMpl) {
  if (typeof rawLicense !== 'string' || !rawLicense.trim()) return { verdict: 'unknown', reason: 'missing-license' };
  const trimmed = rawLicense.trim();
  if (UNKNOWN_LICENSE_RE.test(trimmed)) return { verdict: 'unknown', reason: 'unknown-license' };
  if (SEE_LICENSE_RE.test(trimmed)) return { verdict: 'unknown', reason: 'external-license-ref' };
  const tokens = tokenizeSpdx(trimmed);
  return tokens.length ? createSpdxParser(tokens, allowMpl)() : { verdict: 'unknown', reason: 'missing-license' };
}

function auditProprietaryPackageManifest(pkgManifest, depLicenses, options = {}) {
  if (!pkgManifest || typeof pkgManifest !== 'object' || Array.isArray(pkgManifest)) {
    return { status: STATUS.NOT_CHECKED, license: null, copyleftViolations: [], unknownLicenseDeps: [] };
  }
  const allowMpl = Boolean(options && options.allowMpl === true);
  const rawLicense = typeof pkgManifest.license === 'string' ? pkgManifest.license.trim() : '';
  const licenseValid = isProprietaryTopLevelLicense(rawLicense);
  const copyleftViolations = [];
  const unknownLicenseDeps = [];
  const depsChecked = Array.isArray(depLicenses);

  if (depsChecked) {
    for (const dep of depLicenses) {
      if (!dep || typeof dep !== 'object' || Array.isArray(dep)) {
        unknownLicenseDeps.push({ name: '<invalid-entry>', license: null, reason: 'invalid-entry' });
        continue;
      }
      const name = typeof dep.name === 'string' && dep.name.trim() ? dep.name.trim() : '<unnamed>';
      const lic = typeof dep.license === 'string' ? dep.license.trim() : '';
      const outcome = classifyDepLicense(lic, allowMpl);
      if (outcome.verdict === 'blocked') {
        copyleftViolations.push({ name, license: lic, matched: outcome.matched, reason: outcome.reason });
      } else if (outcome.verdict === 'unknown') {
        unknownLicenseDeps.push({ name, license: lic || null, reason: outcome.reason });
      }
    }
  }

  let status = STATUS.PASSED;
  if (!licenseValid || copyleftViolations.length > 0) status = STATUS.BLOCKED;
  else if (!depsChecked || unknownLicenseDeps.length > 0) status = STATUS.NOT_CHECKED;

  return { status, license: rawLicense || null, copyleftViolations, unknownLicenseDeps };
}

function normalizeEntryPath(rawPath) {
  return rawPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '').replace(/^package\//, '');
}

function normalizeCompiledPrefix(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  const clean = dir.trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '');
  return clean ? `${clean}/` : null;
}

function classifyTarballPathViolations(normPath) {
  const hits = [];
  for (const check of TARBALL_RULES) {
    if (check.re.test(normPath)) hits.push({ path: normPath, rule: check.rule, detail: check.detail });
  }
  return hits;
}

function auditPackedTarballEntries(filePaths, options = {}) {
  if (!Array.isArray(filePaths)) {
    return { status: STATUS.NOT_CHECKED, violations: [], compiledCount: 0, totalFiles: 0 };
  }
  const rawDir = options && options.requireCompiledDir !== undefined ? options.requireCompiledDir : 'dist/';
  const compiledPrefix = normalizeCompiledPrefix(rawDir);
  const violations = [];
  let compiledCount = 0;
  let totalFiles = 0;
  let unparsedCount = 0;

  for (const entry of filePaths) {
    const rawPath = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' && typeof entry.path === 'string' ? entry.path : null);
    const norm = rawPath && rawPath.trim() ? normalizeEntryPath(rawPath) : '';
    if (!norm) { unparsedCount += 1; continue; }
    totalFiles += 1;
    const entryViolations = classifyTarballPathViolations(norm);
    violations.push(...entryViolations);
    if (compiledPrefix && norm.startsWith(compiledPrefix) && entryViolations.length === 0 && COMPILED_ARTIFACT_RE.test(norm)) {
      compiledCount += 1;
    }
  }

  if (compiledPrefix && compiledCount === 0) {
    violations.push({
      path: compiledPrefix,
      rule: 'missing-compiled-output',
      detail: `No compiled artifacts found under ${compiledPrefix}`,
    });
  }

  let status = STATUS.PASSED;
  if (violations.length > 0) status = STATUS.BLOCKED;
  else if (unparsedCount > 0) status = STATUS.NOT_CHECKED;

  return { status, violations, compiledCount, totalFiles };
}

function collectRuntimeDepLicenses(pkgDir) {
  if (typeof pkgDir !== 'string' || !pkgDir.trim()) {
    return { source: 'unreadable', deps: null };
  }
  const root = path.resolve(pkgDir);
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  } catch {
    return { source: 'unreadable', deps: null }; // error-ok: missing/unreadable package.json -> honest NOT CHECKED
  }
  const declaredDeps = pkg && pkg.dependencies && typeof pkg.dependencies === 'object'
    ? Object.keys(pkg.dependencies)
    : [];
  const lockPath = path.join(root, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (lock && lock.packages && typeof lock.packages === 'object') {
        const deps = [];
        for (const [pkgPath, meta] of Object.entries(lock.packages)) {
          if (!pkgPath || !meta || typeof meta !== 'object' || meta.dev) continue;
          const name = pkgPath.replace(/^.*node_modules\//, '');
          deps.push({ name, license: typeof meta.license === 'string' ? meta.license : null });
        }
        return { source: 'package-lock.json', deps };
      }
    } catch {
      return { source: 'unreadable', deps: null }; // error-ok: corrupt lockfile -> honest NOT CHECKED
    }
  }
  if (declaredDeps.length === 0) return { source: 'none', deps: [] };
  const nodeModulesDir = path.join(root, 'node_modules');
  if (!fs.existsSync(nodeModulesDir)) return { source: 'unreadable', deps: null };
  const deps = declaredDeps.map((name) => {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(nodeModulesDir, name, 'package.json'), 'utf8'));
      return { name, license: typeof meta.license === 'string' ? meta.license : null };
    } catch {
      return { name, license: null }; // error-ok: missing dep manifest surfaces as unknownLicenseDeps
    }
  });
  return { source: 'node_modules', deps };
}

function auditRequiredRuntimeFiles(pkgManifest, filePaths) {
  if (!pkgManifest || typeof pkgManifest !== 'object' || Array.isArray(pkgManifest) || !Array.isArray(filePaths)) {
    return { status: STATUS.NOT_CHECKED, missingFiles: [], checkedFiles: [] };
  }
  const packed = new Set();
  for (const entry of filePaths) {
    const raw = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' && typeof entry.path === 'string' ? entry.path : null);
    if (raw && raw.trim()) packed.add(normalizeEntryPath(raw));
  }
  const required = new Set(['package.json', 'LICENSE', 'README.md']);
  if (typeof pkgManifest.main === 'string' && pkgManifest.main.trim()) {
    required.add(normalizeEntryPath(pkgManifest.main));
  }
  if (typeof pkgManifest.bin === 'string' && pkgManifest.bin.trim()) {
    required.add(normalizeEntryPath(pkgManifest.bin));
  } else if (pkgManifest.bin && typeof pkgManifest.bin === 'object' && !Array.isArray(pkgManifest.bin)) {
    for (const rel of Object.values(pkgManifest.bin)) {
      if (typeof rel === 'string' && rel.trim()) required.add(normalizeEntryPath(rel));
    }
  }
  const checkedFiles = [...required].sort();
  const missingFiles = checkedFiles.filter((f) => !packed.has(f));
  return {
    status: missingFiles.length === 0 ? STATUS.PASSED : STATUS.BLOCKED,
    missingFiles,
    checkedFiles,
  };
}

function auditProprietaryReleaseReadiness(input) {
  const safe = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const manifestOpts = safe.allowMpl !== undefined ? { allowMpl: safe.allowMpl } : {};
  const tarballOpts = safe.requireCompiledDir !== undefined ? { requireCompiledDir: safe.requireCompiledDir } : {};
  const manifest = auditProprietaryPackageManifest(safe.pkgManifest, safe.depLicenses, manifestOpts);
  const tarball = auditPackedTarballEntries(safe.tarballFiles, tarballOpts);
  const runtimeFiles = safe.checkRequiredRuntimeFiles === true
    ? auditRequiredRuntimeFiles(safe.pkgManifest, safe.tarballFiles)
    : null;
  const statuses = [manifest.status, tarball.status];
  if (runtimeFiles) statuses.push(runtimeFiles.status);
  const out = { status: combineStatuses(statuses), manifest, tarball };
  if (runtimeFiles) out.runtimeFiles = runtimeFiles;
  return out;
}

module.exports = {
  STATUS,
  auditProprietaryPackageManifest,
  auditPackedTarballEntries,
  auditRequiredRuntimeFiles,
  auditProprietaryReleaseReadiness,
  collectRuntimeDepLicenses,
};
