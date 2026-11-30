'use strict';

/**
 * Shared helpers for the multi-cloud Terraform rules (GCP, Azure, Alicloud,
 * Neptune). Every rule reads structured attributes and nested blocks from the
 * HCL AST (`ast-hcl.js`); an unresolvable expression is "unknown" and stays
 * quiet, never a finding.
 */

const { getAttrValue, isWorldCidr } = require('./ast-hcl');

/** Attribute read: `{found, value, line}`; `value` is undefined when unresolvable. */
const attr = (node, key, env) => getAttrValue(node, key, env);

/** Direct nested blocks of a node, by kind (HCL only; `.tf.json` nests as attributes). */
const blocksOf = (node, kind) => (node.blocks || []).filter((b) => b.kind === kind);

/** First nested block of a kind, or null. */
const firstBlock = (node, kind) => blocksOf(node, kind)[0] || null;

/** Any `dynamic` block makes the static view of nested config incomplete. */
const hasDynamic = (node) => (node.blocks || []).some((b) => b.kind === 'dynamic');

/** Coerce a resolved value into a list of strings (scalars become one entry). */
function toList(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' || typeof v === 'number').map(String);
  if (typeof value === 'string' || typeof value === 'number') return [String(value)];
  return [];
}

/** True when a port spec (`22`, `"22"`, `"20-30"`, `"*"`, `"0-65535"`, or a list) covers `port`. */
function portSpecCovers(spec, port, sep = '-') {
  for (const item of toList(spec)) {
    const text = item.trim();
    if (text === '*') return true;
    const dash = text.indexOf(sep, sep === '-' && text.startsWith('-') ? 1 : 0);
    if (dash > 0) {
      const lo = Number(text.slice(0, dash));
      const hi = Number(text.slice(dash + 1));
      if (Number.isFinite(lo) && Number.isFinite(hi) && lo <= port && port <= hi) return true;
    } else if (Number(text) === port) {
      return true;
    }
  }
  return false;
}

const ADMIN_PORTS = Object.freeze([[22, 'SSH'], [3389, 'RDP']]);

/** The first admin port (SSH/RDP) a spec exposes, as `{port, label}`, or null. */
function exposedAdminPort(spec, sep = '-') {
  for (const [port, label] of ADMIN_PORTS) {
    if (portSpecCovers(spec, port, sep)) return { port, label };
  }
  return null;
}

/** Build a rule hit. Standing is assigned by the standing generator, never here. */
const hit = (id, line, message, suggestion) => ({ id, line, message, suggestion });

module.exports = {
  attr, blocksOf, firstBlock, hasDynamic, toList, portSpecCovers, exposedAdminPort, hit, isWorldCidr,
};
