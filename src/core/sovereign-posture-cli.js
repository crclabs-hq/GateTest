'use strict';

/**
 * Sovereign Compliance & Posture CLI Companion (`sovereign-posture-cli.js`).
 * Exposes Wave 25 zero-egress engines (`web-posture`, `staging-verify`, `roe`,
 * `correlate`) with fail-closed validation (`NOT CHECKED`, exit 2), traversal
 * refusal, and `O_NOFOLLOW` + `fstatSync` safe file I/O.
 */

const fs = require('node:fs'), path = require('node:path');
const { readRegularFileNoFollow } = require('./safe-fs');
const { writeFileAtomic } = require('./atomic-write');
const { hasStaticCoreLoader, loadStaticCore } = require('./sovereign-engine-loaders');

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const defCmd = (name, module, summary, usage, valueFlags, boolFlags = ['json'], multiFlags = []) => Object.freeze({
  name, module, summary, usage, valueFlags: Object.freeze(valueFlags), boolFlags: Object.freeze(boolFlags), multiFlags: Object.freeze(multiFlags),
});

const POSTURE_SUBCOMMAND_DEFS = Object.freeze([
  defCmd('web-posture', 'web-posture-auditor', 'Run offline passive HTTP/TLS/header/cookie/CORS posture audits',
    'web-posture (--snapshot <json> | --headers <json> --url <url>) [--origin <url>] [--auth-endpoint] [--now <iso>] [--md-out <file>] [--out <file>] [--strict] [--json]',
    ['snapshot', 'headers', 'url', 'origin', 'now', 'md-out', 'out'], ['auth-endpoint', 'strict', 'json']),
  defCmd('staging-verify', 'staging-integrity-verifier', 'Verify offline file-integrity baselines and wp-config.php hardening',
    'staging-verify --dir <path> [--baseline <json>] [--write-baseline <json>] [--wp-config <file>] [--out <file>] [--strict] [--json]',
    ['dir', 'baseline', 'write-baseline', 'wp-config', 'out'], ['strict', 'json']),
  defCmd('roe', 'compliance-engagement', 'Sign/verify Ed25519 RoE scope manifests and 6-framework compliance readiness',
    'roe (--manifest <json> --verify --pubkey <pem> | --manifest <json> --sign --key <pem> | --readiness <json>) [--target <host|repo>] [--mode <mode>] [--now <iso>] [--issued-at <iso>] [--md-out <file>] [--out <file>] [--strict] [--json]',
    ['manifest', 'pubkey', 'key', 'readiness', 'target', 'mode', 'now', 'issued-at', 'md-out', 'out'], ['sign', 'verify', 'strict', 'json']),
  defCmd('correlate', 'compliance-correlator', 'Correlate external SARIF 2.1.0 and authorized compliance findings offline',
    'correlate [--sarif <file> ...] [--findings <json>] [--manual <json>] [--posture <json>] [--subject <name>] [--now <iso>] [--md-out <file>] [--out <file>] [--strict] [--json]',
    ['sarif', 'findings', 'manual', 'posture', 'subject', 'now', 'md-out', 'out'], ['strict', 'json'], ['sarif']),
]);

const POSTURE_CLI_COMMANDS = Object.freeze(POSTURE_SUBCOMMAND_DEFS.map((d) => d.name));
const POSTURE_DEF_MAP = new Map(POSTURE_SUBCOMMAND_DEFS.map((d) => [d.name, d]));
const ALLOWED_ENGINES = new Set(POSTURE_SUBCOMMAND_DEFS.map((d) => d.module));

