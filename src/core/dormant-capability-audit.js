'use strict';

/**
 * Dormant-capability inventory auditor ("built means on", GT-S.0).
 * Inspects modules on disk, registry entries, default suites, and feature-flag
 * definitions with three-state honesty (PASSED / BLOCKED / NOT CHECKED).
 */

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const HELPER_FILE_RE = /^(?:index|base-module)\.js$|(?:^|-)(?:helpers?|utils?|types|index)\.js$/;
const STANDALONE_MODULE_RE = /\bextends\s+BaseModule\b|\bcreateLanguageModule\s*\(/;
const LOCAL_REQUIRE_RE = /require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g;

function notCheckedModules(reason) {
  return {
    status: 'NOT CHECKED', reason, totalFiles: 0, activeCount: 0, helperCount: 0,
    dormantModules: [], unregisteredModules: [], entries: [],
  };
}

function normalizeRegisteredModules(registeredModules) {
  if (!registeredModules || typeof registeredModules !== 'object' || Array.isArray(registeredModules)) return null;
  const pairs = registeredModules instanceof Map ? Array.from(registeredModules.entries()) : Object.entries(registeredModules);
  const fileToNames = new Map();
  for (const [name, relPath] of pairs) {
    if (typeof name !== 'string' || !name || typeof relPath !== 'string' || !relPath) return null;
    const base = path.basename(relPath);
    if (!fileToNames.has(base)) fileToNames.set(base, []);
    fileToNames.get(base).push(name);
  }
  return fileToNames;
}

function normalizeSuiteModules(suiteModules) {
  if (suiteModules instanceof Set) return new Set(Array.from(suiteModules).filter((n) => typeof n === 'string'));
  if (Array.isArray(suiteModules)) return new Set(suiteModules.filter((n) => typeof n === 'string'));
  if (!suiteModules || typeof suiteModules !== 'object') return null;
  const union = new Set();
  for (const list of Object.values(suiteModules)) {
    if (!Array.isArray(list)) return null;
    for (const name of list) if (typeof name === 'string') union.add(name);
  }
  return union;
}

function findReachableHelpers(contentsByFile, registeredFiles) {
  const reachable = new Set();
  const queue = Array.from(registeredFiles).filter((f) => contentsByFile.has(f));
  while (queue.length > 0) {
    const source = contentsByFile.get(queue.shift()) || '';
    for (const match of source.matchAll(LOCAL_REQUIRE_RE)) {
      const target = match[1].endsWith('.js') ? match[1] : `${match[1]}.js`;
      if (!contentsByFile.has(target) || registeredFiles.has(target) || reachable.has(target)) continue;
      if (STANDALONE_MODULE_RE.test(contentsByFile.get(target))) continue;
      reachable.add(target);
      queue.push(target);
    }
  }
  return reachable;
}

function readJsDirectory(modulesDir) {
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(modulesDir, { withFileTypes: true });
  } catch (err) { // error-ok — unreadable modulesDir surfaces as NOT CHECKED
    return { error: `modulesDir unreadable: ${err.code || err.message}` };
  }
  const jsFiles = dirEntries.filter((e) => e.isFile() && e.name.endsWith('.js')).map((e) => e.name).sort();
  const contentsByFile = new Map();
  for (const file of jsFiles) {
    try {
      contentsByFile.set(file, fs.readFileSync(path.join(modulesDir, file), 'utf8'));
    } catch (err) { // error-ok — unreadable source file surfaces as NOT CHECKED
      return { error: `cannot read module file ${file}: ${err.code || err.message}` };
    }
  }
  return { jsFiles, contentsByFile };
}

