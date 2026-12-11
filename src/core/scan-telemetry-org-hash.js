'use strict';
/**
 * The one opaque org identity for scan telemetry (GT-F.50): `org_<hmac-sha256 hex>` of the
 * lowercased owner, keyed by the server's SESSION_SECRET. Matches OPAQUE_ORG_RE in
 * scripts/ops/export-rule-noise-snapshot.js. No key means null (unattributed), never a stand-in.
 */
const crypto = require('node:crypto');

const LABEL = 'gatetest-org-hash-v1';

function orgHashFor(identity, env = process.env) {
  const key = env && typeof env.SESSION_SECRET === 'string' ? env.SESSION_SECRET : '';
  const name = typeof identity === 'string' ? identity.trim().toLowerCase() : '';
  if (!key || !name) return null;
  return `org_${crypto.createHmac('sha256', key).update(`${LABEL}|${name}`).digest('hex')}`;
}

module.exports = { orgHashFor };