class CliFail extends Error { constructor(msg) { super(msg); this.isCliFail = true; } }
const must = (res) => { if (!res.ok) throw new CliFail(res.error); return res; };
const failIf = (cond, msg) => { if (cond) throw new CliFail(msg); };
const getFn = (mod, fn, name) => { failIf(!mod || typeof mod[fn] !== 'function', `Engine "${name}" missing "${fn}"`); return mod[fn]; };
const rollupStatuses = (s) => (s.includes('BLOCKED') ? 'BLOCKED' : s.includes('NOT CHECKED') ? 'NOT CHECKED' : s.includes('ADVISORY') ? 'ADVISORY' : s.length ? 'PASSED' : 'NOT CHECKED');

function formatPostureHelp(target) {
  if (target && POSTURE_DEF_MAP.has(target)) {
    const d = POSTURE_DEF_MAP.get(target);
    return `GateTest Sovereign Compliance Subcommand: ${d.name}\n\nSummary:\n  ${d.summary}\n\nUsage:\n  gatetest ${d.usage}\n`;
  }
  return ['GateTest Sovereign Posture & Engagement CLI — Zero-Egress Subcommands', '',
    ...POSTURE_SUBCOMMAND_DEFS.flatMap((d) => [`  ${d.name.padEnd(18)} ${d.summary}`, `                     Usage: ${d.usage}`]), ''].join('\n');
}

const makeFail = (sub, error, asJson) => {
  const payload = { ok: false, subcommand: sub || '', verdict: 'NOT CHECKED', exitCode: 2, result: null, error };
  return { ...payload, stdout: asJson ? `${JSON.stringify(payload, null, 2)}\n` : '', stderr: `${error}\n` };
};
const makeOutcome = (sub, verdict, exitCode, result, asJson) => {
  const payload = { ok: exitCode === 0, subcommand: sub, verdict, exitCode, result };
  return { ...payload, stdout: asJson ? `${JSON.stringify(payload, null, 2)}\n` : `[${sub}] verdict=${verdict} exit=${exitCode}\n`, stderr: exitCode === 2 ? `[${sub}] NOT CHECKED\n` : '' };
};

function exitForFourState(rawVerdict, strict = false) {
  const v = typeof rawVerdict === 'string' ? rawVerdict.toUpperCase().trim().replace(/_/g, ' ') : '';
  if (v === 'PASSED' || v === 'VERIFIED') return { verdict: v, exitCode: 0 };
  if (v === 'ADVISORY') return { verdict: 'ADVISORY', exitCode: strict ? 1 : 0 };
  if (v === 'BLOCKED' || v === 'TAMPERED' || v === 'FAILED' || v === 'INVALID') return { verdict: v === 'INVALID' ? 'BLOCKED' : v, exitCode: 1 };
  return { verdict: 'NOT CHECKED', exitCode: 2 };
}

function validatePathArg(rawPath, label, baseDir) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { ok: false, error: `Missing required path for ${label}` };
  if (rawPath.includes('\0') || rawPath.includes('\r') || rawPath.includes('\n')) return { ok: false, error: `Unsafe control character in ${label} path` };
  if (rawPath.split('/').includes('..') || rawPath.split('\\').includes('..')) return { ok: false, error: `Path traversal segment ".." rejected in ${label}: ${rawPath}` };
  if (baseDir !== undefined && (typeof baseDir !== 'string' || !baseDir.trim() || baseDir.includes('\0'))) return { ok: false, error: `Invalid base directory for ${label}` };
  const resolved = path.resolve(baseDir || process.cwd(), rawPath);
  if (baseDir !== undefined) {
    const rel = path.relative(path.resolve(baseDir), resolved);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { ok: false, error: `Path escapes base directory for ${label}: ${rawPath}` };
  }
  return { ok: true, resolved };
}

const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p)) : p);

