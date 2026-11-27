'use strict';

/**
 * Strict OASIS SARIF 2.1.0 Structural Schema Validator (`sarif-validator.js`).
 *
 * Pure, deterministic, zero-dependency structural verifier for SARIF 2.1.0
 * documents emitted by GateTest Sovereign and revenue verification packs.
 */

const VALID_SARIF_LEVELS = new Set(['error', 'warning', 'note', 'none']);
const HAS_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MALFORMED_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Validate a relative SARIF artifactLocation.uri value.
 * Rejects empty paths, backslashes, leading slashes, URI schemes, control chars,
 * and parent-directory traversal segments.
 * @param {unknown} uri
 * @returns {boolean}
 */
function isValidArtifactUri(uri) {
  if (typeof uri !== 'string') return false;
  const trimmed = uri.trim();
  if (!trimmed || trimmed !== uri) return false;
  if (HAS_CONTROL_CHAR_RE.test(uri)) return false;
  if (uri.includes('\\') || uri.startsWith('/')) return false;
  if (MALFORMED_SCHEME_RE.test(uri)) return false;
  const segments = uri.split('/');
  if (segments.some((seg) => seg === '..' || seg === '')) return false;
  return true;
}

function validateRuleDescriptor(rule, runIdx, ruleIdx, seenRuleIds, errors) {
  const prefix = `runs[${runIdx}].tool.driver.rules[${ruleIdx}]`;
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof rule.id !== 'string' || !rule.id.trim()) {
    errors.push(`${prefix}.id must be a non-empty string`);
  } else if (seenRuleIds.has(rule.id)) {
    errors.push(`${prefix}.id "${rule.id}" is duplicated`);
  } else {
    seenRuleIds.add(rule.id);
  }
  if (rule.defaultConfiguration !== undefined) {
    const lvl = rule.defaultConfiguration && rule.defaultConfiguration.level;
    if (lvl !== undefined && !VALID_SARIF_LEVELS.has(lvl)) {
      errors.push(`${prefix}.defaultConfiguration.level "${lvl}" is invalid`);
    }
  }
}

function validateLocation(loc, prefix, errors) {
  if (!loc || typeof loc !== 'object' || Array.isArray(loc)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const phys = loc.physicalLocation;
  if (!phys || typeof phys !== 'object' || Array.isArray(phys)) {
    errors.push(`${prefix}.physicalLocation must be an object`);
    return;
  }
  const art = phys.artifactLocation;
  if (!art || typeof art !== 'object' || !isValidArtifactUri(art.uri)) {
    errors.push(`${prefix}.physicalLocation.artifactLocation.uri must be a valid relative URI`);
  }
  const reg = phys.region;
  if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
    errors.push(`${prefix}.physicalLocation.region must be an object`);
    return;
  }
  if (!Number.isInteger(reg.startLine) || reg.startLine < 1) {
    errors.push(`${prefix}.physicalLocation.region.startLine must be an integer >= 1`);
  }
  if (reg.endLine !== undefined && (!Number.isInteger(reg.endLine) || reg.endLine < reg.startLine)) {
    errors.push(`${prefix}.physicalLocation.region.endLine must be an integer >= startLine`);
  }
  if (reg.startColumn !== undefined && (!Number.isInteger(reg.startColumn) || reg.startColumn < 1)) {
    errors.push(`${prefix}.physicalLocation.region.startColumn must be an integer >= 1`);
  }
}

function validateResult(result, runIdx, resIdx, seenRuleIds, errors) {
  const prefix = `runs[${runIdx}].results[${resIdx}]`;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof result.ruleId !== 'string' || !result.ruleId.trim()) {
    errors.push(`${prefix}.ruleId must be a non-empty string`);
  } else if (seenRuleIds.size > 0 && !seenRuleIds.has(result.ruleId)) {
    errors.push(`${prefix}.ruleId "${result.ruleId}" is not declared in tool.driver.rules`);
  }
  if (typeof result.level !== 'string' || !VALID_SARIF_LEVELS.has(result.level)) {
    errors.push(`${prefix}.level "${result.level}" must be one of error|warning|note|none`);
  }
  if (!result.message || typeof result.message !== 'object' || typeof result.message.text !== 'string' || !result.message.text.trim()) {
    errors.push(`${prefix}.message.text must be a non-empty string`);
  }
  if (!Array.isArray(result.locations) || result.locations.length === 0) {
    errors.push(`${prefix}.locations must be a non-empty array`);
  } else {
    validateLocation(result.locations[0], `${prefix}.locations[0]`, errors);
  }
}

/**
 * Validate a SARIF 2.1.0 log object against the OASIS SARIF 2.1.0 contract.
 * @param {unknown} sarif
 * @returns {{ ok: boolean, errors: string[] }}
 */
function validateSarif210(sarif) {
  const errors = [];
  if (!sarif || typeof sarif !== 'object' || Array.isArray(sarif)) {
    return { ok: false, errors: ['SARIF document must be a JSON object'] };
  }
  if (typeof sarif.$schema !== 'string' || !sarif.$schema.includes('sarif') || !sarif.$schema.includes('2.1.0')) {
    errors.push('$schema must reference an OASIS SARIF 2.1.0 schema URI');
  }
  if (sarif.version !== '2.1.0') {
    errors.push(`version must be "2.1.0" (got "${sarif.version}")`);
  }
  if (!Array.isArray(sarif.runs) || sarif.runs.length === 0) {
    errors.push('runs must be a non-empty array');
    return { ok: false, errors };
  }

  sarif.runs.forEach((run, runIdx) => {
    if (!run || typeof run !== 'object' || Array.isArray(run)) {
      errors.push(`runs[${runIdx}] must be an object`);
      return;
    }
    const driver = run.tool && run.tool.driver;
    if (!driver || typeof driver !== 'object' || Array.isArray(driver)) {
      errors.push(`runs[${runIdx}].tool.driver must be an object`);
    } else {
      if (typeof driver.name !== 'string' || !driver.name.trim()) {
        errors.push(`runs[${runIdx}].tool.driver.name must be a non-empty string`);
      }
      if (!Array.isArray(driver.rules)) {
        errors.push(`runs[${runIdx}].tool.driver.rules must be an array`);
      }
    }
    const seenRuleIds = new Set();
    if (driver && Array.isArray(driver.rules)) {
      driver.rules.forEach((rule, ruleIdx) => validateRuleDescriptor(rule, runIdx, ruleIdx, seenRuleIds, errors));
    }
    if (!Array.isArray(run.results)) {
      errors.push(`runs[${runIdx}].results must be an array`);
    } else {
      run.results.forEach((res, resIdx) => validateResult(res, runIdx, resIdx, seenRuleIds, errors));
    }
  });

  return { ok: errors.length === 0, errors };
}

module.exports = {
  VALID_SARIF_LEVELS,
  isValidArtifactUri,
  validateSarif210,
};
