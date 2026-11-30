'use strict';

/**
 * Offline Hash-Chained Attestation Transparency Ledger & Key-Rotation Log.
 *
 * Zero-egress, Rekor-equivalent append-only NDJSON transparency log for
 * air-gapped CI. Uses only node:crypto, node:fs, and node:path with
 * O_NOFOLLOW + fstatSync symlink-safe I/O, Ed25519 signing, DSSE v1 PAE
 * verification, key rotation/revocation lifecycle rules, and fork-detecting
 * append-only consistency proofs.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const GENESIS_PREV_HASH = 'GENESIS';
const VALID_KINDS = new Set(['attestation', 'key-register', 'key-rotate', 'key-revoke']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

/** Deterministic canonical JSON serialization with recursively sorted keys. */
function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return 'null';
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function parseIsoTimestamp(ts, label) {
  const iso = ts === undefined || ts === null ? new Date().toISOString() : String(ts);
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new TypeError(`Invalid ISO timestamp for ${label}: "${iso}"`);
  return { iso, ms };
}

function parseEd25519Key(pemOrKey, kind) {
  if (!pemOrKey) throw new TypeError(`Ed25519 ${kind} key is required`);
  const isPub = kind === 'public';
  const keyObj = typeof pemOrKey === 'object' && pemOrKey.type === kind
    ? pemOrKey
    : (isPub ? crypto.createPublicKey(pemOrKey) : crypto.createPrivateKey(pemOrKey));
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported ${kind} key type "${keyObj.asymmetricKeyType}"; expected ed25519`);
  }
  if (!isPub) return keyObj;
  const pem = keyObj.export({ type: 'spki', format: 'pem' }).toString('utf8');
  const fingerprint = sha256(keyObj.export({ type: 'spki', format: 'der' }));
  return { keyObj, pem, fingerprint };
}

function makeKeyRecord(keyId, parsed, registeredSeq, effectiveAt = null, effectiveMs = null) {
  return {
    keyId: String(keyId), keyObj: parsed.keyObj, publicKeyPem: parsed.pem, fingerprint: parsed.fingerprint,
    registeredSeq, effectiveAt, effectiveMs, rotatedAt: null, rotatedMs: null, revokedAt: null, revokedMs: null,
  };
}

function verifyEntrySignature(entryHash, logSignature, publicKeyObj) {
  const sigBuf = decodeStrictBase64(logSignature);
  if (!sigBuf || sigBuf.length !== 64) return false;
  try { return crypto.verify(null, Buffer.from(entryHash, 'utf8'), publicKeyObj, sigBuf); }
  catch { return false; } /* error-ok — malformed key/sig fails closed */
}

function verifyDsseEnvelope(envelope, keyRecord) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { ok: false, reason: 'DSSE envelope must be an object' };
  if (typeof envelope.payloadType !== 'string' || !envelope.payloadType.length) return { ok: false, reason: 'DSSE envelope missing payloadType' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return { ok: false, reason: 'DSSE envelope payload is not valid canonical base64' };
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return { ok: false, reason: 'DSSE envelope missing signatures array' };
  const ptBuf = Buffer.from(envelope.payloadType, 'utf8');
  const pae = Buffer.concat([Buffer.from(`DSSEv1 ${ptBuf.length} `, 'ascii'), ptBuf, Buffer.from(` ${payloadBuf.length} `, 'ascii'), payloadBuf]);
  let matched = false;
  for (const s of envelope.signatures) {
    if (!s || typeof s !== 'object') continue;
    if (s.keyid !== undefined && s.keyid !== null && s.keyid !== '') {
      const id = String(s.keyid);
      if (id !== keyRecord.keyId && !safeHexEqual(id, keyRecord.fingerprint)) continue;
    }
    matched = true;
    const sigBuf = decodeStrictBase64(s.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, keyRecord.keyObj, sigBuf)) return { ok: true }; }
    catch { return { ok: false, reason: 'DSSE signature cryptographic verification failed' }; } /* error-ok — fail closed */
  }
  return { ok: false, reason: matched ? 'DSSE Ed25519 signature verification failed' : `No DSSE signature matches signer key "${keyRecord.keyId}"` };
}

const entryCoreFields = (e) => ({
  seq: e.seq, timestamp: e.timestamp, kind: e.kind, keyId: e.keyId, payloadHash: e.payloadHash, payload: e.payload,
});
const computeEntryHash = (prevHash, core) => sha256(`${prevHash}\n${canonicalJson(core)}`);

function buildEntry({ seq, timestamp, kind, keyId, payload, prevHash, operatorPrivateKeyPem }) {
  const payloadHash = sha256(canonicalJson(payload));
  const core = { seq, timestamp, kind, keyId, payloadHash, payload };
  const entryHash = computeEntryHash(prevHash, core);
  const entry = { seq, timestamp, kind, keyId, payloadHash, payload, prevHash, entryHash };
  if (operatorPrivateKeyPem) {
    const privKey = parseEd25519Key(operatorPrivateKeyPem, 'private');
    entry.logSignature = crypto.sign(null, Buffer.from(entryHash, 'utf8'), privKey).toString('base64');
  }
  return entry;
}

function openNoFollow(ledgerPath, flags, mode) {
  if (typeof ledgerPath !== 'string' || !ledgerPath.length) throw new TypeError('ledgerPath must be a non-empty string');
  let fd;
  try {
    fd = mode !== undefined ? fs.openSync(ledgerPath, flags | O_NOFOLLOW, mode) : fs.openSync(ledgerPath, flags | O_NOFOLLOW);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      const e = new Error(`Refusing to follow symlink at ledger path: ${path.basename(ledgerPath)}`);
      e.code = 'ELOOP';
      throw e;
    }
    if (err && err.code === 'EEXIST' && (flags & fs.constants.O_EXCL)) {
      const e = new Error(`Refusing to overwrite existing ledger or follow symlink: ${path.basename(ledgerPath)}`);
      e.code = 'EEXIST';
      throw e;
    }
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) { const e = new Error(`Ledger path is not a regular file: ${path.basename(ledgerPath)}`); e.code = 'EINVAL'; throw e; }
    return { fd, size: stat.size };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readAllFromFd(fd, size) {
  if (size === 0) return '';
  const buf = Buffer.alloc(size);
  let off = 0;
  while (off < size) { const n = fs.readSync(fd, buf, off, size - off, off); if (n === 0) break; off += n; }
  return buf.subarray(0, off).toString('utf8');
}

function parseNdjson(raw) {
  const lines = raw.split('\n').filter((l) => l.length > 0);
  const entries = [];
  const parseErrors = [];
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parseErrors.push(`Line ${i}: ledger entry must be a JSON object`);
      else entries.push(parsed);
    } catch (err) {
      parseErrors.push(`Line ${i}: invalid JSON (${err.message})`);
    }
  }
  return { entries, parseErrors };
}

function replayKeyState(entries, trustedKeys) {
  const keys = new Map();
  if (trustedKeys) {
    const pairs = trustedKeys instanceof Map ? [...trustedKeys.entries()]
      : Array.isArray(trustedKeys) ? trustedKeys.map((x) => [x.keyId, x.publicKeyPem])
        : Object.entries(trustedKeys);
    for (const [id, pem] of pairs) {
      if (id && pem) keys.set(String(id), makeKeyRecord(id, parseEd25519Key(pem, 'public'), -1));
    }
  }
  const stateErrors = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const p = e && e.payload;
    if (!p || typeof p !== 'object') continue;
    if (e.kind === 'key-register') {
      try { const id = String(p.keyId || e.keyId); keys.set(id, makeKeyRecord(id, parseEd25519Key(p.publicKeyPem, 'public'), i)); }
      catch (err) { stateErrors.push(`seq ${i}: invalid key-register public key (${err.message})`); }
    } else if (e.kind === 'key-rotate') {
      const effIso = String(p.effectiveAt || e.timestamp);
      const effMs = Date.parse(effIso);
      const oldRec = keys.get(String(p.oldKeyId));
      if (oldRec && !Number.isNaN(effMs) && (oldRec.rotatedMs === null || effMs < oldRec.rotatedMs)) {
        oldRec.rotatedAt = effIso; oldRec.rotatedMs = effMs;
      }
      try {
        const newId = String(p.newKeyId || e.keyId);
        keys.set(newId, makeKeyRecord(newId, parseEd25519Key(p.newPublicKeyPem, 'public'), i, effIso, Number.isNaN(effMs) ? null : effMs));
      } catch (err) { stateErrors.push(`seq ${i}: invalid key-rotate public key (${err.message})`); }
    } else if (e.kind === 'key-revoke') {
      const revIso = String(p.revokedAt || e.timestamp);
      const revMs = Date.parse(revIso);
      const rec = keys.get(String(p.revokedKeyId || e.keyId));
      if (rec && !Number.isNaN(revMs) && (rec.revokedMs === null || revMs < rec.revokedMs)) {
        rec.revokedAt = revIso; rec.revokedMs = revMs;
      }
    }
  }
  return { keys, stateErrors };
}

function checkKeyLifecycleAt(keyRec, entryMs, label) {
  if (!keyRec) return `${label}: unknown signer key`;
  if (keyRec.revokedMs !== null && entryMs >= keyRec.revokedMs) return `${label}: signer key "${keyRec.keyId}" was revoked at ${keyRec.revokedAt}`;
  if (keyRec.rotatedMs !== null && entryMs >= keyRec.rotatedMs) return `${label}: signer key "${keyRec.keyId}" was rotated out at ${keyRec.rotatedAt}`;
  if (keyRec.effectiveMs !== null && entryMs < keyRec.effectiveMs) return `${label}: signer key "${keyRec.keyId}" is not effective until ${keyRec.effectiveAt}`;
  return null;
}

function withAppendFd(ledgerPath, callback) {
  const { fd, size } = openNoFollow(ledgerPath, fs.constants.O_RDWR | fs.constants.O_APPEND);
  try {
    const { entries, parseErrors } = parseNdjson(readAllFromFd(fd, size));
    if (parseErrors.length) throw new Error(`Corrupt ledger: ${parseErrors[0]}`);
    if (!entries.length) throw new Error('Ledger is empty; call initLedger first');
    const last = entries[entries.length - 1];
    if (last.seq !== entries.length - 1) throw new Error(`Ledger sequence corruption at head (expected ${entries.length - 1}, got ${last.seq})`);
    const nextEntry = callback(entries, last);
    fs.writeSync(fd, Buffer.from(`${canonicalJson(nextEntry)}\n`, 'utf8'));
    fs.fsyncSync(fd);
    return { seq: nextEntry.seq, entryHash: nextEntry.entryHash, prevHash: nextEntry.prevHash };
  } finally { fs.closeSync(fd); }
}

function readLedgerEntries(ledgerPath) {
  const { fd, size } = openNoFollow(ledgerPath, fs.constants.O_RDONLY);
  try { return parseNdjson(readAllFromFd(fd, size)); } finally { fs.closeSync(fd); }
}

/** Initialize a new append-only ledger atomically with a genesis key-register entry. */
function initLedger(ledgerPath, opts = {}) {
  const { operatorKeyId, operatorPublicKeyPem, operatorPrivateKeyPem, timestamp } = opts;
  const pub = parseEd25519Key(operatorPublicKeyPem, 'public');
  const keyId = operatorKeyId ? String(operatorKeyId) : pub.fingerprint;
  if (operatorPrivateKeyPem) {
    const derived = parseEd25519Key(crypto.createPublicKey(parseEd25519Key(operatorPrivateKeyPem, 'private')), 'public');
    if (!safeHexEqual(derived.fingerprint, pub.fingerprint)) throw new Error('operatorPrivateKeyPem does not match operatorPublicKeyPem');
  }
  const { iso } = parseIsoTimestamp(timestamp, 'initLedger.timestamp');
  const entry = buildEntry({
    seq: 0, timestamp: iso, kind: 'key-register', keyId,
    payload: { keyId, publicKeyPem: pub.pem, role: 'operator', registeredAt: iso },
    prevHash: GENESIS_PREV_HASH, operatorPrivateKeyPem,
  });
  const { fd } = openNoFollow(ledgerPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeSync(fd, Buffer.from(`${canonicalJson(entry)}\n`, 'utf8'));
    fs.fsyncSync(fd);
    return { seq: entry.seq, entryHash: entry.entryHash, prevHash: entry.prevHash, keyId };
  } finally { fs.closeSync(fd); }
}

/** Verify a DSSE attestation against active ledger keys and append it to the hash chain. */
function appendAttestation(ledgerPath, opts = {}) {
  const { dsseEnvelope, commitSha = null, repo = null, signerKeyId, timestamp, operatorPrivateKeyPem } = opts;
  const { iso, ms } = parseIsoTimestamp(timestamp, 'appendAttestation.timestamp');
  return withAppendFd(ledgerPath, (entries, last) => {
    const { keys } = replayKeyState(entries);
    let resolvedId = signerKeyId ? String(signerKeyId) : null;
    if (!resolvedId && dsseEnvelope && Array.isArray(dsseEnvelope.signatures) && dsseEnvelope.signatures[0]) {
      const cand = String(dsseEnvelope.signatures[0].keyid || '');
      if (keys.has(cand)) resolvedId = cand;
      else for (const rec of keys.values()) if (safeHexEqual(rec.fingerprint, cand)) { resolvedId = rec.keyId; break; }
    }
    const keyRec = resolvedId ? keys.get(resolvedId) : null;
    if (!keyRec) throw new Error(`Unknown signer key "${resolvedId || ''}"`);
    const lifeErr = checkKeyLifecycleAt(keyRec, ms, 'appendAttestation');
    if (lifeErr) throw new Error(lifeErr);
    const sigCheck = verifyDsseEnvelope(dsseEnvelope, keyRec);
    if (!sigCheck.ok) throw new Error(`DSSE verification failed: ${sigCheck.reason}`);
    return buildEntry({
      seq: last.seq + 1, timestamp: iso, kind: 'attestation', keyId: keyRec.keyId,
      payload: { commitSha, repo, dsseEnvelope }, prevHash: last.entryHash, operatorPrivateKeyPem,
    });
  });
}

/** Register a rotated key while preserving historical validity of oldKeyId before effectiveAt. */
function recordKeyRotation(ledgerPath, opts = {}) {
  const { oldKeyId, newKeyId, newPublicKeyPem, effectiveAt, operatorPrivateKeyPem } = opts;
  if (!oldKeyId || !newKeyId) throw new TypeError('oldKeyId and newKeyId are required');
  if (String(oldKeyId) === String(newKeyId)) throw new Error('newKeyId must differ from oldKeyId');
  const pub = parseEd25519Key(newPublicKeyPem, 'public');
  const { iso } = parseIsoTimestamp(effectiveAt, 'recordKeyRotation.effectiveAt');
  return withAppendFd(ledgerPath, (entries, last) => {
    const { keys } = replayKeyState(entries);
    if (!keys.has(String(oldKeyId))) throw new Error(`Cannot rotate unknown key "${oldKeyId}"`);
    if (keys.has(String(newKeyId))) throw new Error(`Key "${newKeyId}" is already registered`);
    return buildEntry({
      seq: last.seq + 1, timestamp: iso, kind: 'key-rotate', keyId: String(newKeyId),
      payload: { oldKeyId: String(oldKeyId), newKeyId: String(newKeyId), newPublicKeyPem: pub.pem, effectiveAt: iso },
      prevHash: last.entryHash, operatorPrivateKeyPem,
    });
  });
}

/** Revoke a key from revokedAt onward; entries before revokedAt remain historically valid. */
function recordKeyRevocation(ledgerPath, opts = {}) {
  const { revokedKeyId, reason = 'unspecified', revokedAt, operatorPrivateKeyPem } = opts;
  if (!revokedKeyId) throw new TypeError('revokedKeyId is required');
  const { iso } = parseIsoTimestamp(revokedAt, 'recordKeyRevocation.revokedAt');
  return withAppendFd(ledgerPath, (entries, last) => {
    const { keys } = replayKeyState(entries);
    if (!keys.has(String(revokedKeyId))) throw new Error(`Cannot revoke unknown key "${revokedKeyId}"`);
    return buildEntry({
      seq: last.seq + 1, timestamp: iso, kind: 'key-revoke', keyId: String(revokedKeyId),
      payload: { revokedKeyId: String(revokedKeyId), reason: String(reason), revokedAt: iso },
      prevHash: last.entryHash, operatorPrivateKeyPem,
    });
  });
}

/** Full offline verification of hash chain, operator signatures, DSSE envelopes, and key lifecycle. */
function verifyLedger(ledgerPath, opts = {}) {
  const { operatorPublicKeyPem, trustedKeys } = opts;
  const { entries, parseErrors } = readLedgerEntries(ledgerPath);
  const errors = [...parseErrors];
  if (!entries.length) {
    if (!errors.length) errors.push('Ledger contains no entries');
    return { ok: false, entriesVerified: 0, headSeq: -1, headHash: null, activeKeys: [], revokedKeys: [], errors };
  }
  let opKeyObj = null;
  let opKeyId = entries[0].kind === 'key-register' && entries[0].payload ? String(entries[0].payload.keyId || entries[0].keyId) : null;
  if (operatorPublicKeyPem) {
    try { opKeyObj = parseEd25519Key(operatorPublicKeyPem, 'public').keyObj; }
    catch (err) { errors.push(`Invalid operatorPublicKeyPem: ${err.message}`); }
  }
  const { keys, stateErrors } = replayKeyState(entries, trustedKeys);
  errors.push(...stateErrors);

  let entriesVerified = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const errs = [];
    if (e.seq !== i) errs.push(`seq ${i}: expected seq ${i}, got ${e.seq}`);
    if (!VALID_KINDS.has(e.kind)) errs.push(`seq ${i}: unsupported entry kind "${e.kind}"`);
    const entryMs = Date.parse(e.timestamp);
    if (Number.isNaN(entryMs)) errs.push(`seq ${i}: invalid timestamp "${e.timestamp}"`);
    const expectedPrev = i === 0 ? GENESIS_PREV_HASH : entries[i - 1].entryHash;
    if (!safeHexEqual(e.prevHash, expectedPrev)) errs.push(`seq ${i}: prevHash mismatch (broken hash chain)`);
    if (!safeHexEqual(e.payloadHash, sha256(canonicalJson(e.payload)))) errs.push(`seq ${i}: payloadHash mismatch (payload tampered)`);
    if (!safeHexEqual(e.entryHash, computeEntryHash(String(e.prevHash || ''), entryCoreFields(e)))) errs.push(`seq ${i}: entryHash mismatch (entry tampered)`);
    if (opKeyObj) {
      if (!e.logSignature) errs.push(`seq ${i}: missing operator logSignature`);
      else if (!verifyEntrySignature(e.entryHash, e.logSignature, opKeyObj)) errs.push(`seq ${i}: invalid operator logSignature`);
    }
    if (e.kind === 'key-rotate' && !errs.length && e.payload && opKeyObj && opKeyId && String(e.payload.oldKeyId) === opKeyId) {
      const nextRec = keys.get(String(e.payload.newKeyId));
      if (nextRec) { opKeyObj = nextRec.keyObj; opKeyId = nextRec.keyId; }
    }
    if (e.kind === 'attestation') {
      const keyRec = keys.get(String(e.keyId));
      if (!keyRec || keyRec.registeredSeq >= i) errs.push(`seq ${i}: signer key "${e.keyId}" not registered prior to entry`);
      else {
        const lifeErr = checkKeyLifecycleAt(keyRec, entryMs, `seq ${i}`);
        if (lifeErr) errs.push(lifeErr);
        const dsseRes = verifyDsseEnvelope(e.payload && e.payload.dsseEnvelope, keyRec);
        if (!dsseRes.ok) errs.push(`seq ${i}: ${dsseRes.reason}`);
      }
    }
    if (!errs.length) entriesVerified += 1;
    else errors.push(...errs);
  }
  const activeKeys = [];
  const revokedKeys = [];
  for (const rec of keys.values()) {
    if (rec.revokedMs !== null) revokedKeys.push(rec.keyId);
    else if (rec.rotatedMs === null) activeKeys.push(rec.keyId);
  }
  const head = entries[entries.length - 1];
  return {
    ok: !errors.length, entriesVerified, headSeq: typeof head.seq === 'number' ? head.seq : -1,
    headHash: head.entryHash || null, activeKeys: activeKeys.sort(), revokedKeys: revokedKeys.sort(), errors,
  };
}

/** Build an append-only consistency proof from `fromSeq` to current ledger head. */
function buildConsistencyProof(ledgerPath, fromSeq) {
  if (!Number.isInteger(fromSeq) || fromSeq < 0) throw new RangeError('fromSeq must be a non-negative integer');
  const { entries, parseErrors } = readLedgerEntries(ledgerPath);
  if (parseErrors.length) throw new Error(`Cannot build proof from corrupt ledger: ${parseErrors[0]}`);
  if (fromSeq >= entries.length) throw new RangeError(`fromSeq (${fromSeq}) exceeds ledger head (${entries.length - 1})`);
  const chainLinks = [];
  for (let i = fromSeq + 1; i < entries.length; i += 1) {
    const e = entries[i];
    chainLinks.push({ seq: e.seq, prevHash: e.prevHash, coreCanonical: canonicalJson(entryCoreFields(e)), entryHash: e.entryHash });
  }
  const head = entries[entries.length - 1];
  return { fromSeq, fromHash: entries[fromSeq].entryHash, toSeq: head.seq, toHash: head.entryHash, chainLinks };
}

/** Verify that checkpointA is an exact append-only prefix of `proof`'s ledger head. */
function verifyConsistencyProof(checkpointA, proof) {
  const errors = [];
  if (!checkpointA || typeof checkpointA !== 'object') return { ok: false, errors: ['checkpointA must be an object'] };
  if (!proof || typeof proof !== 'object') return { ok: false, errors: ['proof must be an object'] };
  const aSeq = checkpointA.headSeq !== undefined ? checkpointA.headSeq : checkpointA.seq;
  const aHash = checkpointA.headHash !== undefined ? checkpointA.headHash : checkpointA.entryHash;
  if (!Number.isInteger(aSeq) || aSeq < 0 || typeof aHash !== 'string' || !aHash.length) {
    return { ok: false, errors: ['checkpointA must include valid seq/headSeq and headHash/entryHash'] };
  }
  if (proof.fromSeq !== aSeq) errors.push(`Proof fromSeq (${proof.fromSeq}) does not match checkpoint seq (${aSeq})`);
  if (!Number.isInteger(proof.toSeq) || proof.toSeq < aSeq) errors.push(`Proof toSeq (${proof.toSeq}) < checkpoint seq (${aSeq})`);
  if (!safeHexEqual(proof.fromHash, aHash)) errors.push(`Fork/equivocation detected: checkpoint hash mismatch at seq ${aSeq}`);
  const expectedSteps = Math.max(0, (proof.toSeq || 0) - aSeq);
  if (!Array.isArray(proof.chainLinks) || proof.chainLinks.length !== expectedSteps) {
    errors.push(`Expected ${expectedSteps} chain links, got ${Array.isArray(proof.chainLinks) ? proof.chainLinks.length : 'non-array'}`);
    return { ok: false, fromSeq: aSeq, toSeq: proof.toSeq, errors };
  }
  let cursor = aHash;
  for (let i = 0; i < proof.chainLinks.length; i += 1) {
    const link = proof.chainLinks[i];
    const expectedSeq = aSeq + 1 + i;
    if (!link || typeof link !== 'object') { errors.push(`Link ${i} is not an object`); break; }
    if (link.seq !== expectedSeq) errors.push(`Link ${i}: expected seq ${expectedSeq}, got ${link.seq}`);
    if (!safeHexEqual(link.prevHash, cursor)) errors.push(`Link ${i}: prevHash broken at seq ${expectedSeq}`);
    if (typeof link.coreCanonical !== 'string') { errors.push(`Link ${i}: missing coreCanonical`); break; }
    try { if (JSON.parse(link.coreCanonical).seq !== expectedSeq) errors.push(`Link ${i}: coreCanonical seq mismatch`); }
    catch { errors.push(`Link ${i}: coreCanonical is not valid JSON`); } /* error-ok — reported as proof error */
    if (!safeHexEqual(sha256(`${link.prevHash}\n${link.coreCanonical}`), link.entryHash)) errors.push(`Link ${i}: entryHash recomputation failed at seq ${expectedSeq}`);
    cursor = link.entryHash;
  }
  if (!safeHexEqual(cursor, proof.toHash)) errors.push('Final chain hash does not match proof.toHash');
  return { ok: !errors.length, fromSeq: aSeq, toSeq: proof.toSeq, fromHash: aHash, toHash: proof.toHash, stepsVerified: proof.chainLinks.length, errors };
}

module.exports = {
  GENESIS_PREV_HASH, canonicalJson, initLedger, appendAttestation, recordKeyRotation,
  recordKeyRevocation, verifyLedger, buildConsistencyProof, verifyConsistencyProof,
};