function readFileSafe(fp, label, baseDir) {
  const r = readRegularFileNoFollow(normDarwin(fp), MAX_INPUT_BYTES, baseDir === undefined ? null : (baseDir === null ? '' : normDarwin(baseDir)));
  if (r.ok) return { ok: true, content: r.content };
  const errMap = { 'symlink-refused': `${label} symlink refused (O_NOFOLLOW)`, 'not-regular-file': `${label} is not a regular file: ${fp}`, 'file-too-large': `${label} exceeds ${MAX_INPUT_BYTES} byte limit`, 'path-escape-refused': `Path escapes base directory for ${label}: ${fp}` };
  return { ok: false, error: errMap[r.reason] || `Failed ${label} (${r.code || 'ERR_IO'}): ${r.reason || 'read error'}` };
}

function writeFileSafe(fp, text, label, baseDir) {
  try { writeFileAtomic(fp, text, { mode: 0o600, label, ...(baseDir !== undefined ? { realRoot: baseDir } : {}) }); return { ok: true }; }
  catch (err) { const c = (err && err.code) || 'ERR_IO'; return { ok: false, error: c === 'ELOOP' ? `${label} symlink refused (O_NOFOLLOW)` : (c === 'EISDIR' || c === 'ERR_NON_REGULAR_FILE') ? `${label} output target is not a regular file` : `Failed ${label} (${c}): ${err.message}` }; }
}

function validateDirNoFollow(dp, label) {
  let fd = null;
  try { fd = fs.openSync(dp, fs.constants.O_RDONLY | O_NOFOLLOW | (fs.constants.O_DIRECTORY || 0)); return fs.fstatSync(fd).isDirectory() ? { ok: true } : { ok: false, error: `${label} is not a directory: ${dp}` }; }
  catch (err) { const c = (err && err.code) || 'ERR_IO'; return { ok: false, error: (c === 'ELOOP' || c === 'EMLINK') ? `${label} symlink refused (O_NOFOLLOW)` : c === 'ENOTDIR' ? `${label} is not a directory: ${dp}` : `Failed ${label} (${c}): ${err.message}` }; }
  finally { if (fd !== null) fs.closeSync(fd); }
}

function readFlagFile(raw, label, baseDir, parseJson) {
  const p = must(validatePathArg(raw, label, baseDir));
  const r = must(readFileSafe(p.resolved, label, baseDir));
  if (!parseJson) return { path: p.resolved, data: r.content };
  try { return { path: p.resolved, data: JSON.parse(r.content) }; } catch (err) { throw new CliFail(`Invalid JSON in ${label}: ${err.message}`); }
}

const writeOptText = (raw, label, text, baseDir) => {
  if (!raw) return null;
  const p = must(validatePathArg(raw, label, baseDir));
  must(writeFileSafe(p.resolved, text, label, baseDir));
  return p.resolved;
};
const writeOptJson = (raw, label, data, baseDir) => writeOptText(raw, label, `${JSON.stringify(data, null, 2)}\n`, baseDir);

function parseSubcommandArgs(rawArgs, def) {
  const [valueSet, boolSet, multiSet] = [new Set(def.valueFlags), new Set(def.boolFlags), new Set(def.multiFlags || [])];
  const [flags, positional] = [{}, []];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const tok = rawArgs[i];
    if (typeof tok !== 'string') return { ok: false, error: 'Arguments must be strings' };
    if (tok === '--') { positional.push(...rawArgs.slice(i + 1)); break; }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const [key, inline] = [eq >= 0 ? tok.slice(2, eq) : tok.slice(2), eq >= 0 ? tok.slice(eq + 1) : null];
      if (boolSet.has(key)) { if (inline !== null) return { ok: false, error: `Flag --${key} does not accept a value` }; flags[key] = true; }
      else if (valueSet.has(key)) {
        const val = inline !== null ? inline : rawArgs[++i];
        if (typeof val !== 'string' || !val || (inline === null && val.startsWith('--'))) return { ok: false, error: `Missing value for --${key}` };
        if (multiSet.has(key)) (flags[key] = flags[key] || []).push(val); else flags[key] = val;
      } else return { ok: false, error: `Unknown option: --${key}` };
    } else if (tok.startsWith('-') && tok.length > 1) return { ok: false, error: `Unknown option: ${tok}` };
    else positional.push(tok);
  }
  return { ok: true, flags, positional };
}

