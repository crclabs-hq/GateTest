'use strict';

/**
 * Modular Extended Sovereign Enterprise CLI Router (`sovereign-extended-cli.js`).
 * Dispatches Wave 35-40 zero-egress engines (`wp-certify`, `dataroom`, `board-brief`,
 * `cra-notify`, `agent-policy`, `trend`, `oci-attest`, `notices`) with fail-closed
 * validation (`NOT CHECKED`, exit 2), traversal refusal, and `O_NOFOLLOW` bounded I/O.
 */

const path = require('node:path');
const { loadOptionalCore } = require('./pack-context');
const { readRegularFileNoFollow } = require('./safe-fs');

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const defCmd = (name, module, summary, usage, valueFlags, boolFlags = ['json', 'help'], multiFlags = []) => Object.freeze({
  name, module, summary, usage, valueFlags: Object.freeze(valueFlags), boolFlags: Object.freeze(boolFlags), multiFlags: Object.freeze(multiFlags),
});

const EXTENDED_CLI_COMMANDS = Object.freeze([
  defCmd('wp-certify', 'wp-release-certifier', 'Certify a WordPress plugin offline with AST/GPL checks and DSSE attestation',
    'wp-certify --dir <path> [--prev-dir <path>] [--key <pem>] [--out-dir <path>] [--verify <dsse> --pubkey <pem>] [--json]',
    ['dir', 'prev-dir', 'key', 'pubkey', 'verify', 'out-dir', 'issued-at']),
  defCmd('dataroom', 'dataroom-packager', 'Package or verify a deterministic zero-JS Sovereign Technical Due Diligence data room',
    'dataroom (--evidence-dir <dir> --out-dir <dir> | --verify --dir <bundleDir>) [--title <str>] [--client <str>] [--key <pem>] [--pubkey <pem>] [--json]',
    ['evidence-dir', 'out-dir', 'dir', 'title', 'client', 'key', 'pubkey', 'generated-at'], ['verify', 'json', 'help']),
  defCmd('board-brief', 'board-audit-brief', 'Build or verify a multi-repo executive board audit brief with portfolio grading',
    'board-brief (--dir <reposDir> [--out-dir <dir>] | --verify <dsse> --pubkey <pem>) [--title <str>] [--org <str>] [--key <pem>] [--json]',
    ['dir', 'out-dir', 'title', 'org', 'key', 'pubkey', 'verify', 'generated-at']),
  defCmd('cra-notify', 'cra-incident-dossier', 'Build or verify EU CRA Article 14 incident notification dossiers (24h/72h/14d)',
    'cra-notify (--input <json> [--out-dir <dir>] | --verify <dsse> --pubkey <pem>) [--key <pem>] [--generated-at <iso>] [--json]',
    ['input', 'out-dir', 'key', 'pubkey', 'verify', 'generated-at']),
  defCmd('agent-policy', 'agent-policy-verifier', 'Audit workspace coding-agent policy and MCP permissions offline with DSSE attestation',
    'agent-policy (--dir <path> | --verify <dsse> --pubkey <pem>) [--key <pem>] [--issued-at <iso>] [--json]',
    ['dir', 'key', 'pubkey', 'verify', 'issued-at']),
  defCmd('trend', 'compliance-trend-diff', 'Compare compliance snapshots across time to detect posture regressions offline',
    'trend (--snapshot <file> --snapshot <file> [...] | --verify <dsse> --pubkey <pem>) [--key <pem>] [--subject <name>] [--json]',
    ['snapshot', 'key', 'pubkey', 'verify', 'subject', 'generated-at'], ['json', 'help'], ['snapshot']),
  defCmd('oci-attest', 'oci-hardening-attestor', 'Audit Dockerfiles and Compose manifests offline and emit Ed25519 DSSE provenance',
    'oci-attest (--dir <path> | --verify <dsse> --pubkey <pem>) [--key <pem>] [--subject <name>] [--issued-at <iso>] [--json]',
    ['dir', 'key', 'pubkey', 'verify', 'subject', 'issued-at']),
  defCmd('notices', 'license-notice-generator', 'Generate or verify offline THIRD-PARTY-NOTICES.md and SPDX attributions from SBOM',
    'notices (--sbom <file> [--out-dir <dir>] | --verify <dsse> --pubkey <pem>) [--product <name>] [--release <ver>] [--key <pem>] [--fail-on-strong-copyleft] [--json]',
    ['sbom', 'out-dir', 'product', 'release', 'key', 'pubkey', 'verify'], ['fail-on-strong-copyleft', 'json', 'help']),
]);

