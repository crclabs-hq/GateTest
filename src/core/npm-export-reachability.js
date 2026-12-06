'use strict';

/**
 * Export-level npm dependency reachability classifier (GT-F.131 / Doctrine R9).
 * States: `reachable` | `not_reachable` (passed: false, listed: true) | `not_checked`.
 */

const { extractProjectImports, parsePackageSpec } = require('./npm-import-extractor');

function buildResult(finding, packageName, ecosystem, state, reason, locations) {
  return {
    ...(finding && typeof finding === 'object' ? finding : {}),
    packageName, ecosystem, state, passed: false, listed: true,
    blocking: state === 'reachable', reason, locations,
  };
}

function classifyImported(finding, pkgName, ecosystem, rec, affected) {
  const locText = (list) => (list[0] ? ` (${list[0].file}:${list[0].line})` : '');
  if (affected.length === 0) {
    return buildResult(finding, pkgName, ecosystem, 'reachable', `"${pkgName}" is imported in project source${locText(rec.locations)}`, rec.locations.slice(0, 10));
  }
  const matched = affected.filter((exp) => rec.namedExports.has(exp) || rec.subpaths.has(exp) || rec.memberAccesses.has(exp));
  if (matched.length > 0) {
    const matchLocs = rec.locations.filter((l) => matched.includes(l.exportName));
    const shown = matchLocs.length ? matchLocs : rec.locations;
    return buildResult(finding, pkgName, ecosystem, 'reachable', `Affected export(s) [${matched.join(', ')}] of "${pkgName}" are imported in project source${locText(shown)}`, shown.slice(0, 10));
  }
  if (rec.opaque) {
    return buildResult(finding, pkgName, ecosystem, 'reachable', `"${pkgName}" is imported via unnarrowed default, namespace, side-effect, or dynamic import${locText(rec.locations)}; affected export(s) [${affected.join(', ')}] cannot be excluded`, rec.locations.slice(0, 10));
  }
  return null;
}

function classifyDependencyReachability(finding, importIndex) {
  const pkgName = String((finding && (finding.packageName || finding.name)) || '').trim();
  const ecosystem = String((finding && finding.ecosystem) || 'npm').trim().toLowerCase();
  if (!pkgName) return buildResult(finding, '', ecosystem, 'not_checked', 'Finding is missing a packageName', []);
  if (ecosystem !== 'npm') return buildResult(finding, pkgName, ecosystem, 'not_checked', `Unsupported ecosystem "${ecosystem}" — reachability analysis supports npm only`, []);
  if (!importIndex || importIndex.ok === false) {
    return buildResult(finding, pkgName, ecosystem, 'not_checked', (importIndex && importIndex.rootError) || 'Project root could not be read', []);
  }
  const unparsed = Array.isArray(importIndex.unparsedFiles) ? importIndex.unparsedFiles : [];
  if (importIndex.scannedFiles === 0 && unparsed.length === 0) {
    return buildResult(finding, pkgName, ecosystem, 'not_checked', 'No JS/TS source files found in projectRoot — reachability not checked', []);
  }
  const affected = Array.isArray(finding.affectedExports) ? finding.affectedExports.map((e) => String(e || '').trim()).filter(Boolean) : [];
  const rec = importIndex.packages && importIndex.packages.get(pkgName);
  if (rec) {
    const hit = classifyImported(finding, pkgName, ecosystem, rec, affected);
    if (hit) return hit;
  }
  if (unparsed.length > 0) {
    const sample = unparsed.slice(0, 3).map((u) => u.file).join(', ');
    return buildResult(finding, pkgName, ecosystem, 'not_checked', `"${pkgName}" affected export(s) not seen in parsed files, but ${unparsed.length} file(s) could not be parsed (${sample})`, rec ? rec.locations.slice(0, 10) : []);
  }
  if (rec) {
    const used = [...new Set([...rec.namedExports, ...rec.subpaths, ...rec.memberAccesses])].sort();
    return buildResult(finding, pkgName, ecosystem, 'not_reachable', `"${pkgName}" is imported using only non-affected export(s) [${used.join(', ')}]; affected export(s) [${affected.join(', ')}] are never imported`, rec.locations.slice(0, 10));
  }
  return buildResult(finding, pkgName, ecosystem, 'not_reachable', `"${pkgName}" is never imported in project source (${importIndex.scannedFiles} file(s) scanned)`, []);
}

function analyzeNpmReachability(projectRoot, vulnerabilities, options = {}) {
  const importIndex = extractProjectImports(projectRoot, options);
  const findings = (Array.isArray(vulnerabilities) ? vulnerabilities : []).map((v) => classifyDependencyReachability(v, importIndex));
  const counts = { reachable: 0, not_reachable: 0, not_checked: 0 };
  for (const f of findings) counts[f.state] += 1;
  return { ecosystem: 'npm', scannedFiles: importIndex.scannedFiles, unparsedFiles: importIndex.unparsedFiles, counts, findings };
}

module.exports = { extractProjectImports, classifyDependencyReachability, analyzeNpmReachability, parsePackageSpec };
