'use strict';

/** CLI for `gatetest evidence-bundle` (GT-C.18). */

const fs = require('fs');
const { generateAttestationKeypair } = require('./merge-attestation');
const { buildEvidenceBundle } = require('./evidence-bundle');
const { verifyEvidenceBundle } = require('./evidence-bundle-verify');

const USAGE = 'usage: gatetest evidence-bundle --report <json> --out <dir> [--project <dir>] [--advisories <json>] [--key <private.pem>]\n'
  + '       gatetest evidence-bundle verify <dir> --pubkey <pem>';

function opt(args, name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; }

async function main(args) {
  try {
    if (args[0] === 'verify') {
      const dir = args[1]; const pub = opt(args, '--pubkey');
      if (!dir || dir.startsWith('--') || !pub) { console.error(USAGE); return 2; }
      const r = verifyEvidenceBundle(dir, fs.readFileSync(pub, 'utf8'));
      process.stdout.write(`${r.ok ? 'VERIFIED' : (r.status === 'not-checked' ? 'NOT CHECKED' : 'NOT VERIFIED')}: ${r.reason}` + '\n');
      for (const [k, v] of Object.entries(r.notChecked || {})) process.stdout.write(`  NOT CHECKED ${k}: ${v.reason}` + '\n');
      return r.ok ? 0 : 1;
    }
    const reportFile = opt(args, '--report'); const out = opt(args, '--out');
    if (!reportFile || !out) { console.error(USAGE); return 2; }
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    const keyFile = opt(args, '--key');
    const adv = opt(args, '--advisories');
    let privateKeyPem; let publicKeyPem = null;
    if (keyFile) privateKeyPem = fs.readFileSync(keyFile, 'utf8');
    else ({ privateKeyPem, publicKeyPem } = generateAttestationKeypair());
    const { manifest } = buildEvidenceBundle(report, {
      outDir: out, privateKeyPem, projectRoot: opt(args, '--project'),
      advisories: adv ? JSON.parse(fs.readFileSync(adv, 'utf8')) : undefined,
    });
    if (publicKeyPem) fs.writeFileSync(`${out}.pub.pem`, publicKeyPem);
    process.stdout.write(`evidence bundle written: ${out} (${manifest.artifacts.length} artifacts)` + '\n');
    if (publicKeyPem) process.stdout.write(`ephemeral signing key used; public key: ${out}.pub.pem (kept outside the bundle)` + '\n');
    for (const [k, v] of Object.entries(manifest.notChecked)) process.stdout.write(`  NOT CHECKED ${k}: ${v.reason}` + '\n');
    return 0;
  } catch (err) {
    console.error(`evidence-bundle: ${err.message}`);
    return 2;
  }
}

module.exports = { main };