const EXTENDED_CLI_COMMAND_NAMES = Object.freeze(EXTENDED_CLI_COMMANDS.map((c) => c.name));
const CMD_MAP = new Map(EXTENDED_CLI_COMMANDS.map((c) => [c.name, c]));

class CliFail extends Error { constructor(msg) { super(msg); this.isCliFail = true; } }
const failIf = (cond, msg) => { if (cond) throw new CliFail(msg); };
const listExtendedCommands = () => EXTENDED_CLI_COMMANDS.map(({ name, module, summary, usage }) => ({ name, module, summary, usage }));

function formatExtendedHelp(cmd) {
  if (cmd && CMD_MAP.has(cmd)) {
    const d = CMD_MAP.get(cmd);
    return `GateTest Sovereign Extended Subcommand: ${d.name}\n\nSummary:\n  ${d.summary}\n\nUsage:\n  gatetest ${d.usage}\n`;
  }
  return ['GateTest Sovereign Extended CLI — Offline Zero-Egress Subcommands', '',
    ...EXTENDED_CLI_COMMANDS.flatMap((d) => [`  ${d.name.padEnd(14)} ${d.summary}`, `                 Usage: ${d.usage}`]), ''].join('\n');
}

function exitForVerdict(rawVerdict, okFallback) {
  const v = typeof rawVerdict === 'string' ? rawVerdict.toUpperCase().trim().replace(/_/g, ' ') : '';
  if (v === 'PASSED' || v === 'VERIFIED' || v === 'ADVISORY') return { verdict: v, exitCode: 0 };
  if (v === 'BLOCKED' || v === 'TAMPERED' || v === 'FAILED' || v === 'INVALID') return { verdict: v === 'INVALID' ? 'BLOCKED' : v, exitCode: 1 };
  return okFallback === true ? { verdict: 'PASSED', exitCode: 0 } : { verdict: 'NOT CHECKED', exitCode: 2 };
}

function resolveSafePath(rawPath, label, baseDir) {
  failIf(typeof rawPath !== 'string' || !rawPath.trim(), `Missing required path for ${label}`);
  failIf(rawPath.includes('\0') || rawPath.includes('\r') || rawPath.includes('\n'), `Unsafe control character in ${label} path`);
  failIf(rawPath.split(/[\\/]/).includes('..'), `Path traversal ("..") rejected in ${label}: ${rawPath}`);
  if (baseDir !== null && baseDir !== undefined) {
    failIf(typeof baseDir !== 'string' || !baseDir.trim() || baseDir.includes('\0'), `Invalid base directory for ${label}`);
  }
  const resolved = path.resolve(baseDir || process.cwd(), rawPath.trim());
  if (baseDir !== null && baseDir !== undefined) { const rel = path.relative(path.resolve(baseDir), resolved); failIf(rel.startsWith('..') || path.isAbsolute(rel), `Path escapes base directory for ${label}: ${rawPath}`); }
  return resolved;
}

function readRegularNoFollow(rawPath, label, baseDir, parseJson = false) {
  const fp = resolveSafePath(rawPath, label, baseDir);
  const res = readRegularFileNoFollow(fp, MAX_INPUT_BYTES, baseDir === undefined ? null : baseDir);
  if (!res.ok) {
    if (res.reason === 'symlink-refused') throw new CliFail(`${label} symlink refused (O_NOFOLLOW)`);
    if (res.reason === 'path-escape-refused') throw new CliFail(`Path escapes base directory for ${label}: ${rawPath}`);
    if (res.reason === 'not-regular-file') throw new CliFail(`${label} is not a regular file: ${fp}`);
    if (res.reason === 'file-too-large') throw new CliFail(`${label} exceeds ${MAX_INPUT_BYTES} byte cap`);
    throw new CliFail(`Failed to read ${label}: ${res.code || res.reason || 'io_error'}`);
  }
  if (!parseJson) return { path: fp, data: res.content };
  try { return { path: fp, data: JSON.parse(res.content) }; } catch (e) { throw new CliFail(`Invalid JSON in ${label}: ${e.message}`); }
}

