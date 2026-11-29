'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { VPN_AUDIT_PREDICATE_TYPE, auditVpnPosture, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/vpn-bastion-auditor');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-vpn-audit.js');
const makeKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const withTempDir = (fn) => { const d = makeTempDir('gt-vpn-audit-'); try { return fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } };

const FAKE_WG_PRIV = 'wG9xK2mP7vQ4nR8tY1zA5cE0bD3fH6jL9mN2pS4uW8E=';
const FAKE_OVPN_KEY = 'SYNTHETIC_OVPN_KEY_MATERIAL_DO_NOT_LEAK_9981';

const VULN_WG = `[Interface]\nAddress = 10.20.0.1/24\nListenPort = 51820\nPrivateKey = ${FAKE_WG_PRIV}\n[Peer]\nPublicKey = aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789+/ABCD0=\nAllowedIPs = 0.0.0.0/0, ::/0\n`;
const VULN_OVPN = `proto udp\ndev tun\nclient-to-client\ncipher BF-CBC\nauth SHA1\ntls-version-min 1.0\n<key>\n${FAKE_OVPN_KEY}\n</key>\n`;
const VULN_IPSEC = 'conn legacy-bastion\n  keyexchange=ikev1\n  ike=3des-sha1-modp1024!\n  esp=des-md5!\n';

const HARDENED_WG = '[Interface]\nAddress = 10.20.0.1/24\nListenPort = 51820\nPostUp = wg set %i private-key /etc/wireguard/bastion.key\n[Peer]\nPublicKey = aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789+/ABCD0=\nPresharedKey = /etc/wireguard/peer1.psk\nAllowedIPs = 10.20.0.2/32, fd00:20::2/128\n';
const HARDENED_OVPN = 'proto udp\ndev tun\ncipher AES-256-GCM\ndata-ciphers AES-256-GCM:CHACHA20-POLY1305\nauth SHA384\ntls-version-min 1.3\ntls-crypt /etc/openvpn/tls-crypt.key\n';
const HARDENED_IPSEC = 'conn sovereign-bastion\n  keyexchange=ikev2\n  ike=aes256gcm16-prfsha384-ecp384!\n  esp=aes256gcm16-sha384-ecp384!\n';

describe('VPN & bastion posture auditor — control pairs', () => {
  it('blocks vulnerable WireGuard, OpenVPN, and IPsec configs and redacts all private keys', () => withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'wg0.conf'), VULN_WG, 'utf8');
    fs.writeFileSync(path.join(dir, 'server.ovpn'), VULN_OVPN, 'utf8');
    fs.writeFileSync(path.join(dir, 'ipsec.conf'), VULN_IPSEC, 'utf8');
    const { privateKey } = makeKeypair();
    const res = auditVpnPosture(dir, { signKeyPem: privateKey });
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual({ f: res.summary.filesAudited, wg: res.summary.wireguardConfigs, ov: res.summary.openvpnConfigs, ip: res.summary.ipsecConfigs }, { f: 3, wg: 1, ov: 1, ip: 1 });
    assert.ok(res.summary.blocking >= 7);
    assert.equal(res.summary.advisory, 2);
    const rules = new Set(res.findings.map((f) => f.rule));
    for (const r of ['security:vpn-plaintext-private-key', 'security:vpn-overbroad-allowed-ips', 'tls-security:vpn-weak-cipher-or-auth', 'security:vpn-missing-preshared-or-mfa']) assert.ok(rules.has(r), r);
    const serialized = JSON.stringify(res) + formatMarkdown(res) + JSON.stringify(formatSarif(res)) + Buffer.from(res.dsse.payload, 'base64').toString('utf8');
    assert.ok(!serialized.includes(FAKE_WG_PRIV), 'WireGuard PrivateKey must never leak');
    assert.ok(!serialized.includes(FAKE_OVPN_KEY), 'OpenVPN inline key must never leak');
  }));

  it('passes hardened WireGuard, OpenVPN, and IKEv2 IPsec configs with zero findings', () => withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'wg0.conf'), HARDENED_WG, 'utf8');
    fs.writeFileSync(path.join(dir, 'server.ovpn'), HARDENED_OVPN, 'utf8');
    fs.writeFileSync(path.join(dir, 'ipsec.conf'), HARDENED_IPSEC, 'utf8');
    const res = auditVpnPosture(dir);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.summary.filesAudited, 3);
    assert.equal(res.summary.blocking, 0);
    assert.equal(res.summary.advisory, 0);
    assert.deepEqual(res.findings, []);
  }));
});

