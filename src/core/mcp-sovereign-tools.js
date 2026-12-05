'use strict';

/**
 * Offline, zero-egress Sovereign Enterprise MCP tool handlers.
 *
 * Delegated from `bin/gatetest-mcp.mjs` so the MCP server stays modular while
 * exposing all 17 zero-egress Sovereign Enterprise tools (6 core tools,
 * 7 extended verification & compliance tools from `mcp-sovereign-extended.js`,
 * and 4 compliance & posture tools from `mcp-sovereign-posture.js`) with zero
 * network egress and zero checkout mutations.
 */

const fs = require('node:fs');
const path = require('node:path');
const { generateAibom } = require('./aibom-cyclonedx');
const { analyzePhpWordPress } = require('./ast-php');
const { auditIdeExtensionDir } = require('./ide-extension-audit');
const { TEMPLATE_CATALOG, readSovereignTemplate } = require('./sovereign-ci-templates');
const { verifyMergeAttestation } = require('./merge-attestation');
const { verifyWithTrustBundle } = require('./trust-bundle');
const { calibrateSovereignProvers } = require('./sovereign-calibration');
const {
  EXTENDED_SOVEREIGN_TOOL_NAMES,
  EXTENDED_SOVEREIGN_TOOL_DEFS,
  dispatchExtendedSovereignTool,
} = require('./mcp-sovereign-extended');
const {
  POSTURE_MCP_TOOL_NAMES,
  POSTURE_MCP_TOOLS,
  dispatchPostureMcpTool,
} = require('./mcp-sovereign-posture');

const MAX_FILE_BYTES = 1024 * 1024;
const SOVEREIGN_TOOL_NAMES = Object.freeze([
  'sovereign_aibom', 'sovereign_php_audit', 'sovereign_ide_audit',
  'sovereign_ci_template', 'sovereign_trust_verify', 'sovereign_calibrate',
]);
const ALL_SOVEREIGN_TOOL_NAMES = Object.freeze([
  ...SOVEREIGN_TOOL_NAMES,
  ...EXTENDED_SOVEREIGN_TOOL_NAMES,
  ...POSTURE_MCP_TOOL_NAMES,
]);

function jsonResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(message) {
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

function resolveExistingDir(rawDir, label) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) {
    return { error: `${label} is required and must be a directory path` };
  }
  const abs = path.resolve(rawDir.trim());
  let stat;
  try { stat = fs.statSync(abs); } catch (err) {
    return { error: `Cannot access ${label} "${abs}": ${err.code || err.message}` };
  }
  if (!stat.isDirectory()) return { error: `${label} "${abs}" is not a directory` };
  return { dir: abs };
}

function readUtf8FileDirect(rawPath, label) {
  const abs = path.resolve(rawPath.trim());
  let raw;
  try { raw = fs.readFileSync(abs, 'utf8'); } catch (err) {
    return { error: `Failed to read ${label} "${abs}": ${err.code || err.message}` };
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_FILE_BYTES) {
    return { error: `${label} "${abs}" exceeds ${MAX_FILE_BYTES} byte cap` };
  }
  return { text: raw, path: abs };
}

function loadJsonObjectArg(objVal, pathVal, label) {
  if (objVal !== undefined) {
    if (!objVal || typeof objVal !== 'object' || Array.isArray(objVal)) {
      return { error: `${label} must be a JSON object` };
    }
    return { value: objVal };
  }
  if (typeof pathVal === 'string' && pathVal.trim().length > 0) {
    const fileRes = readUtf8FileDirect(pathVal, label);
    if (fileRes.error) return fileRes;
    let parsed;
    try { parsed = JSON.parse(fileRes.text); } catch (err) {
      return { error: `Invalid JSON in ${label} "${fileRes.path}": ${err.message}` };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: `${label} "${fileRes.path}" must contain a JSON object` };
    }
    return { value: parsed };
  }
  return { error: `Provide either "${label}" (JSON object) or "${label}Path" (file path)` };
}

function handleSovereignAibom(args = {}) {
  const target = typeof args.dir === 'string' && args.dir.trim() ? args.dir : process.cwd();
  const checked = resolveExistingDir(target, 'dir');
  return checked.error ? errorResult(checked.error) : jsonResult(generateAibom(checked.dir));
}

function handleSovereignPhpAudit(args = {}) {
  const hasSource = typeof args.source === 'string';
  const hasFile = typeof args.filePath === 'string' && args.filePath.trim().length > 0;
  if (!hasSource && !hasFile) {
    return errorResult('Provide either "source" (PHP string) or "filePath" (path to a PHP file)');
  }
  if (hasSource) {
    return jsonResult(analyzePhpWordPress(args.source, hasFile ? args.filePath.trim() : 'snippet.php'));
  }
  const fileRes = readUtf8FileDirect(args.filePath, 'PHP file');
  if (fileRes.error) return errorResult(fileRes.error);
  return jsonResult(analyzePhpWordPress(fileRes.text, args.filePath.trim()));
}

function handleSovereignIdeAudit(args = {}) {
  const checked = resolveExistingDir(args.dir, 'dir');
  return checked.error ? errorResult(checked.error) : jsonResult(auditIdeExtensionDir(checked.dir));
}

