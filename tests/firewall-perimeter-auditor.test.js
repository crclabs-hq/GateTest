'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { auditFirewallPerimeter, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/firewall-perimeter-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-fw-audit.js');
function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-fw-audit-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

const VULN_FILES = {
  'aws-sg.tf': 'resource "aws_security_group" "web" {\n  ingress { from_port = 22 to_port = 22 protocol = "tcp" cidr_blocks = ["0.0.0.0/0"] }\n  ingress { from_port = 0 to_port = 65535 protocol = "-1" cidr_blocks = ["0.0.0.0/0"] }\n  egress  { from_port = 0 to_port = 0 protocol = "-1" cidr_blocks = ["0.0.0.0/0"] }\n}\n',
  'gcp-fw.tf': 'resource "google_compute_firewall" "db_open" {\n  direction = "INGRESS"\n  source_ranges = ["0.0.0.0/0"]\n  allow { protocol = "tcp" ports = ["5432", "6379"] }\n}\n',
  'azure-nsg.tf': 'resource "azurerm_network_security_group" "app" {\n  security_rule { access = "Allow" direction = "Inbound" protocol = "Tcp" source_address_prefix = "Internet" destination_port_range = "3389" }\n  security_rule { access = "Allow" direction = "Outbound" protocol = "*" destination_address_prefix = "*" destination_port_range = "*" }\n}\n',
  'iptables.rules': '*filter\n:INPUT ACCEPT [0:0]\n:FORWARD DROP [0:0]\n:OUTPUT ACCEPT [0:0]\n-A INPUT -p tcp --dport 22 -j ACCEPT\n-A OUTPUT -d 0.0.0.0/0 -j ACCEPT\nCOMMIT\n',
  'nftables.conf': 'table inet filter {\n  chain input {\n    type filter hook input priority 0; policy accept;\n    tcp dport 27017 accept\n  }\n}\n',
  'edge-firewall.json': JSON.stringify({ rules: [{ name: 'es-open', direction: 'ingress', action: 'allow', source: '::/0', protocol: 'tcp', port: 9200 }] }),
};

const HARDENED_FILES = {
  'aws-sg.tf': 'resource "aws_security_group" "web" {\n  ingress { from_port = 443 to_port = 443 protocol = "tcp" cidr_blocks = ["10.20.0.0/16"] }\n  egress  { from_port = 443 to_port = 443 protocol = "tcp" cidr_blocks = ["10.30.0.0/16"] }\n}\n',
  'gcp-fw.tf': 'resource "google_compute_firewall" "https_corp" {\n  direction = "INGRESS"\n  source_ranges = ["10.0.0.0/8"]\n  allow { protocol = "tcp" ports = ["443"] }\n}\n',
  'azure-nsg.tf': 'resource "azurerm_network_security_group" "app" {\n  security_rule { access = "Allow" direction = "Inbound" protocol = "Tcp" source_address_prefix = "10.1.0.0/16" destination_port_range = "443" }\n  security_rule { access = "Deny" direction = "Inbound" protocol = "*" source_address_prefix = "*" destination_port_range = "*" }\n}\n',
  'iptables.rules': '*filter\n:INPUT DROP [0:0]\n:FORWARD DROP [0:0]\n:OUTPUT DROP [0:0]\n-A INPUT -i lo -j ACCEPT\n-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n-A INPUT -s 10.0.0.0/8 -p tcp --dport 443 -j ACCEPT\n-A OUTPUT -d 10.0.0.0/8 -p tcp --dport 443 -j ACCEPT\nCOMMIT\n',
  'nftables.conf': 'table inet filter {\n  chain input {\n    type filter hook input priority 0; policy drop;\n    iifname "lo" accept\n    ct state established,related accept\n    ip saddr 10.0.0.0/8 tcp dport 443 accept\n  }\n}\n',
};

describe('firewall-perimeter-auditor', () => {
  it('control pair: vulnerable cloud + host firewalls fire all 4 rules (BLOCKED); hardened returns PASSED with 0 findings', () => {
    withTmp((dir) => {
      const vulnDir = path.join(dir, 'vuln'); const safeDir = path.join(dir, 'safe');
      writeFiles(vulnDir, VULN_FILES); writeFiles(safeDir, HARDENED_FILES);
      const vuln = auditFirewallPerimeter(vulnDir);
      assert.equal(vuln.status, 'BLOCKED');
      assert.equal(vuln.summary.filesAudited, 6);
      assert.equal(vuln.summary.hostFirewalls, 2);
      assert.equal(vuln.summary.jsonPolicies, 1);
      assert.ok(vuln.summary.terraformRules >= 6);
      const fired = new Set(vuln.findings.map((f) => f.rule));
      for (const expected of ['security:firewall-world-open-admin-port', 'security:firewall-world-open-all-ports', 'security:firewall-unrestricted-egress', 'security:firewall-missing-default-drop']) {
        assert.ok(fired.has(expected), `missing expected rule ${expected}`);
      }
      const safe = auditFirewallPerimeter(safeDir);
      assert.equal(safe.status, 'PASSED');
      assert.equal(safe.summary.filesAudited, 5);
      assert.equal(safe.findings.length, 0);
      assert.equal(safe.summary.blocking, 0);
      assert.equal(safe.summary.advisory, 0);
    });
  });

  it('returns NOT CHECKED on an empty directory with zero firewall files', () => {
    withTmp((dir) => {
      const res = auditFirewallPerimeter(dir);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.summary.filesAudited, 0);
      assert.equal(res.findings.length, 0);
    });
  });

  it('CLI outputs json, md, sarif, enforces --strict, and verifies/rejects Ed25519 DSSE signatures', () => {
    withTmp((dir) => {
      const advDir = path.join(dir, 'adv');
      writeFiles(advDir, { 'egress.tf': 'resource "aws_security_group" "eg" {\n  egress { from_port = 0 to_port = 0 protocol = "-1" cidr_blocks = ["0.0.0.0/0"] }\n}\n' });
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
      const keyFile = path.join(dir, 'sign.pem'); const outFile = path.join(dir, 'report.json');
      fs.writeFileSync(keyFile, privateKey, { mode: 0o600 });

      const jsonRaw = execFileSync(process.execPath, [CLI, '--target', advDir, '--format', 'json', '--sign-key', keyFile, '--out', outFile], { encoding: 'utf8' });
      const parsed = JSON.parse(jsonRaw);
      assert.equal(parsed.status, 'ADVISORY');
      assert.ok(fs.existsSync(outFile));
      assert.equal(verifyDsse(parsed.dsse, publicKey).valid, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).valid, false);
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).valid, true);

      const md = execFileSync(process.execPath, [CLI, '--target', advDir, '--format', 'md'], { encoding: 'utf8' });
      assert.match(md, /GateTest Sovereign Firewall Perimeter Audit/);
      assert.equal(md, formatMarkdown(parsed));

      const sarif = JSON.parse(execFileSync(process.execPath, [CLI, '--target', advDir, '--format', 'sarif'], { encoding: 'utf8' }));
      assert.equal(sarif.version, '2.1.0');
      assert.deepEqual(sarif, formatSarif(parsed));
      assert.throws(() => execFileSync(process.execPath, [CLI, '--target', advDir, '--strict'], { encoding: 'utf8' }), (err) => err.status === 1);
    });
  });
});
