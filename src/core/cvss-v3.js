'use strict';

/**
 * CVSS v3.x base score from a vector string, the one place it is computed.
 *
 * OSV advisories carry `severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/...' }]`:
 * the "score" is the VECTOR, not a number, so parseFloat on it is NaN and every
 * advisory read as LOW (measured against api.osv.dev 2026-11-15 on
 * GHSA-f82v-jwr5-mffw, CVE-2025-29927, which GitHub rates CRITICAL).
 * Formulas: FIRST CVSS v3.1 specification, section 7 (v3.0 differs only in the
 * round-up, which changes a score by at most 0.1 and never moves a band edge
 * that matters for blocking).
 *
 * @param {string} vector e.g. "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N"
 * @returns {number|null} 0-10, or null when the string is not a complete v3 base vector
 */
const WEIGHTS = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  C: { H: 0.56, L: 0.22, N: 0 },
  I: { H: 0.56, L: 0.22, N: 0 },
  A: { H: 0.56, L: 0.22, N: 0 },
};
const PR_WEIGHTS = {
  U: { N: 0.85, L: 0.62, H: 0.27 },
  C: { N: 0.85, L: 0.68, H: 0.5 },
};

function roundUp(x) {
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
}

function parseVector(vector) {
  if (typeof vector !== 'string' || !/^CVSS:3\.[01]\//.test(vector)) return null;
  const m = {};
  for (const part of vector.split('/').slice(1)) {
    const [k, v] = part.split(':');
    if (k && v) m[k] = v;
  }
  return m;
}

function cvssV3BaseScore(vector) {
  const m = parseVector(vector);
  if (!m) return null;
  for (const k of Object.keys(WEIGHTS)) if (!(m[k] in WEIGHTS[k])) return null;
  if (m.S !== 'U' && m.S !== 'C') return null;
  if (!(m.PR in PR_WEIGHTS[m.S])) return null;
  const iss = 1 - (1 - WEIGHTS.C[m.C]) * (1 - WEIGHTS.I[m.I]) * (1 - WEIGHTS.A[m.A]);
  const impact = m.S === 'U' ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
  const exploitability = 8.22 * WEIGHTS.AV[m.AV] * WEIGHTS.AC[m.AC] * PR_WEIGHTS[m.S][m.PR] * WEIGHTS.UI[m.UI];
  if (impact <= 0) return 0;
  const raw = m.S === 'U' ? impact + exploitability : 1.08 * (impact + exploitability);
  return roundUp(Math.min(raw, 10));
}

module.exports = { cvssV3BaseScore };