function loadEngineSafe(moduleName, io) {
  if (!ALLOWED_ENGINES.has(moduleName)) return { ok: false, error: `Disallowed engine module: ${moduleName}` };
  if (io && typeof io.loader === 'function') {
    try { const m = io.loader(moduleName); return isPlainObject(m) ? { ok: true, mod: m } : { ok: false, error: `Engine "${moduleName}" is not available` }; }
    catch (err) { return { ok: false, error: `Failed to load engine "${moduleName}": ${err.message}` }; }
  }
  try { return { ok: true, mod: hasStaticCoreLoader(moduleName) ? loadStaticCore(moduleName) : require(path.join(__dirname, `${moduleName}.js`)) }; }
  catch (err) { return { ok: false, error: `Failed to initialize compliance engine "${moduleName}": ${err.message}` }; }
}

function emitReport(sub, flags, io, mod, modName, mdFn, report, rawVerdict) {
  if (flags['md-out'] && mdFn) writeOptText(flags['md-out'], '--md-out', getFn(mod, mdFn, modName)(report), io.baseDir);
  writeOptJson(flags.out, '--out', report, io.baseDir);
  const { verdict, exitCode } = exitForFourState(rawVerdict, Boolean(flags.strict));
  return makeOutcome(sub, verdict, exitCode, report, Boolean(flags.json));
}

function buildPostureSnapshot(flags, baseDir) {
  failIf(!flags.snapshot && !flags.headers, 'web-posture requires --snapshot <json> or --headers <json> --url <url>');
  if (flags.snapshot) {
    const loaded = readFlagFile(flags.snapshot, '--snapshot', baseDir, true).data;
    failIf(!isPlainObject(loaded), '--snapshot JSON must be an object');
    return { ...loaded, ...(flags.url ? { target: flags.url } : {}), ...(flags.origin ? { requestOrigin: flags.origin } : {}) };
  }
  failIf(!flags.url, 'web-posture with --headers requires --url <url>');
  let u;
  try { u = new URL(flags.url); } catch (err) { throw new CliFail(`Invalid --url "${flags.url}": ${err.message}`); }
  failIf(u.protocol !== 'https:' && u.protocol !== 'http:', `Unsupported --url protocol "${u.protocol}"`);
  const headers = readFlagFile(flags.headers, '--headers', baseDir, true).data;
  failIf(!isPlainObject(headers), '--headers JSON must be an object');
  return { target: u.href, mode: 'offline-snapshot', headers, ...(flags.origin ? { requestOrigin: flags.origin } : {}) };
}

function mergeCorrelateFindings(sources, fData) {
  if (Array.isArray(fData)) {
    const isMan = fData.length > 0 && isPlainObject(fData[0]) && typeof fData[0].id === 'string' && typeof fData[0].target === 'string';
    sources[isMan ? 'manualFindings' : 'gatetestFindings'] = fData;
  } else if (isPlainObject(fData) && ['gatetestFindings', 'postureFindings', 'externalSarifDocs', 'manualFindings'].some((k) => k in fData)) {
    for (const k of ['gatetestFindings', 'postureFindings', 'manualFindings']) if (fData[k] !== undefined) sources[k] = fData[k];
    if (Array.isArray(fData.externalSarifDocs)) sources.externalSarifDocs = [...(sources.externalSarifDocs || []), ...fData.externalSarifDocs];
  } else if (isPlainObject(fData) && Array.isArray(fData.items)) sources.manualFindings = fData;
  else if (isPlainObject(fData) && Array.isArray(fData.findings)) sources[isPlainObject(fData.domains) ? 'postureFindings' : 'gatetestFindings'] = fData.findings;
  else throw new CliFail('--findings JSON must be an array or findings source object');
}

