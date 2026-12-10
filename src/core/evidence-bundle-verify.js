'use strict';

/** Offline verifier for evidence bundles (GT-C.18): needs only the bundle dir and the Ed25519 public key. */

const fs = require('fs');
const path = require('path');
const { canonicalJson, sha256Hex, verifyDsseStatement } = require('./dsse-envelope');
const { BUNDLE_PREDICATE_TYPE, MANIFEST_FILE, SIGNATURE_FILE } = require('./evidence-bundle');

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const bad = (reason) => ({ ok: false, status: 'invalid', reason });

function verifyEvidenceBundle(dir, publicKeyPem) {
  if (!publicKeyPem) return { ok: false, status: 'not-checked', reason: 'no public key supplied' };
  let manifest; let envelope;
  try { manifest = readJson(path.join(dir, MANIFEST_FILE)); } catch (e) { return bad(`cannot read ${MANIFEST_FILE}: ${e.code || e.message}`); }
  try { envelope = readJson(path.join(dir, SIGNATURE_FILE)); } catch (e) { return bad(`cannot read ${SIGNATURE_FILE}: ${e.code || e.message}`); }
  const sig = verifyDsseStatement(envelope, publicKeyPem, { predicateType: BUNDLE_PREDICATE_TYPE });
  if (!sig.ok) return { ok: false, status: sig.status === 'not-checked' ? 'not-checked' : 'invalid', reason: `manifest signature: ${sig.reason}` };
  if (canonicalJson(sig.predicate) !== canonicalJson(manifest)) return bad('manifest.json does not match the signed manifest');
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) return bad('manifest lists no artifacts');
  const listed = new Set();
  for (const a of manifest.artifacts) {
    if (!a || typeof a.name !== 'string' || a.name !== path.basename(a.name)) return bad('manifest artifact name is not a plain file name');
    listed.add(a.name);
    let buf;
    try { buf = fs.readFileSync(path.join(dir, a.name)); } catch (e) { return bad(`artifact ${a.name} unreadable: ${e.code || e.message}`); }
    if (sha256Hex(buf) !== a.sha256) return bad(`artifact ${a.name} SHA-256 mismatch`);
  }
  const extra = fs.readdirSync(dir).filter((f) => f !== MANIFEST_FILE && f !== SIGNATURE_FILE && !listed.has(f));
  if (extra.length) return bad(`unlisted file(s) in bundle: ${extra.join(', ')}`);
  const notChecked = manifest.notChecked || {};
  return { ok: true, status: 'verified', reason: `${manifest.artifacts.length} artifacts verified, ${Object.keys(notChecked).length} NOT CHECKED`, notChecked, keyId: sig.keyId };
}

module.exports = { verifyEvidenceBundle };
