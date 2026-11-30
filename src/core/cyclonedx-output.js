'use strict';

/**
 * `--format=cyclonedx` for the pack audit CLI, the one definition every pack shares: peel the format off
 * the report-format list, take the CycloneDX 1.6 document and dossier a pack produced, validate the SBOM
 * with the in-repo validator, and refuse to hand out a document that fails it. A pack that makes no SBOM
 * is NOT CHECKED, never an empty file.
 */

const { validateSbomDocument } = require('./sbom-ntia-validator');

const CYCLONEDX = 'cyclonedx';
// Pack-built artifacts, written as the pack made them (not renderings of the canonical report).
const SBOM_ARTIFACTS = Object.freeze({ cyclonedx: 'sbom.cdx.json', dossierJson: 'dossier.json', dossierMd: 'dossier.md', dossierHtml: 'dossier.html' });
const toList = (formats) => (Array.isArray(formats) ? formats : String(formats).split(',')).map((f) => String(f || '').trim().toLowerCase());

/**
 * `formats` renders the report (default json; json when cyclonedx is the only format, because the SBOM
 * rides on the report); `writeFormats` is what lands on disk (none when cyclonedx is the only format).
 * @returns {{ formats: string[], writeFormats: string[], wantCycloneDx: boolean }}
 */
function splitCycloneDx(asked) {
  const list = asked === undefined || asked === null || asked === true ? ['json'] : toList(asked);
  const wantCycloneDx = list.includes(CYCLONEDX);
  const rest = list.filter((f) => f !== CYCLONEDX);
  const alone = wantCycloneDx && rest.length === 0;
  return { formats: alone ? ['json'] : rest, writeFormats: alone ? [] : rest, wantCycloneDx };
}

/**
 * One meaning for the output location across the CLI: `--out-dir` is the directory. `--out <dir>` is the
 * same flag, and `--out x.json` stays accepted as the CycloneDX file path (back-compat, PR 10888).
 * @returns {{ outDir: string|null, sbomPath: string|null }}
 */
function resolveOut(out, outDir) {
  const o = typeof out === 'string' && out.trim() ? out.trim() : null;
  const d = typeof outDir === 'string' && outDir.trim() ? outDir.trim() : null;
  if (o && /\.json$/i.test(o)) return { outDir: d, sbomPath: o };
  return { outDir: d || o, sbomPath: null };
}

/**
 * The pack's CycloneDX SBOM and dossier, validated.
 * @returns {{ ok: boolean, artifacts?: object, components?: number, validation?: object, reason?: string }}
 */
function prepareCycloneDx(raw, packId) {
  const r = raw && raw.reports && typeof raw.reports === 'object' ? raw.reports : {};
  const dossierJson = raw && raw.dossier ? `${JSON.stringify(raw.dossier, null, 2)}\n` : null;
  const artifacts = { cyclonedx: r.cyclonedx, dossierJson, dossierMd: r.md, dossierHtml: r.html };
  if (!Object.values(artifacts).every((v) => typeof v === 'string' && v !== '')) {
    return { ok: false, reason: `Pack "${packId}" built no CycloneDX SBOM and dossier, so --format=cyclonedx has nothing to write (NOT CHECKED); use --profile=tech-dd-license` };
  }
  const res = validateSbomDocument(artifacts.cyclonedx, SBOM_ARTIFACTS.cyclonedx);
  const errors = res.findings.filter((f) => f.severity === 'error');
  const validation = {
    format: res.document.format, specVersion: res.document.specVersion, sha256: res.document.sha256, errors: errors.length,
    warnings: res.findings.length - errors.length, findings: errors.map((f) => `${f.ruleId}: ${f.message}`),
  };
  if (res.document.specVersion !== '1.6' || errors.length > 0) {
    return { ok: false, validation, reason: `CycloneDX document failed validation: ${validation.findings.join('; ') || `spec ${res.document.specVersion}`}` };
  }
  return { ok: true, artifacts, components: res.document.componentCount, validation };
}

module.exports = { splitCycloneDx, resolveOut, prepareCycloneDx, SBOM_ARTIFACTS, CYCLONEDX };