describe('VPN & bastion posture auditor — honesty, CLI & DSSE verification', () => {
  it('returns NOT CHECKED on empty directory and skips excluded node_modules', () => withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'wg0.conf'), VULN_WG, 'utf8');
    fs.writeFileSync(path.join(dir, 'README.md'), '# empty\n', 'utf8');
    const res = auditVpnPosture(dir);
    assert.equal(res.status, 'NOT CHECKED');
    assert.equal(res.summary.filesAudited, 0);
    const cli = spawnSync(process.execPath, [BIN, '--target', dir, '--format', 'json'], { encoding: 'utf8' });
    assert.equal(cli.status, 0);
    assert.equal(JSON.parse(cli.stdout).status, 'NOT CHECKED');
  }));

  it('runs CLI across json/md/sarif, enforces --strict, refuses symlinks, and verifies/rejects Ed25519 DSSE', () => withTempDir((dir) => {
    const cfgDir = path.join(dir, 'cfg');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'wg0.conf'), HARDENED_WG.replace('PresharedKey = /etc/wireguard/peer1.psk\n', ''), 'utf8');
    const { publicKey, privateKey } = makeKeypair();
    const otherKeys = makeKeypair();
    const privPath = path.join(dir, 'ed25519.pem');
    const outPath = path.join(dir, 'report.json');
    fs.writeFileSync(privPath, privateKey, 'utf8');

    const advRun = spawnSync(process.execPath, [BIN, '--target', cfgDir, '--format', 'json', '--sign-key', privPath, '--out', outPath], { encoding: 'utf8' });
    assert.equal(advRun.status, 0);
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.status, 'ADVISORY');
    const ok = verifyDsse(parsed.dsse, publicKey);
    assert.equal(ok.verified, true);
    assert.equal(ok.status, 'ADVISORY');
    assert.equal(ok.statement.predicateType, VPN_AUDIT_PREDICATE_TYPE);
    assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);
    assert.equal(verifyDsse(parsed.dsse, otherKeys.publicKey).verified, false);
    assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).verified, true);

    assert.equal(spawnSync(process.execPath, [BIN, '--target', cfgDir, '--strict'], { encoding: 'utf8' }).status, 1);
    const mdRun = spawnSync(process.execPath, [BIN, '--target', cfgDir, '--format', 'md'], { encoding: 'utf8' });
    assert.equal(mdRun.status, 0);
    assert.match(mdRun.stdout, /security:vpn-missing-preshared-or-mfa/);
    const sarifRun = spawnSync(process.execPath, [BIN, '--target', cfgDir, '--format', 'sarif'], { encoding: 'utf8' });
    assert.equal(sarifRun.status, 0);
    assert.equal(JSON.parse(sarifRun.stdout).runs[0].results[0].ruleId, 'security:vpn-missing-preshared-or-mfa');

    const protectedFile = path.join(dir, 'keep.txt');
    const symOut = path.join(dir, 'sym-out.json');
    fs.writeFileSync(protectedFile, 'keep', 'utf8');
    fs.symlinkSync(protectedFile, symOut);
    assert.equal(spawnSync(process.execPath, [BIN, '--target', cfgDir, '--out', symOut], { encoding: 'utf8' }).status, 2);
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'keep');
  }));
});
