'use strict';

/**
 * Offline, zero-egress Sovereign Enterprise MCP tool handlers.
 *
 * Delegated from `bin/gatetest-mcp.mjs` so the MCP server stays modular while
 * exposing CycloneDX 1.6 AIBOM generation, PHP/WordPress AST security auditing,
 * IDE extension provenance/malware auditing, and SHA-pinned cross-VCS CI
 * attestation templates with zero network egress and zero checkout mutations.
 */

const fs = require('node:fs');
const path = require('node:path');
const { generateAibom } = require('./aibom-cyclonedx');
const { analyzePhpWordPress } = require('./ast-php');
const { auditIdeExtensionDir } = require('./ide-extension-audit');
const { TEMPLATE_CATALOG, readSovereignTemplate } = require('./sovereign-ci-templates');

const MAX_PHP_BYTES = 1024 * 1024;
const SOVEREIGN_TOOL_NAMES = Object.freeze([
  'sovereign_aibom',
  'sovereign_php_audit',
  'sovereign_ide_audit',
  'sovereign_ci_template',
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
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    return { error: `Cannot access ${label} "${abs}": ${err.code || err.message}` };
  }
  if (!stat.isDirectory()) {
    return { error: `${label} "${abs}" is not a directory` };
  }
  return { dir: abs };
}

function handleSovereignAibom(args = {}) {
  const target = typeof args.dir === 'string' && args.dir.trim() ? args.dir : process.cwd();
  const checked = resolveExistingDir(target, 'dir');
  if (checked.error) return errorResult(checked.error);
  const bom = generateAibom(checked.dir);
  return jsonResult(bom);
}

function handleSovereignPhpAudit(args = {}) {
  const hasSource = typeof args.source === 'string';
  const hasFile = typeof args.filePath === 'string' && args.filePath.trim().length > 0;
  if (!hasSource && !hasFile) {
    return errorResult('Provide either "source" (PHP string) or "filePath" (path to a PHP file)');
  }
  if (hasSource) {
    const label = hasFile ? args.filePath.trim() : 'snippet.php';
    return jsonResult(analyzePhpWordPress(args.source, label));
  }
  const abs = path.resolve(args.filePath.trim());
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    return errorResult(`Cannot access PHP file "${abs}": ${err.code || err.message}`);
  }
  if (!stat.isFile()) {
    return errorResult(`"${abs}" is not a file`);
  }
  if (stat.size > MAX_PHP_BYTES) {
    return errorResult(`PHP file "${abs}" exceeds ${MAX_PHP_BYTES} byte audit cap (${stat.size} bytes)`);
  }
  let src;
  try {
    src = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return errorResult(`Failed to read PHP file "${abs}": ${err.code || err.message}`);
  }
  return jsonResult(analyzePhpWordPress(src, args.filePath.trim()));
}

function handleSovereignIdeAudit(args = {}) {
  const checked = resolveExistingDir(args.dir, 'dir');
  if (checked.error) return errorResult(checked.error);
  return jsonResult(auditIdeExtensionDir(checked.dir));
}

function handleSovereignCiTemplate(args = {}) {
  const vcs = typeof args.vcs === 'string' ? args.vcs.trim() : '';
  const supported = Object.keys(TEMPLATE_CATALOG);
  if (!vcs || !TEMPLATE_CATALOG[vcs]) {
    return errorResult(`Unsupported vcs "${vcs}". Expected one of: ${supported.join(', ')}`);
  }
  try {
    const tpl = readSovereignTemplate(vcs);
    return jsonResult({
      id: tpl.id,
      vcs: tpl.vcs,
      dialect: tpl.dialect,
      installPath: tpl.installPath,
      content: tpl.content,
    });
  } catch (err) {
    return errorResult(`Failed to load sovereign CI template "${vcs}": ${err.message}`);
  }
}

function dispatchSovereignTool(name, args = {}) {
  switch (name) {
    case 'sovereign_aibom': return handleSovereignAibom(args);
    case 'sovereign_php_audit': return handleSovereignPhpAudit(args);
    case 'sovereign_ide_audit': return handleSovereignIdeAudit(args);
    case 'sovereign_ci_template': return handleSovereignCiTemplate(args);
    default: return null;
  }
}

module.exports = {
  SOVEREIGN_TOOL_NAMES,
  handleSovereignAibom,
  handleSovereignPhpAudit,
  handleSovereignIdeAudit,
  handleSovereignCiTemplate,
  dispatchSovereignTool,
};