const HANDLERS = {
  'web-posture': (mod, { flags }, io) => {
    const snap = buildPostureSnapshot(flags, io.baseDir);
    const report = getFn(mod, 'evaluateWebPosture', 'web-posture-auditor')(snap, {
      mode: snap.mode || 'offline-snapshot', target: snap.target, isAuthEndpoint: Boolean(flags['auth-endpoint']), now: flags.now,
    });
    return emitReport('web-posture', flags, io, mod, 'web-posture-auditor', 'renderWebPostureMarkdown', report, report && report.verdict);
  },
  'staging-verify': (mod, { flags, positional }, io) => {
    const dir = must(validatePathArg(flags.dir || positional[0], '--dir', io.baseDir));
    must(validateDirNoFollow(dir.resolved, '--dir'));
    const [statuses, result] = [[], { dir: dir.resolved, baseline: null, integrity: null, wpConfig: null }];
    if (flags['write-baseline']) {
      result.baseline = getFn(mod, 'buildIntegrityBaseline', 'staging-integrity-verifier')(dir.resolved);
      if (result.baseline.ok) result.baselineOutputPath = writeOptJson(flags['write-baseline'], '--write-baseline', result.baseline, io.baseDir);
      statuses.push(result.baseline.status);
    }
    if (flags.baseline) {
      result.integrity = getFn(mod, 'verifyIntegrityBaseline', 'staging-integrity-verifier')(dir.resolved, readFlagFile(flags.baseline, '--baseline', io.baseDir, true).data);
      statuses.push(result.integrity.status);
    }
    const autoWp = path.join(dir.resolved, 'wp-config.php');
    if (flags['wp-config'] || fs.existsSync(autoWp)) {
      const wpSrc = flags['wp-config'] ? readFlagFile(flags['wp-config'], '--wp-config', io.baseDir, false).data : must(readFileSafe(autoWp, 'wp-config.php', io.baseDir)).content;
      result.wpConfig = getFn(mod, 'auditWpConfigHardening', 'staging-integrity-verifier')(wpSrc, { strict: Boolean(flags.strict) });
      statuses.push(result.wpConfig.status);
    }
    if (!statuses.length) { result.baseline = getFn(mod, 'buildIntegrityBaseline', 'staging-integrity-verifier')(dir.resolved); statuses.push(result.baseline.status); }
    result.verdict = rollupStatuses(statuses);
    return emitReport('staging-verify', flags, io, mod, 'staging-integrity-verifier', null, result, result.verdict);
  },
  roe: (mod, { flags, positional }, io) => {
    const act = positional[0];
    const [isSign, isVerify, isReady] = [Boolean(flags.sign || act === 'sign'), Boolean(flags.verify || act === 'verify'), Boolean(flags.readiness || act === 'readiness')];
    failIf(!isSign && !isVerify && !isReady, 'roe requires (--manifest <json> --verify --pubkey <pem>), (--manifest <json> --sign --key <pem>), or --readiness <json>');
    if (isSign) {
      const env = getFn(mod, 'signEngagementScope', 'compliance-engagement')(readFlagFile(flags.manifest, '--manifest', io.baseDir, true).data, readFlagFile(flags.key, '--key', io.baseDir, false).data, flags['issued-at'] ? { issuedAt: flags['issued-at'] } : {});
      writeOptJson(flags.out, '--out', env, io.baseDir);
      return makeOutcome('roe', 'PASSED', 0, env, Boolean(flags.json));
    }
    const verifyScope = () => getFn(mod, 'verifyEngagementScope', 'compliance-engagement')(readFlagFile(flags.manifest, '--manifest', io.baseDir, true).data, readFlagFile(flags.pubkey || flags.key, '--pubkey', io.baseDir, false).data, { nowIso: flags.now });
    if (isReady) {
      const ev = readFlagFile(flags.readiness, '--readiness', io.baseDir, true).data;
      failIf(!isPlainObject(ev), '--readiness JSON must be an object');
      const dossier = getFn(mod, 'buildComplianceReadinessDossier', 'compliance-engagement')(ev, { verifiedScope: flags.manifest ? verifyScope() : undefined, generatedAt: flags.now });
      return emitReport('roe', flags, io, mod, 'compliance-engagement', 'renderComplianceReadinessMarkdown', dossier, dossier && dossier.overallStatus);
    }
    const ver = verifyScope();
    let [result, verdict, exitCode] = [ver, ver && ver.ok ? 'VERIFIED' : (ver && ver.status === 'NOT CHECKED' ? 'NOT CHECKED' : 'BLOCKED'), ver && ver.ok ? 0 : (ver && ver.status === 'NOT CHECKED' ? 2 : 1)];
    if (ver && ver.ok && (flags.target || flags.mode)) {
      failIf(!flags.target || !flags.mode, 'roe target check requires both --target and --mode');
      const auth = getFn(mod, 'isTargetAuthorized', 'compliance-engagement')(ver, flags.target, flags.mode, flags.now);
      result = { ...ver, authorization: auth };
      if (!auth.authorized) { verdict = 'BLOCKED'; exitCode = 1; }
    }
    writeOptJson(flags.out, '--out', result, io.baseDir);
    return makeOutcome('roe', verdict, exitCode, result, Boolean(flags.json));
  },
  correlate: (mod, { flags }, io) => {
    const sarifList = Array.isArray(flags.sarif) ? flags.sarif : [];
    failIf(!sarifList.length && !flags.findings && !flags.manual && !flags.posture, 'correlate requires --sarif <file> or --findings <json>');
    const sources = {};
    if (sarifList.length) sources.externalSarifDocs = sarifList.map((f) => { const l = readFlagFile(f, '--sarif', io.baseDir, true); return { sourceLabel: path.basename(l.path), doc: l.data }; });
    if (flags.findings) mergeCorrelateFindings(sources, readFlagFile(flags.findings, '--findings', io.baseDir, true).data);
    if (flags.manual) sources.manualFindings = readFlagFile(flags.manual, '--manual', io.baseDir, true).data;
    if (flags.posture) { const p = readFlagFile(flags.posture, '--posture', io.baseDir, true).data; sources.postureFindings = Array.isArray(p) ? p : (isPlainObject(p) && Array.isArray(p.findings) ? p.findings : p); }
    const dossier = getFn(mod, 'correlateComplianceFindings', 'compliance-correlator')(sources, { subject: flags.subject, generatedAt: flags.now });
    return emitReport('correlate', flags, io, mod, 'compliance-correlator', 'renderCorrelatedMarkdown', dossier, dossier && dossier.verdict);
  },
};

function runPostureCliCommand(command, argv = [], io = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const wantsJson = args.includes('--json');
  const def = POSTURE_DEF_MAP.get(command);
  if (!def) return makeFail(String(command || ''), `Unknown posture subcommand: ${command}`, wantsJson);
  if (args.includes('--help') || args.includes('-h')) return { ok: true, subcommand: command, verdict: 'PASSED', exitCode: 0, result: null, stdout: formatPostureHelp(command), stderr: '' };
  const parsed = parseSubcommandArgs(args, def);
  if (!parsed.ok) return makeFail(command, parsed.error, wantsJson);
  const loaded = loadEngineSafe(def.module, io);
  if (!loaded.ok) return makeFail(command, loaded.error, Boolean(parsed.flags.json));
  try { return HANDLERS[command](loaded.mod, parsed, io || {}); }
  catch (err) { return makeFail(command, err && err.isCliFail ? err.message : `${command} failed: ${err.message}`, Boolean(parsed.flags.json)); }
}

module.exports = { POSTURE_CLI_COMMANDS, POSTURE_SUBCOMMAND_DEFS, formatPostureHelp, runPostureCliCommand };