function handleSovereignCiTemplate(args = {}) {
  const vcs = typeof args.vcs === 'string' ? args.vcs.trim() : '';
  if (!vcs || !TEMPLATE_CATALOG[vcs]) {
    return errorResult(`Unsupported vcs "${vcs}". Expected one of: ${Object.keys(TEMPLATE_CATALOG).join(', ')}`);
  }
  try {
    const { id, vcs: target, dialect, installPath, content } = readSovereignTemplate(vcs);
    return jsonResult({ id, vcs: target, dialect, installPath, content });
  } catch (err) {
    return errorResult(`Failed to load sovereign CI template "${vcs}": ${err.message}`);
  }
}

function handleSovereignTrustVerify(args = {}) {
  const input = args && typeof args === 'object' ? args : {};
  const attRes = loadJsonObjectArg(input.attestation, input.attestationPath, 'attestation');
  if (attRes.error) return errorResult(attRes.error);

  const hasBundle = input.trustBundle !== undefined
    || (typeof input.trustBundlePath === 'string' && input.trustBundlePath.trim().length > 0);
  const hasPubKey = (typeof input.publicKeyPem === 'string' && input.publicKeyPem.trim().length > 0)
    || (typeof input.publicKeyPath === 'string' && input.publicKeyPath.trim().length > 0);
  if (!hasBundle && !hasPubKey) return errorResult('Provide either trustBundle/trustBundlePath or publicKeyPem/publicKeyPath');
  if (hasBundle && hasPubKey) return errorResult('Provide either trustBundle/trustBundlePath or publicKeyPem/publicKeyPath, not both');

  const expected = {};
  for (const field of ['commitSha', 'repo', 'requireVerdict']) {
    if (input[field] !== undefined) {
      if (typeof input[field] !== 'string' || !input[field].trim()) {
        return errorResult(`${field} must be a non-empty string when provided`);
      }
      expected[field] = input[field].trim();
    }
  }

  if (hasBundle) {
    const bundleRes = loadJsonObjectArg(input.trustBundle, input.trustBundlePath, 'trustBundle');
    if (bundleRes.error) return errorResult(bundleRes.error);
    return jsonResult({ mode: 'trust-bundle', ...verifyWithTrustBundle(attRes.value, bundleRes.value, expected) });
  }

  let publicKeyPem = typeof input.publicKeyPem === 'string' ? input.publicKeyPem : '';
  if (!publicKeyPem.trim()) {
    const keyRes = readUtf8FileDirect(input.publicKeyPath, 'publicKeyPath');
    if (keyRes.error) return errorResult(keyRes.error);
    publicKeyPem = keyRes.text;
  }
  return jsonResult({ mode: 'public-key', ...verifyMergeAttestation(attRes.value, publicKeyPem, expected) });
}

function handleSovereignCalibrate(args = {}) {
  const input = args && typeof args === 'object' ? args : {};
  let realCorpusDir = null;
  if (input.realCorpusDir !== undefined && input.realCorpusDir !== null && input.realCorpusDir !== '') {
    const checked = resolveExistingDir(input.realCorpusDir, 'realCorpusDir');
    if (checked.error) return errorResult(checked.error);
    realCorpusDir = checked.dir;
  }
  const opts = { realCorpusDir };
  if (input.maxFiles !== undefined) {
    const n = Number(input.maxFiles);
    if (!Number.isInteger(n) || n < 1 || n > 10000) return errorResult('maxFiles must be an integer between 1 and 10000');
    opts.maxFiles = n;
  }
  const report = calibrateSovereignProvers(opts);
  const { tp, fp, tn, fn } = report.syntheticControlSuite.totals;
  return jsonResult({
    ...report,
    totalFalsePositives: fp,
    totalTruePositives: tp,
    totalTrueNegatives: tn,
    totalFalseNegatives: fn,
  });
}

function dispatchSovereignTool(name, args = {}, opts = {}) {
  switch (name) {
    case 'sovereign_aibom': return handleSovereignAibom(args);
    case 'sovereign_php_audit': return handleSovereignPhpAudit(args);
    case 'sovereign_ide_audit': return handleSovereignIdeAudit(args);
    case 'sovereign_ci_template': return handleSovereignCiTemplate(args);
    case 'sovereign_trust_verify': return handleSovereignTrustVerify(args);
    case 'sovereign_calibrate': return handleSovereignCalibrate(args);
    default: {
      const ext = dispatchExtendedSovereignTool(name, args);
      return ext !== null ? ext : dispatchPostureMcpTool(name, args, opts);
    }
  }
}

module.exports = {
  SOVEREIGN_TOOL_NAMES,
  EXTENDED_SOVEREIGN_TOOL_NAMES,
  EXTENDED_SOVEREIGN_TOOL_DEFS,
  POSTURE_MCP_TOOL_NAMES,
  POSTURE_MCP_TOOLS,
  ALL_SOVEREIGN_TOOL_NAMES,
  handleSovereignAibom,
  handleSovereignPhpAudit,
  handleSovereignIdeAudit,
  handleSovereignCiTemplate,
  handleSovereignTrustVerify,
  handleSovereignCalibrate,
  dispatchSovereignTool,
};