function classifyCandidates(candidateFiles, fileToNames, suiteSet) {
  const dormantModules = [];
  const unregisteredModules = [];
  const entries = [];
  let activeCount = 0;
  for (const file of candidateFiles) {
    const names = fileToNames.get(file);
    if (!names) {
      unregisteredModules.push({ file, classification: 'unregistered_dormant' });
      entries.push({ name: null, file, classification: 'unregistered_dormant' });
      continue;
    }
    for (const name of names) {
      const classification = suiteSet.has(name) ? 'active' : 'registered_not_in_suite';
      entries.push({ name, file, classification });
      if (classification === 'active') activeCount += 1;
      else dormantModules.push({ name, file, classification });
    }
  }
  dormantModules.sort((a, b) => a.name.localeCompare(b.name));
  unregisteredModules.sort((a, b) => a.file.localeCompare(b.file));
  return { activeCount, dormantModules, unregisteredModules, entries };
}

function auditDormantModules({ modulesDir, registeredModules, suiteModules } = {}) {
  if (typeof modulesDir !== 'string' || !modulesDir) return notCheckedModules('modulesDir must be a non-empty string');
  const fileToNames = normalizeRegisteredModules(registeredModules);
  if (!fileToNames) return notCheckedModules('registeredModules must map module names to file paths');
  const suiteSet = normalizeSuiteModules(suiteModules);
  if (!suiteSet) return notCheckedModules('suiteModules must be a Set, Array, or suites map');

  const dirData = readJsDirectory(modulesDir);
  if (dirData.error) return notCheckedModules(dirData.error);

  const registeredFiles = new Set(fileToNames.keys());
  const reachableHelpers = findReachableHelpers(dirData.contentsByFile, registeredFiles);
  const candidateFiles = [];
  let helperCount = 0;
  for (const file of dirData.jsFiles) {
    if (!registeredFiles.has(file) && (HELPER_FILE_RE.test(file) || reachableHelpers.has(file))) helperCount += 1;
    else candidateFiles.push(file);
  }
  if (candidateFiles.length === 0) return notCheckedModules('no module files found in modulesDir');

  const { activeCount, dormantModules, unregisteredModules, entries } = classifyCandidates(candidateFiles, fileToNames, suiteSet);
  const status = dormantModules.length > 0 || unregisteredModules.length > 0 ? 'BLOCKED' : 'PASSED';
  return { status, totalFiles: candidateFiles.length, activeCount, helperCount, dormantModules, unregisteredModules, entries };
}

function validateFlag(flag, index) {
  if (!flag || typeof flag !== 'object') return `flag at index ${index} must be an object`;
  if (typeof flag.name !== 'string' || !flag.name.trim()) return `flag at index ${index} missing valid name`;
  if (typeof flag.defaultEnabled !== 'boolean') return `flag "${flag.name}" missing boolean defaultEnabled`;
  if (!Number.isInteger(flag.wiredCallSites) || flag.wiredCallSites < 0) return `flag "${flag.name}" requires non-negative integer wiredCallSites`;
  return null;
}

function auditDormantFlags(flagDefinitions) {
  const notChecked = (reason) => ({ status: 'NOT CHECKED', reason, dormantFlags: [], deadFlags: [], activeFlags: [], exemptFlags: [] });
  if (!Array.isArray(flagDefinitions)) return notChecked('flagDefinitions must be an array');
  const dormantFlags = [];
  const deadFlags = [];
  const activeFlags = [];
  const exemptFlags = [];
  for (let i = 0; i < flagDefinitions.length; i += 1) {
    const flag = flagDefinitions[i];
    const invalid = validateFlag(flag, i);
    if (invalid) return notChecked(invalid);
    const { name, defaultEnabled, wiredCallSites, retired = false, ownerApprovalRequired = false } = flag;
    if (retired) { exemptFlags.push({ name, defaultEnabled, wiredCallSites, reason: 'retired' }); continue; }
    if (ownerApprovalRequired) {
      if (defaultEnabled && wiredCallSites > 0) activeFlags.push({ name, defaultEnabled, wiredCallSites, classification: 'active_flag' });
      else exemptFlags.push({ name, defaultEnabled, wiredCallSites, reason: 'owner_approval_required' });
      continue;
    }
    if (wiredCallSites === 0) deadFlags.push({ name, defaultEnabled, wiredCallSites, classification: 'dead_flag' });
    else if (!defaultEnabled) dormantFlags.push({ name, defaultEnabled, wiredCallSites, classification: 'dormant_flag' });
    else activeFlags.push({ name, defaultEnabled, wiredCallSites, classification: 'active_flag' });
  }
  return { status: dormantFlags.length > 0 || deadFlags.length > 0 ? 'BLOCKED' : 'PASSED', dormantFlags, deadFlags, activeFlags, exemptFlags };
}

