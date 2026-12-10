'use strict';
/**
 * EU readiness catalog: the one home for which article/annex each scorecard
 * item cites and which GateTest evidence feeds it. Data only; the evaluator
 * is eu-readiness.js. Module names are the registry names that
 * compliance-mappings.js already uses (not redefined here).
 *
 * Input kinds per item:
 *   modules   scan modules whose findings bear on the item
 *   artifacts evidence files GateTest produces (sbom, vex, aibom, signing)
 *   handling  CRA vulnerability-handling log field ('contact' | 'records')
 */

const AI_ACT = Object.freeze({
  key: 'eu-ai-act',
  name: 'EU AI Act',
  regulation: 'Regulation (EU) 2024/1689',
});

const CRA = Object.freeze({
  key: 'eu-cra',
  name: 'EU Cyber Resilience Act',
  regulation: 'Regulation (EU) 2024/2847',
});

const ITEMS = Object.freeze([
  { id: 'AIA-9', framework: 'eu-ai-act', cite: 'Art. 9', title: 'Risk management: known AI-specific attack paths in code', modules: ['promptSafety', 'crossFileTaint'], artifacts: [] },
  { id: 'AIA-10', framework: 'eu-ai-act', cite: 'Art. 10', title: 'Data governance: no leaked credentials or personal data in logs', modules: ['secrets', 'logPii'], artifacts: [] },
  { id: 'AIA-11', framework: 'eu-ai-act', cite: 'Art. 11 and Annex IV', title: 'Technical documentation: AI bill of materials', modules: [], artifacts: ['aibom'] },
  { id: 'AIA-13', framework: 'eu-ai-act', cite: 'Art. 13', title: 'Transparency: AI components and models inventoried', modules: [], artifacts: ['aibom'] },
  { id: 'AIA-15', framework: 'eu-ai-act', cite: 'Art. 15(5)', title: 'Cybersecurity: resilience against attacks on the AI system', modules: ['promptSafety', 'secrets', 'security', 'ssrf', 'dependencies'], artifacts: [] },
  { id: 'CRA-I.I.2a', framework: 'eu-cra', cite: 'Annex I Part I (2)(a)', title: 'No known exploitable vulnerabilities at release', modules: ['dependencies'], artifacts: ['vex'] },
  { id: 'CRA-I.I.2b', framework: 'eu-cra', cite: 'Annex I Part I (2)(b)', title: 'Secure-by-default configuration', modules: ['dockerfile', 'kubernetes', 'terraform', 'webHeaders', 'cookieSecurity'], artifacts: [] },
  { id: 'CRA-I.I.2e', framework: 'eu-cra', cite: 'Annex I Part I (2)(e)', title: 'Confidentiality of stored and transmitted data', modules: ['secrets', 'tlsSecurity', 'secretRotation'], artifacts: [] },
  { id: 'CRA-I.II.1', framework: 'eu-cra', cite: 'Annex I Part II (1)', title: 'Vulnerabilities and components documented in an SBOM', modules: [], artifacts: ['sbom'] },
  { id: 'CRA-I.II.2', framework: 'eu-cra', cite: 'Annex I Part II (2)', title: 'Vulnerabilities addressed without delay (reachability-triaged)', modules: ['dependencies'], artifacts: ['vex'] },
  { id: 'CRA-I.II.5-6', framework: 'eu-cra', cite: 'Annex I Part II (5) and (6)', title: 'Coordinated vulnerability disclosure policy and contact', modules: [], artifacts: [], handling: 'contact' },
  { id: 'CRA-I.II.7', framework: 'eu-cra', cite: 'Annex I Part II (7)', title: 'Updates distributed securely (signed release artifacts)', modules: [], artifacts: ['signing'] },
  { id: 'CRA-14', framework: 'eu-cra', cite: 'Art. 14', title: 'Actively exploited vulnerability reporting trail (24h / 72h)', modules: [], artifacts: [], handling: 'records' },
]);

/** Conventional locations (relative to the project root) per artifact kind. */
const ARTIFACT_PATHS = Object.freeze({
  sbom: ['sbom.cdx.json', 'bom.json', '.gatetest/sbom.cdx.json', 'dist/sbom.cdx.json', 'release/sbom.cdx.json'],
  vex: ['vex.cdx.json', 'vex.json', '.gatetest/vex.cdx.json', 'dist/vex.cdx.json', 'release/vex.cdx.json'],
  aibom: ['aibom.cdx.json', 'ai-bom.json', '.gatetest/aibom.cdx.json', 'dist/aibom.cdx.json', 'release/aibom.cdx.json'],
  signing: ['SHA256SUMS.sig', 'SHA256SUMS.asc', '.gatetest/attestation.json', 'dist/attestation.json', 'release/attestation.json', 'attestation.intoto.jsonl'],
});

module.exports = { AI_ACT, CRA, ITEMS, ARTIFACT_PATHS };
