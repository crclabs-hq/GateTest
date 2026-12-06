'use strict';

/**
 * SPDX identifier validity and root-licence compatibility: the one home for
 * "is this a real SPDX id" and "may this copyleft dependency live in this
 * root project" (Doctrine 4). Offline: the identifier list is vendored data
 * (`spdx-ids.json`, the SPDX License List via spdx-license-ids and
 * spdx-exceptions, CC0-1.0), never a registry call.
 */

const DATA = require('./spdx-ids.json');

const CANONICAL = new Map([...DATA.licenses, ...DATA.deprecated].map((id) => [id.toLowerCase(), id]));
const EXCEPTIONS = new Map(DATA.exceptions.map((id) => [id.toLowerCase(), id]));

/** Valid SPDX licence identifiers that are not open-source grants: stay a finding, honestly named. */
const RESTRICTED_RE = /^(?:BUSL-|FSL-|Elastic-|CC-BY-N[CD]|PolyForm-(?:Noncommercial|Strict|Internal|Free-Trial|Small-Business-1)|Commons-Clause)/i;
/** Copyleft families the explicit sets in license-graph do not enumerate. */
const STRONG_RE = /^(?:(?:A?GPL|OSL|EUPL|RPL|CPAL|NPOSL|Watcom|SISSL|OPL)-|CECILL-[12]\.\d|Sleepycat$)/i;
const WEAK_RE = /^(?:(?:LGPL|EPL|CDDL|MPL|IPL|QPL|CC-BY-SA|MS-RL|APSL|CECILL-C|CPL|SPL|OSET-PL|RPSL|LPL)-|MS-RL$|CECILL-C$)/i;

const spdxCanonical = (raw) => CANONICAL.get(String(raw || '').toLowerCase()) || null;
const spdxException = (raw) => EXCEPTIONS.get(String(raw || '').toLowerCase()) || null;

const LGPL_21_AND_UP = ['LGPL-2.0-only', 'LGPL-2.0-or-later', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later'];
const GPL3_FAMILY = ['GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later', ...LGPL_21_AND_UP, 'MPL-2.0', 'CECILL-2.1'];

/**
 * Dependency licences a root licence may absorb, one row per root. A row is a
 * compatibility fact (FSF "GPL-Compatible Licenses" and the licences' own
 * upgrade clauses), never a heuristic; a pair absent from the table is NOT
 * compatible and keeps firing. tests/license-compat.test.js has a test per row.
 * - GPL-2.0-only cannot take GPL-3.0 code (no upgrade path).
 * - AGPL-3.0 dependencies are not accepted into a GPL root: section 13 adds a
 *   network-use obligation the GPL root does not carry.
 */
const ROOT_COMPAT = Object.freeze({
  'GPL-2.0-only': ['GPL-2.0-only', 'GPL-2.0-or-later', 'LGPL-2.0-only', 'LGPL-2.0-or-later', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'MPL-2.0', 'CECILL-2.1'],
  'GPL-2.0-or-later': ['GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later', ...LGPL_21_AND_UP, 'MPL-2.0', 'CECILL-2.1'],
  'GPL-3.0-only': GPL3_FAMILY,
  'GPL-3.0-or-later': GPL3_FAMILY,
  'AGPL-3.0-only': [...GPL3_FAMILY, 'AGPL-3.0-only', 'AGPL-3.0-or-later'],
  'AGPL-3.0-or-later': [...GPL3_FAMILY, 'AGPL-3.0-only', 'AGPL-3.0-or-later'],
  'CECILL-2.1': ['CECILL-2.1', 'GPL-2.0-only', ...GPL3_FAMILY],
});

/** Spellings a project uses for its own licence ("GPLv2 or later", "GPL-2.0+") to SPDX. */
function normalizeLooseLicense(raw) {
  const orLater = /\b(?:GNU\s+)?(?:General\s+Public\s+License|GPL)[\s-]*(?:v|version\s*)?([23])(?:\.0)?[\s-]*(?:\+|or[\s-]+(?:any[\s-]+)?later(?:[\s-]+version)?)/gi;
  const only = /\b(?:GNU\s+)?(?:General\s+Public\s+License|GPL)[\s-]*(?:v|version\s*)?([23])(?:\.0)?(?:[\s-]*only)?(?![\w.-]*or-later)\b/gi;
  return String(raw || '').trim().replace(orLater, (_, v) => `GPL-${v}.0-or-later`).replace(only, (_, v) => `GPL-${v}.0-only`);
}

/**
 * True when every copyleft identifier of `dep` (any one of them for an OR
 * expression) is on the compatibility row of `root`. `dep` and `root` are
 * classifySpdxLicense results. A root with no known row, or none at all, is
 * never compatible.
 */
function isCompatibleWithRoot(dep, root) {
  if (!dep || !root || !Array.isArray(root.identifiers) || root.identifiers.length === 0) return false;
  const rows = root.identifiers.map((id) => ROOT_COMPAT[id]).filter(Boolean);
  if (rows.length === 0) return false;
  const rootAnd = /\sAND\s/.test(root.normalized || '');
  const covers = (id) => (rootAnd ? rows.length === root.identifiers.length && rows.every((r) => r.includes(id)) : rows.some((r) => r.includes(id)));
  const copyleft = (dep.identifiers || []).filter((id) => STRONG_RE.test(id) || WEAK_RE.test(id));
  if (copyleft.length === 0) return false;
  return /\sOR\s/.test(dep.normalized || '') ? copyleft.some(covers) : copyleft.every(covers);
}

module.exports = { spdxCanonical, spdxException, RESTRICTED_RE, STRONG_RE, WEAK_RE, ROOT_COMPAT, normalizeLooseLicense, isCompatibleWithRoot };
