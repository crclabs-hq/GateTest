'use strict';

/**
 * VS Code Marketplace and Open VSX (Cursor / Windsurf) extension manifest and
 * packaging asset verifier (GT-F.62). Enforces PASSED / BLOCKED / NOT CHECKED.
 */

const fs = require('fs');
const path = require('path');

const ALL_TARGETS = Object.freeze(['vscode', 'cursor', 'windsurf']);
const OPEN_VSX_TARGETS = Object.freeze(['cursor', 'windsurf']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OPEN_VSX_MAX_MINOR = 105;

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const PUBLISHER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ENGINE_TOKEN_RE = /^(\^|~|>=|>|<=|<|=)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const SEE_LICENSE_RE = /^SEE LICENSE IN (.+)$/i;
const OSS_LICENSE_RE = /\b(?:MIT|ISC|BSD(?:-[0-9A-Za-z.-]+)?|Apache(?:-[0-9A-Za-z.-]+)?|GPL(?:-[0-9A-Za-z.-]+)?|LGPL(?:-[0-9A-Za-z.-]+)?|AGPL(?:-[0-9A-Za-z.-]+)?|MPL(?:-[0-9A-Za-z.-]+)?|Unlicense|CC0-1\.0|WTFPL|Zlib)\b/i;
const OSS_BODY_RE = /\b(?:MIT License|Permission is hereby granted, free of charge|Apache License, Version 2\.0|GNU GENERAL PUBLIC LICENSE)\b/i;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const addViolation = (violations, code, field, message, targets = ALL_TARGETS) => {
  violations.push({ code, field, severity: 'error', targets: [...targets], message });
};

const MIN_ICON_PX = 128;

function isSafeRelativePath(rel) {
  if (!isNonEmptyString(rel) || rel.includes('\0')) return false;
  if (path.isAbsolute(rel) || /^[\\/]/.test(rel) || /^[A-Za-z]:/.test(rel)) return false;
  return !rel.split(/[\\/]+/).includes('..');
}

function hasPngMagic(bytes) {
  if (!bytes || bytes.length < PNG_MAGIC.length) return false;
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

function parsePngDimensions(bytes) {
  if (!hasPngMagic(bytes) || bytes.length < 24) return null;
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function buildDiskIo(extensionDir) {
  const root = path.resolve(extensionDir);
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch (err) { realRoot = err ? root : root; }
  const resolveContained = (rel) => {
    if (!isSafeRelativePath(rel)) return null;
    const candidate = path.resolve(root, rel);
    if (!candidate.startsWith(root + path.sep)) return null;
    try {
      const real = fs.realpathSync(candidate);
      return real.startsWith(realRoot + path.sep) ? real : null;
    } catch (err) { return err && err.code === 'ENOENT' ? null : null; }
  };
  return {
    fileExists: (rel) => {
      const full = resolveContained(rel);
      if (!full) return false;
      try { return fs.statSync(full).isFile(); } catch (err) { return Boolean(err && false); }
    },
    readFileBytes: (rel) => {
      const full = resolveContained(rel);
      if (!full) return null;
      try { return fs.readFileSync(full); } catch (err) { return err ? null : null; }
    },
  };
}

function notCheckedResult(reason) {
  return {
    status: 'NOT CHECKED',
    reason,
    targets: { vscode: 'NOT CHECKED', cursor: 'NOT CHECKED', windsurf: 'NOT CHECKED' },
    violations: [],
    checkedAssets: {},
  };
}

function validateCoreFields(manifest, violations) {
  if (!isNonEmptyString(manifest.name) || !NAME_RE.test(manifest.name.trim())) addViolation(violations, 'invalid-name', 'name', 'Extension name must be a valid lowercase Marketplace/Open VSX slug.');
  if (!isNonEmptyString(manifest.displayName)) addViolation(violations, 'missing-field', 'displayName', 'Extension displayName is required.');
  if (!isNonEmptyString(manifest.publisher) || !PUBLISHER_RE.test(manifest.publisher.trim())) addViolation(violations, 'invalid-publisher', 'publisher', 'Extension publisher must be a valid Marketplace/Open VSX identifier.');
  if (!isNonEmptyString(manifest.version) || !SEMVER_RE.test(manifest.version.trim())) addViolation(violations, 'invalid-version', 'version', 'Extension version must be valid SemVer (e.g. 1.1.4).');
  if (Array.isArray(manifest.enabledApiProposals) && manifest.enabledApiProposals.length > 0) addViolation(violations, 'proposed-api-disallowed', 'enabledApiProposals', 'Proposed VS Code APIs are disallowed on Marketplace and Open VSX.');
}

function validateVscodeEngine(engines, violations) {
  const raw = isPlainObject(engines) ? engines.vscode : null;
  if (!isNonEmptyString(raw)) return addViolation(violations, 'missing-field', 'engines.vscode', 'engines.vscode version range is required.');
  const tokens = raw.trim().split(/\s+/);
  const parsed = tokens.map((t) => ENGINE_TOKEN_RE.exec(t));
  if (tokens.some((t) => t === '*' || t.toLowerCase() === 'latest') || parsed.some((m) => !m)) {
    return addViolation(violations, 'invalid-engines-vscode', 'engines.vscode', `engines.vscode "${raw}" is not a valid semver range for Marketplace/Open VSX.`);
  }
  const lower = parsed.find((m) => !m[1] || ['^', '~', '>=', '>', '='].includes(m[1]));
  if (!lower) return addViolation(violations, 'invalid-engines-vscode', 'engines.vscode', `engines.vscode "${raw}" must declare a minimum compatible version.`);
  const [major, minor] = [Number(lower[2]), Number(lower[3])];
  if (major !== 1) return addViolation(violations, 'unsupported-engines-major', 'engines.vscode', `engines.vscode "${raw}" uses unsupported major version ${major}.`);
  if (minor > OPEN_VSX_MAX_MINOR) {
    addViolation(violations, 'open-vsx-engine-too-new', 'engines.vscode', `engines.vscode "${raw}" exceeds Cursor/Windsurf Open VSX baseline (1.${OPEN_VSX_MAX_MINOR}).`, OPEN_VSX_TARGETS);
  }
}

function validateActivationAndContributes(manifest, violations) {
  const events = manifest.activationEvents;
  if (!Array.isArray(events) || events.some((e) => !isNonEmptyString(e))) addViolation(violations, 'invalid-activation-events', 'activationEvents', 'activationEvents must be an array of non-empty strings.');
  else if (events.some((e) => e.trim() === '*')) addViolation(violations, 'wildcard-activation-event', 'activationEvents', 'Wildcard "*" activationEvent fails Marketplace startup checks.');
  const contributes = manifest.contributes;
  if (!isPlainObject(contributes) || Object.keys(contributes).length === 0) return addViolation(violations, 'invalid-contributes', 'contributes', 'contributes must be a non-empty object declaring commands, views, or settings.');
  if (contributes.commands !== undefined) {
    const ok = Array.isArray(contributes.commands) && contributes.commands.every((c) => isPlainObject(c) && isNonEmptyString(c.command) && isNonEmptyString(c.title));
    if (!ok) addViolation(violations, 'invalid-contributes-commands', 'contributes.commands', 'contributes.commands entries require non-empty command and title.');
  }
  const hasImplicit = (Array.isArray(contributes.commands) && contributes.commands.length > 0) || isPlainObject(contributes.views) || (Array.isArray(contributes.languages) && contributes.languages.length > 0);
  if (Array.isArray(events) && events.length === 0 && !hasImplicit) addViolation(violations, 'empty-activation-events', 'activationEvents', 'activationEvents cannot be empty without contributed commands, views, or languages.');
}

function validateLicense(license, io, violations, checkedAssets) {
  if (!isNonEmptyString(license)) return addViolation(violations, 'missing-field', 'license', 'Proprietary license declaration is required.');
  const trimmed = license.trim();
  if (OSS_LICENSE_RE.test(trimmed)) return addViolation(violations, 'license-not-proprietary', 'license', `License "${trimmed}" declares OSS; extension must declare proprietary terms.`);
  const seeMatch = SEE_LICENSE_RE.exec(trimmed);
  if (!seeMatch) {
    if (trimmed.toUpperCase() !== 'UNLICENSED' && !/proprietary/i.test(trimmed)) addViolation(violations, 'license-not-proprietary', 'license', `License "${trimmed}" must be "SEE LICENSE IN <file>", "UNLICENSED", or proprietary.`);
    return;
  }
  const licPath = seeMatch[1].trim();
  const asset = { path: licPath, status: 'NOT CHECKED', exists: null, bytes: null };
  checkedAssets.license = asset;
  if (!isSafeRelativePath(licPath)) { asset.status = 'BLOCKED'; return addViolation(violations, 'unsafe-asset-path', 'license', `License path "${licPath}" must be a safe relative path.`); }
  if (!io.canCheckExists) return;
  asset.exists = Boolean(io.fileExists(licPath));
  if (!asset.exists) { asset.status = 'BLOCKED'; return addViolation(violations, 'license-file-missing', 'license', `License file "${licPath}" does not exist on disk.`); }
  if (!io.canReadBytes) return;
  const bytes = io.readFileBytes(licPath);
  asset.bytes = bytes ? bytes.length : 0;
  if (!bytes || bytes.length === 0) { asset.status = 'BLOCKED'; return addViolation(violations, 'license-file-empty', 'license', `License file "${licPath}" is empty.`); }
  if (OSS_BODY_RE.test(Buffer.from(bytes).toString('utf8'))) { asset.status = 'BLOCKED'; return addViolation(violations, 'license-file-oss-mismatch', 'license', `License file "${licPath}" contains OSS license text instead of proprietary terms.`); }
  asset.status = 'PASSED';
}

function validateIconAsset(icon, io, violations, checkedAssets) {
  const asset = { path: typeof icon === 'string' ? icon : null, status: 'NOT CHECKED', exists: null, validPng: null, bytes: null, width: null, height: null };
  checkedAssets.icon = asset;
  const fail = (code, msg, markInvalid = true) => { asset.status = 'BLOCKED'; if (markInvalid) asset.validPng = false; addViolation(violations, code, 'icon', msg); };
  if (!isNonEmptyString(icon)) return fail('missing-field', 'Extension icon path is required.', false);
  const rel = icon.trim();
  if (!isSafeRelativePath(rel)) return fail('unsafe-asset-path', `Icon path "${rel}" must be a safe relative path.`);
  if (/\.svg$/i.test(rel)) return fail('icon-svg-rejected', `Icon "${rel}" is SVG; VS Code Marketplace and Open VSX require PNG.`);
  if (!/\.png$/i.test(rel)) return fail('icon-invalid-format', `Icon "${rel}" must use a .png file extension.`);
  if (!io.canCheckExists) return;
  asset.exists = Boolean(io.fileExists(rel));
  if (!asset.exists) return fail('icon-missing', `Icon file "${rel}" does not exist on disk.`);
  if (!io.canReadBytes) return;
  const bytes = io.readFileBytes(rel);
  asset.bytes = bytes ? bytes.length : 0;
  if (!bytes || bytes.length === 0) return fail('icon-empty', `Icon file "${rel}" is empty.`);
  if (!hasPngMagic(bytes)) return fail('icon-invalid-png-magic', `Icon "${rel}" lacks valid PNG magic bytes (89 50 4E 47 0D 0A 1A 0A).`);
  const dims = parsePngDimensions(bytes);
  if (dims) {
    asset.width = dims.width;
    asset.height = dims.height;
    if (dims.width === 0 || dims.height === 0) return fail('icon-corrupt-ihdr', `Icon "${rel}" has invalid 0px IHDR dimensions.`);
    if (dims.width < MIN_ICON_PX || dims.height < MIN_ICON_PX) return fail('icon-too-small', `Icon "${rel}" is ${dims.width}x${dims.height}; the Marketplace and Open VSX need at least ${MIN_ICON_PX}x${MIN_ICON_PX}.`);
    if (dims.width !== dims.height) return fail('icon-not-square', `Icon "${rel}" is ${dims.width}x${dims.height}; the icon must be square.`);
  }
  asset.validPng = true;
  asset.status = 'PASSED';
}

function validateMainAsset(manifest, io, violations, checkedAssets) {
  const main = manifest.main;
  const asset = { path: typeof main === 'string' ? main : null, status: 'NOT CHECKED', exists: null, bytes: null };
  checkedAssets.main = asset;
  if (!isNonEmptyString(main)) { asset.status = 'BLOCKED'; return addViolation(violations, 'missing-field', 'main', 'Extension main entrypoint is required.'); }
  const rel = main.trim();
  if (!isSafeRelativePath(rel)) { asset.status = 'BLOCKED'; return addViolation(violations, 'unsafe-asset-path', 'main', `Main entrypoint "${rel}" must be a safe relative path.`); }
  if (!io.canCheckExists) return;
  asset.exists = Boolean(io.fileExists(rel));
  if (!asset.exists) {
    asset.status = 'BLOCKED';
    const hasBuild = isPlainObject(manifest.scripts) && (manifest.scripts.compile || manifest.scripts['vscode:prepublish']);
    return addViolation(violations, 'main-entrypoint-missing', 'main', `Main entrypoint "${rel}" does not exist on disk${hasBuild ? ' (compile extension before packaging)' : ''}.`);
  }
  if (io.canReadBytes) {
    const bytes = io.readFileBytes(rel);
    asset.bytes = bytes ? bytes.length : 0;
    if (!bytes || bytes.length === 0) { asset.status = 'BLOCKED'; return addViolation(violations, 'main-entrypoint-empty', 'main', `Main entrypoint "${rel}" is empty.`); }
  }
  asset.status = 'PASSED';
}

function validateReadmeAsset(io, violations, checkedAssets) {
  const asset = { path: 'README.md', status: 'NOT CHECKED', exists: null, bytes: null };
  checkedAssets.readme = asset;
  if (!io.canCheckExists) return;
  const found = ['README.md', 'readme.md'].find((p) => io.fileExists(p)) || null;
  asset.exists = Boolean(found);
  if (!found) { asset.status = 'BLOCKED'; return addViolation(violations, 'readme-missing', 'readme', 'README.md is missing; Marketplace and Open VSX require documentation.'); }
  asset.path = found;
  if (io.canReadBytes) {
    const bytes = io.readFileBytes(found);
    asset.bytes = bytes ? bytes.length : 0;
    if (!bytes || bytes.length === 0) { asset.status = 'BLOCKED'; return addViolation(violations, 'readme-empty', 'readme', `${found} is empty.`); }
  }
  asset.status = 'PASSED';
}

function auditIdeExtensionManifest(manifest, options = {}) {
  if (!isPlainObject(manifest)) return notCheckedResult('Manifest is missing or not a JSON object.');
  const diskIo = isNonEmptyString(options.extensionDir) ? buildDiskIo(options.extensionDir) : null;
  const fileExists = typeof options.fileExists === 'function' ? options.fileExists : (diskIo ? diskIo.fileExists : null);
  const readFileBytes = typeof options.readFileBytes === 'function' ? options.readFileBytes : (diskIo ? diskIo.readFileBytes : null);
  const io = { fileExists, readFileBytes, canCheckExists: Boolean(fileExists), canReadBytes: Boolean(readFileBytes) };
  const violations = [];
  const checkedAssets = {};
  validateCoreFields(manifest, violations);
  validateVscodeEngine(manifest.engines, violations);
  validateActivationAndContributes(manifest, violations);
  validateLicense(manifest.license, io, violations, checkedAssets);
  validateIconAsset(manifest.icon, io, violations, checkedAssets);
  validateMainAsset(manifest, io, violations, checkedAssets);
  validateReadmeAsset(io, violations, checkedAssets);
  const hasUnchecked = Object.values(checkedAssets).some((a) => a && a.status === 'NOT CHECKED');
  const targets = {};
  for (const t of ALL_TARGETS) {
    targets[t] = violations.some((v) => v.targets.includes(t)) ? 'BLOCKED' : (hasUnchecked ? 'NOT CHECKED' : 'PASSED');
  }
  return { status: violations.length > 0 ? 'BLOCKED' : (hasUnchecked ? 'NOT CHECKED' : 'PASSED'), targets, violations, checkedAssets };
}

function auditRepoIdeExtension(extensionDir) {
  if (!isNonEmptyString(extensionDir)) return notCheckedResult('Extension directory path was not provided.');
  const resolved = path.resolve(extensionDir);
  let stat = null;
  try { stat = fs.statSync(resolved); } catch (err) { return notCheckedResult(`Extension directory not accessible (${err.code || err.message}): ${extensionDir}`); }
  if (!stat.isDirectory()) return notCheckedResult(`Extension path is not a directory: ${extensionDir}`);
  const pkgPath = path.join(resolved, 'package.json');
  let raw = null;
  try { raw = fs.readFileSync(pkgPath, 'utf8'); } catch (err) { return notCheckedResult(`Extension package.json not readable (${err.code || err.message}): ${pkgPath}`); }
  let manifest = null;
  try { manifest = JSON.parse(raw); } catch (err) { return notCheckedResult(`Extension package.json contains invalid JSON: ${err.message}`); }
  if (!isPlainObject(manifest)) return notCheckedResult('Extension package.json root must be a JSON object.');
  return auditIdeExtensionManifest(manifest, { extensionDir: resolved });
}

module.exports = { ALL_TARGETS, PNG_MAGIC, hasPngMagic, parsePngDimensions, auditIdeExtensionManifest, auditRepoIdeExtension };