function propKey(prop) {
  if (!prop || prop.type !== 'Property' || prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'Literal') return String(prop.key.value);
  return null;
}

function findObjectByName(ast, varName) {
  for (const stmt of ast.body) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations) {
      if (decl.id && decl.id.type === 'Identifier' && decl.id.name === varName && decl.init && decl.init.type === 'ObjectExpression') {
        return decl.init;
      }
    }
  }
  return null;
}

function parseRepoSources(repoRoot) {
  const regPath = path.join(repoRoot, 'src', 'core', 'registry.js');
  const cfgPath = path.join(repoRoot, 'src', 'core', 'config.js');
  let regAst;
  let cfgAst;
  try {
    regAst = acorn.parse(fs.readFileSync(regPath, 'utf8'), { ecmaVersion: 2022, sourceType: 'script' });
    cfgAst = acorn.parse(fs.readFileSync(cfgPath, 'utf8'), { ecmaVersion: 2022, sourceType: 'script' });
  } catch (err) { // error-ok — missing or unparseable registry/config reports NOT CHECKED
    return { error: `cannot parse registry/config: ${err.code || err.message}` };
  }
  const regObj = findObjectByName(regAst, 'BUILT_IN_MODULES');
  const cfgObj = findObjectByName(cfgAst, 'DEFAULT_CONFIG');
  if (!regObj) return { error: 'BUILT_IN_MODULES declaration not found in src/core/registry.js' };
  const suitesProp = cfgObj && cfgObj.properties.find((p) => propKey(p) === 'suites');
  if (!suitesProp || !suitesProp.value || suitesProp.value.type !== 'ObjectExpression') {
    return { error: 'DEFAULT_CONFIG.suites declaration not found in src/core/config.js' };
  }
  const registeredModules = {};
  for (const p of regObj.properties) {
    const key = propKey(p);
    if (key && p.value && p.value.type === 'Literal' && typeof p.value.value === 'string') registeredModules[key] = p.value.value;
  }
  const suites = {};
  for (const p of suitesProp.value.properties) {
    const key = propKey(p);
    if (key && p.value && p.value.type === 'ArrayExpression') {
      suites[key] = p.value.elements.filter((el) => el && el.type === 'Literal' && typeof el.value === 'string').map((el) => el.value);
    }
  }
  return { registeredModules, suites };
}

function auditRepoCapabilities(repoRoot) {
  const notCheckedRepo = (reason) => ({
    ...notCheckedModules(reason), repoRoot: typeof repoRoot === 'string' ? repoRoot : null,
    registeredCount: 0, suiteCount: 0, suites: [],
  });
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return notCheckedRepo('repoRoot must be a non-empty path');
  const resolvedRoot = path.resolve(repoRoot);
  try {
    if (!fs.statSync(resolvedRoot).isDirectory()) return notCheckedRepo('repoRoot is not a directory');
  } catch (err) { // error-ok — unreadable repoRoot reports NOT CHECKED
    return notCheckedRepo(`repoRoot unreadable: ${err.code || err.message}`);
  }
  const parsed = parseRepoSources(resolvedRoot);
  if (parsed.error) return notCheckedRepo(parsed.error);
  const suiteNames = Object.keys(parsed.suites).sort();
  const audit = auditDormantModules({
    modulesDir: path.join(resolvedRoot, 'src', 'modules'),
    registeredModules: parsed.registeredModules,
    suiteModules: parsed.suites,
  });
  return { ...audit, repoRoot: resolvedRoot, registeredCount: Object.keys(parsed.registeredModules).length, suiteCount: suiteNames.length, suites: suiteNames };
}

module.exports = { auditDormantModules, auditDormantFlags, auditRepoCapabilities };