function parseFlags(argv, def) {
  const [valSet, boolSet, multiSet, flags, positional] = [new Set(def.valueFlags), new Set(def.boolFlags), new Set(def.multiFlags), {}, []];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    failIf(typeof tok !== 'string', 'CLI arguments must be strings');
    if (tok === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (tok === '-h') { flags.help = true; continue; }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const [key, inline] = [eq >= 0 ? tok.slice(2, eq) : tok.slice(2), eq >= 0 ? tok.slice(eq + 1) : null];
      if (boolSet.has(key)) { failIf(inline !== null, `Flag --${key} does not accept a value`); flags[key] = true; }
      else if (valSet.has(key)) {
        const val = inline !== null ? inline : argv[++i];
        failIf(typeof val !== 'string' || !val || (inline === null && val.startsWith('--')), `Missing value for --${key}`);
        if (multiSet.has(key)) (flags[key] = flags[key] || []).push(val); else flags[key] = val;
      } else throw new CliFail(`Unknown option: --${key}`);
    } else if (tok.startsWith('-') && tok.length > 1) throw new CliFail(`Unknown option: ${tok}`);
    else positional.push(tok);
  }
  return { flags, positional };
}

function runVerify(flags, baseDir, verifyFn) {
  const res = verifyFn(readRegularNoFollow(flags.verify, '--verify', baseDir, true).data, readRegularNoFollow(flags.pubkey, '--pubkey', baseDir).data);
  return { result: res, verdict: res && (res.verified || res.ok) ? 'VERIFIED' : (res && res.status === 'not-checked' ? 'NOT CHECKED' : 'BLOCKED') };
}

function executeCommand(cmd, f, pos, mod, baseDir) {
  const privPem = f.key ? readRegularNoFollow(f.key, '--key', baseDir).data : undefined;
  const pubPem = f.pubkey && !f.verify ? readRegularNoFollow(f.pubkey, '--pubkey', baseDir).data : undefined;
  const outDir = f['out-dir'] ? resolveSafePath(f['out-dir'], '--out-dir', baseDir) : null;
  const dirArg = () => resolveSafePath(f.dir || pos[0], '--dir', baseDir);
  if (cmd === 'wp-certify') {
    if (f.verify) return runVerify(f, baseDir, mod.verifyWordPressCertification);
    const res = mod.certifyWordPressPlugin(dirArg(), { previousDir: f['prev-dir'] ? resolveSafePath(f['prev-dir'], '--prev-dir', baseDir) : undefined, privateKeyPem: privPem, issuedAt: f['issued-at'] });
    if (outDir && res.verdict !== 'NOT CHECKED') mod.writeCertificationArtifacts(res, outDir);
    return { result: res, verdict: res.verdict };
  }
  if (cmd === 'dataroom') {
    if (f.verify) { const r = mod.verifyDataRoom(dirArg(), { publicKeyPem: pubPem }); return { result: r, verdict: r.verdict }; }
    failIf(!outDir, 'dataroom package requires --out-dir <dir>');
    const r = mod.packageDataRoom(resolveSafePath(f['evidence-dir'] || pos[0], '--evidence-dir', baseDir), outDir, { title: f.title, client: f.client, privateKeyPem: privPem, publicKeyPem: pubPem, generatedAt: f['generated-at'] });
    return { result: r, verdict: r.verdict };
  }
  if (cmd === 'board-brief') {
    if (f.verify) return runVerify(f, baseDir, mod.verifyBoardAuditBriefDsse);
    const r = mod.buildBoardAuditBrief(dirArg(), { title: f.title, org: f.org, privateKeyPem: privPem, generatedAt: f['generated-at'] });
    if (outDir && r.verdict !== 'NOT CHECKED') mod.writeBoardAuditBrief(r, outDir);
    return { result: r, verdict: r.verdict };
  }
  if (cmd === 'cra-notify') {
    if (f.verify) return runVerify(f, baseDir, mod.verifyCraIncidentDossier);
    const r = mod.buildCraIncidentDossier(readRegularNoFollow(f.input || pos[0], '--input', baseDir, true).data, { privateKeyPem: privPem, generatedAt: f['generated-at'] });
    if (outDir && r.verdict !== 'NOT CHECKED') mod.writeCraIncidentDossier(r, outDir);
    return { result: r, verdict: r.verdict };
  }
  if (cmd === 'agent-policy') { if (f.verify) return runVerify(f, baseDir, mod.verifyAgentPolicyAttestation); const r = mod.auditAgentPolicyDir(dirArg(), { privateKeyPem: privPem, issuedAt: f['issued-at'] }); return { result: r, verdict: r.verdict }; }
  if (cmd === 'trend') { if (f.verify) return runVerify(f, baseDir, mod.verifyComplianceTrendDsse); const r = mod.compareSnapshotFiles([...(f.snapshot || []), ...pos].map((s) => resolveSafePath(s, '--snapshot', baseDir)), { privateKeyPem: privPem, subjectName: f.subject, generatedAt: f['generated-at'] }); return { result: r, verdict: r.verdict }; }
  if (cmd === 'oci-attest') { if (f.verify) return runVerify(f, baseDir, mod.verifyOciAttestation); const r = mod.auditOciBuildDir(dirArg(), { privateKeyPem: privPem, subjectName: f.subject, issuedAt: f['issued-at'] }); return { result: r, verdict: r.verdict }; }
  if (f.verify) return runVerify(f, baseDir, mod.verifyThirdPartyNoticesDsse);
  const r = mod.generateNoticesFromSbomFile(resolveSafePath(f.sbom || pos[0], '--sbom', baseDir), { product: f.product, release: f.release, privateKeyPem: privPem, failOnStrongCopyleft: f['fail-on-strong-copyleft'] === true });
  if (outDir && r.verdict !== 'NOT CHECKED') mod.writeThirdPartyNotices(r, outDir);
  return { result: r, verdict: r.verdict };
}

