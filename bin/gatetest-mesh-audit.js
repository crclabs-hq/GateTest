#!/usr/bin/env node
'use strict';

/** Offline Zero-Trust Service Mesh (Istio / Gateway API) mTLS & Policy Audit CLI. */

const fs = require('node:fs'), path = require('node:path');
const { readTextSafe, auditServiceMesh, formatMarkdown, formatSarif, signDsse } = require('../src/core/service-mesh-mtls-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const VALID_FORMATS = new Set(['json', 'md', 'sarif']);
const USAGE = [
  'Usage: gatetest-mesh-audit --target <path> [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict]',
  '  --target <path>    Manifest file or directory to audit (default: .)',
  '  --format <fmt>     Output format: json | md | sarif (default: json)',
  '  --out <path>       Write formatted output to file (O_NOFOLLOW)',
  '  --sign-key <pem>   Ed25519 private key PEM for DSSE v1 attestation',
  '  --strict           Treat ADVISORY findings as exit code 1',
  '  -h, --help         Show this help message',
].join('\n');

function writeNoFollow(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error(`Refused non-regular output: ${filePath}`), { code: 'EINVAL' });
    fs.writeFileSync(fd, content, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: best-effort close */ } } }
}

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  const map = { '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--strict') { opts.strict = true; continue; }
    const eq = a.indexOf('='), flag = eq > 0 ? a.slice(0, eq) : a;
    if (Object.prototype.hasOwnProperty.call(map, flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      opts[map[flag]] = val; continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }
  if (!VALID_FORMATS.has(opts.format)) throw new Error(`Invalid --format "${opts.format}"; expected json, md, or sarif`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    const report = auditServiceMesh(opts.target);
    let dsse = null;
    if (opts.signKey) {
      const keyRead = readTextSafe(path.resolve(opts.signKey));
      if (!keyRead.ok) throw new Error(`Signing key: ${keyRead.reason}`);
      dsse = signDsse(report, keyRead.content);
    }
    const output = opts.format === 'md'
      ? `${formatMarkdown(report)}\n`
      : opts.format === 'sarif'
        ? `${JSON.stringify(formatSarif(report), null, 2)}\n`
        : `${JSON.stringify(dsse ? { ...report, dsse } : report, null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, output);
    process.stdout.write(output);
    return report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict) ? 1 : 0;
  } catch (err) {
    const msg = err && err.code === 'ELOOP' ? 'Symlink refused (O_NOFOLLOW)' : (err && err.message) || String(err);
    process.stderr.write(`gatetest-mesh-audit error: ${msg}\n`); return 2;
  }
}

process.exit(main());
