'use strict';

/**
 * Canonical OASIS SARIF 2.1.0 report envelope builder.
 * Pure, deterministic, zero-dependency formatter shared across GateTest auditors.
 */

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const SARIF_VERSION = '2.1.0';
const DEFAULT_INFO_URI = 'https://gatetest.io';

const idKey = (r) => (r && r.id !== undefined && r.id !== null ? String(r.id) : '');
const cmpCodepoint = (a, b) => {
  const ka = idKey(a);
  const kb = idKey(b);
  return ka < kb ? -1 : (ka > kb ? 1 : 0);
};
const cmpLocale = (a, b) => idKey(a).localeCompare(idKey(b));

function buildRule(m) {
  if (m.rule && typeof m.rule === 'object') {
    return m.rule.defaultConfiguration && typeof m.rule.defaultConfiguration === 'object'
      ? { ...m.rule, defaultConfiguration: { ...m.rule.defaultConfiguration } }
      : { ...m.rule };
  }
  const desc = { id: m.ruleId, shortDescription: { text: m.ruleText !== undefined ? m.ruleText : m.ruleId } };
  if (m.ruleDefaultLevel) desc.defaultConfiguration = { level: typeof m.ruleDefaultLevel === 'string' ? m.ruleDefaultLevel : m.level };
  if (m.ruleHelp !== undefined) desc.help = { text: m.ruleHelp };
  if (m.ruleProperties !== undefined) desc.properties = m.ruleProperties;
  return desc;
}

function buildSarifReport(opts) {
  const {
    name = '', toolName = name, toolVersion, informationUri = DEFAULT_INFO_URI, items = [], mapItem,
    rules, runProperties, sortRules, escalateRuleLevel = false, versionFirst = false,
  } = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(items) ? items : [];
  if (list.length > 0 && typeof mapItem !== 'function') throw new TypeError('buildSarifReport requires a mapItem function');
  const rulesMap = new Map();
  const hasStaticRules = Array.isArray(rules);
  const results = list.map((item) => {
    const m = mapItem(item);
    if (!hasStaticRules) {
      const existing = rulesMap.get(m.ruleId);
      if (!existing) rulesMap.set(m.ruleId, buildRule(m));
      else if (escalateRuleLevel && m.level === 'error' && existing.defaultConfiguration) {
        rulesMap.set(m.ruleId, { ...existing, defaultConfiguration: { ...existing.defaultConfiguration, level: 'error' } });
      }
    }
    const physicalLocation = 'line' in m ? { artifactLocation: { uri: m.uri }, region: { startLine: m.line } } : { artifactLocation: { uri: m.uri } };
    const entry = { ruleId: m.ruleId, level: m.level, message: { text: m.message }, locations: Array.isArray(m.locations) ? m.locations : [{ physicalLocation }] };
    if (m.properties !== undefined) entry.properties = m.properties;
    return entry;
  });
  const finalRules = hasStaticRules ? [...rules] : [...rulesMap.values()];
  const sortMode = sortRules === undefined ? (hasStaticRules ? false : 'codepoint') : sortRules;
  if (typeof sortMode === 'function') finalRules.sort(sortMode);
  else if (sortMode === 'locale') finalRules.sort(cmpLocale);
  else if (sortMode === 'codepoint' || sortMode === true) finalRules.sort(cmpCodepoint);
  const driver = { name: toolName };
  if (toolVersion !== undefined) driver.version = toolVersion;
  if (informationUri !== undefined && informationUri !== null) driver.informationUri = informationUri;
  driver.rules = finalRules;
  const run = runProperties !== undefined ? { tool: { driver }, results, properties: runProperties } : { tool: { driver }, results };
  return versionFirst ? { version: SARIF_VERSION, $schema: SARIF_SCHEMA, runs: [run] } : { $schema: SARIF_SCHEMA, version: SARIF_VERSION, runs: [run] };
}

module.exports = { SARIF_SCHEMA, SARIF_VERSION, DEFAULT_INFO_URI, buildSarifReport };