function dispatchExtendedCommand(cmd, argv = [], io = {}) {
  const [args, asJson] = [Array.isArray(argv) ? argv : [], Array.isArray(argv) && argv.includes('--json')];
  const makeFail = (error) => { const p = { ok: false, command: String(cmd || ''), verdict: 'NOT CHECKED', exitCode: 2, result: null, error }; return { ...p, stdout: asJson ? `${JSON.stringify(p, null, 2)}\n` : '', stderr: `${error}\n` }; };
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return { ok: true, command: 'help', verdict: 'PASSED', exitCode: 0, result: { commands: listExtendedCommands() }, stdout: formatExtendedHelp(args[0]), stderr: '' };
  const def = typeof cmd === 'string' ? CMD_MAP.get(cmd) : null;
  if (!def) return makeFail(`Unknown extended sovereign subcommand "${String(cmd || '')}". Available: ${EXTENDED_CLI_COMMAND_NAMES.join(', ')}`);
  try {
    const { flags, positional } = parseFlags(args, def);
    if (flags.help) return { ok: true, command: cmd, verdict: 'PASSED', exitCode: 0, result: { help: true }, stdout: formatExtendedHelp(cmd), stderr: '' };
    const mod = io && typeof io.loader === 'function' ? io.loader(def.module) : loadOptionalCore(def.module);
    failIf(!isObj(mod), `Engine "${def.module}" is not available`);
    const baseDir = io && Object.prototype.hasOwnProperty.call(io, 'baseDir') && io.baseDir !== undefined ? io.baseDir : null;
    const out = executeCommand(cmd, flags, positional, mod, baseDir);
    const { verdict, exitCode } = exitForVerdict(out.verdict, out.result && out.result.ok);
    const payload = { ok: exitCode === 0, command: cmd, verdict, exitCode, result: out.result };
    return { ...payload, stdout: flags.json ? `${JSON.stringify(payload, null, 2)}\n` : `[${cmd}] verdict=${verdict} exit=${exitCode}\n`, stderr: exitCode === 2 ? `[${cmd}] NOT CHECKED\n` : '' };
  } catch (err) { return makeFail(err && err.message ? err.message : String(err)); }
}

module.exports = { EXTENDED_CLI_COMMANDS, EXTENDED_CLI_COMMAND_NAMES, listExtendedCommands, formatExtendedHelp, dispatchExtendedCommand };
