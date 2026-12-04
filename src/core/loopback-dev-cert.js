'use strict';

/**
 * Cryptographic check for inline self-signed loopback development TLS keypairs.
 *
 * A real committed TLS private key is a high-severity secret, EXCEPT when the
 * same source file embeds a matching self-signed X.509 certificate whose
 * subject/SAN is strictly loopback (`localhost`, `*.localhost`, `127.0.0.1`,
 * `::1`). Such a keypair cannot authenticate any non-loopback host and is used
 * solely for local development servers (e.g. Vapor's `Sources/Development/configure.swift`).
 *
 * Fail-closed: any parse error, encrypted key, missing cert, public-key
 * mismatch (decoy cert), CA-signed cert, or non-loopback CN/SAN returns false.
 */

const crypto = require('crypto');

const PRIV_KEY_BLOCK_RE = /^-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]{1,16384}?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/;
const CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]{1,16384}?-----END CERTIFICATE-----/g;
const MAX_CERTS_PER_FILE = 16;

function normalizePem(raw) {
  return String(raw || '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

const LOOPBACK_DNS_RE = /^(?:\*\.)?localhost$|^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+localhost$/;

function isLoopbackHost(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return false;
  if (LOOPBACK_DNS_RE.test(raw)) return true;
  if (raw === '127.0.0.1') return true;
  const v6 = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (v6 === '::1' || v6 === '0:0:0:0:0:0:0:1') return true;
  return false;
}

function splitUnescapedPlus(line) {
  const parts = [];
  let cur = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      cur += ch + line[i + 1];
      i += 1;
    } else if (ch === '+') {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function extractSubjectCommonNames(subject) {
  const cns = [];
  for (const line of String(subject || '').split(/\r?\n/)) {
    for (const part of splitUnescapedPlus(line)) {
      const trimmed = part.trim();
      if (trimmed.startsWith('CN=')) cns.push(trimmed.slice(3).trim());
    }
  }
  return cns;
}

function isStrictlyLoopbackCert(cert) {
  if (!cert || typeof cert.verify !== 'function') return false;
  if (!cert.subject || cert.subject !== cert.issuer) return false;
  try {
    if (!cert.verify(cert.publicKey)) return false;
  } catch {
    return false;
  }

  const cns = extractSubjectCommonNames(cert.subject);
  const sanRaw = typeof cert.subjectAltName === 'string' ? cert.subjectAltName.trim() : '';

  if (sanRaw) {
    const entries = sanRaw.split(',').map((s) => s.trim()).filter(Boolean);
    if (entries.length === 0) return false;
    for (const entry of entries) {
      if (entry.startsWith('DNS:')) {
        if (!isLoopbackHost(entry.slice(4))) return false;
      } else if (entry.startsWith('IP Address:')) {
        if (!isLoopbackHost(entry.slice(11))) return false;
      } else {
        return false;
      }
    }
    if (cns.length > 0 && !cns.every(isLoopbackHost)) return false;
    return true;
  }

  return cns.length > 0 && cns.every(isLoopbackHost);
}

/**
 * Returns true ONLY when the PEM private key starting at `matchIndex` in
 * `content` cryptographically matches a self-signed loopback-only X.509
 * certificate embedded in the same file.
 */
function isLoopbackDevPrivateKeyAt(content, matchIndex) {
  if (typeof content !== 'string' || typeof matchIndex !== 'number' || matchIndex < 0) return false;
  if (!content.includes('-----BEGIN CERTIFICATE-----')) return false;

  const keySlice = content.slice(matchIndex, matchIndex + 16500);
  const keyMatch = PRIV_KEY_BLOCK_RE.exec(keySlice);
  if (!keyMatch) return false;

  let pubFromPriv;
  try {
    const privKey = crypto.createPrivateKey(normalizePem(keyMatch[0]));
    pubFromPriv = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'pem' });
  } catch {
    return false;
  }

  CERT_BLOCK_RE.lastIndex = 0;
  let cm;
  let checked = 0;
  while ((cm = CERT_BLOCK_RE.exec(content)) !== null && checked < MAX_CERTS_PER_FILE) {
    checked += 1;
    try {
      const cert = new crypto.X509Certificate(normalizePem(cm[0]));
      const pubFromCert = cert.publicKey.export({ type: 'spki', format: 'pem' });
      if (pubFromCert !== pubFromPriv) continue;
      if (isStrictlyLoopbackCert(cert)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

module.exports = { isLoopbackDevPrivateKeyAt, isStrictlyLoopbackCert, isLoopbackHost };
