'use strict';

/** The secret's type as the secrets module states it: exactly one instance, on the check's own line. */
function secretsModuleKind(check) {
  const d = check.details;
  if (!Array.isArray(d) || d.length !== 1 || !d[0] || d[0].line !== check.line) return null;
  return typeof d[0].type === 'string' && d[0].type.trim() ? d[0].type.trim().toLowerCase() : null;
}

/** The secret's type as the security module's secret pattern states it. */
function securityPatternKind(check) {
  return typeof check.patternType === 'string' && check.patternType.trim() ? check.patternType.trim().toLowerCase() : null;
}

module.exports = { secretsModuleKind, securityPatternKind };
