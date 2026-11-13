#!/usr/bin/env node
'use strict';
/**
 * Writes (--write) or checks (--check, exit 1 on drift) the generated blocks of
 * infra/nftables/gatetest-scan-egress.nft and infra/systemd/gatetest-scan-job@.service
 * from src/core/non-public-ranges.js, the one list.
 */
const fs = require('node:fs');
const path = require('node:path');
const { NON_PUBLIC_V4, NON_PUBLIC_V6 } = require('../../src/core/non-public-ranges.js');

const ROOT = path.resolve(__dirname, '..', '..');
const BEGIN = (c) => `${c} BEGIN GENERATED from src/core/non-public-ranges.js (node scripts/ops/gen-scan-egress.js --write)`;
const END = (c) => `${c} END GENERATED`;

function nftSet(name, type, rows) {
  const els = rows.map(([cidr, why], i) => `\t\t\t${cidr}${i < rows.length - 1 ? ',' : ''} # ${why}`).join('\n');
  return `\tset ${name} {\n\t\ttype ${type}\n\t\tflags interval\n\t\telements = {\n${els}\n\t\t}\n\t}`;
}
const nftBlock = () => `${nftSet('blocked4', 'ipv4_addr', NON_PUBLIC_V4)}\n\n${nftSet('blocked6', 'ipv6_addr', NON_PUBLIC_V6)}`;
const unitBlock = () => `IPAddressDeny=${NON_PUBLIC_V4.map((r) => r[0]).join(' ')}\nIPAddressDeny=${NON_PUBLIC_V6.map((r) => r[0]).join(' ')}`;

const TARGETS = [
  { file: 'infra/nftables/gatetest-scan-egress.nft', comment: '#', body: nftBlock },
  { file: 'infra/systemd/gatetest-scan-job@.service', comment: '#', body: unitBlock },
];

function render(text, t) {
  const re = new RegExp(`${BEGIN(t.comment).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n(?:[\\s\\S]*?\\n)?${END(t.comment)}`);
  if (!re.test(text)) throw new Error(`${t.file}: generated markers not found`);
  return text.replace(re, () => `${BEGIN(t.comment)}\n${t.body()}\n${END(t.comment)}`);
}

const mode = process.argv[2];
if (mode !== '--write' && mode !== '--check') { process.stderr.write('usage: gen-scan-egress.js --write|--check\n'); process.exit(2); }
let drift = 0;
for (const t of TARGETS) {
  const p = path.join(ROOT, t.file);
  const cur = fs.readFileSync(p, 'utf8');
  const next = render(cur, t);
  if (next !== cur) {
    if (mode === '--write') fs.writeFileSync(p, next); else { drift += 1; process.stderr.write(`drift: ${t.file}\n`); }
  }
}
process.exit(drift ? 1 : 0);
