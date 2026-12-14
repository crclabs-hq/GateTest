'use strict';

/**
 * Unified Zero-Egress Sovereign Subcommand Router (`sovereign-cli-commands.js`).
 * Dispatches offline CLI subcommands to GateTest's deterministic core engines
 * with fail-closed validation (`NOT CHECKED`, exit code 2), path-traversal
 * guards, zero-TOCTOU file I/O (`O_NOFOLLOW` + `fstatSync`), and vendor-neutral output.
 */

const fs = require('node:fs');
const path = require('node:path');
const { hasStaticCoreLoader, loadStaticCore } = require('./sovereign-engine-loaders');

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const defCmd = (name, module, summary, usage, valueFlags, boolFlags = ['json']) => Object.freeze({
  name, module, summary, usage, valueFlags: Object.freeze(valueFlags), boolFlags: Object.freeze(boolFlags),
});

const SUBCOMMAND_DEFS = Object.freeze([
  defCmd('wp-diff', 'wp-diff-auditor', 'Audit a WordPress plugin update diff (prev vs next) for supply-chain risks', 'wp-diff --prev <dir> --next <dir> [--strict] [--json]', ['prev', 'next'], ['strict', 'json']),
  defCmd('go-scan', 'go-ast-prover', 'Run deterministic Go AST security analysis on a target directory', 'go-scan <dir> [--json]', ['dir']),
  defCmd('license-graph', 'license-graph', 'Analyze transitive dependency licenses and optionally emit a CycloneDX BOM', 'license-graph <dir> [--bom-out <file>] [--json]', ['dir', 'bom-out']),
  defCmd('baseline', 'baseline-suppression', 'Create, verify, or apply signed finding suppression baselines', 'baseline <create|verify|apply> [--findings <file>] [--baseline <file>] [--key <pem>] [--out <file>] [--reason <text>] [--expires <iso>] [--json]', ['findings', 'baseline', 'key', 'out', 'reason', 'expires']),
  defCmd('policy', 'policy-engine', 'Validate, monotonically merge, or evaluate enterprise security policies', 'policy <validate|merge|eval> [--policy <file>] [--override <file>] [--evidence <file>] [--out <file>] [--json]', ['policy', 'override', 'evidence', 'out']),
  defCmd('bundle', 'sovereign-audit-bundle', 'Package or cryptographically verify a sovereign audit evidence bundle', 'bundle <package|verify> [--out <dir>] [--bundle <dir>] [--evidence <file>] [--key <pem>] [--json]', ['out', 'bundle', 'evidence', 'key']),
  defCmd('mcp-pin', 'mcp-schema-pin', 'Lock, verify, or audit MCP tool schemas and server configurations', 'mcp-pin <lock|verify|audit> [--tools <file>] [--lockfile <file>] [--config <file>] [--source <file>] [--out <file>] [--json]', ['tools', 'lockfile', 'config', 'source', 'out']),
  defCmd('vex', 'vex-reachability', 'Evaluate advisory reachability and optionally emit a CycloneDX VEX document', 'vex analyze <dir> --advisories <file> [--vex-out <file>] [--json]', ['dir', 'advisories', 'vex-out']),
  defCmd('ai-inventory', 'ai-inventory-ast', 'Inventory AI dependencies, model weights, and emit an extended AIBOM', 'ai-inventory <dir> [--aibom-out <file>] [--json]', ['dir', 'aibom-out']),
]);

const SUBCOMMAND_MAP = new Map(SUBCOMMAND_DEFS.map((d) => [d.name, d]));
const ALLOWED_ENGINES = new Set(SUBCOMMAND_DEFS.map((d) => d.module));

function listSovereignSubcommands() {
  return SUBCOMMAND_DEFS.map(({ name, module, summary, usage }) => ({ name, module, summary, usage }));
}

function formatSubcommandHelp(target) {
  if (target && SUBCOMMAND_MAP.has(target)) {
    const def = SUBCOMMAND_MAP.get(target);
    return `GateTest Sovereign Subcommand: ${def.name}\n\nSummary:\n  ${def.summary}\n\nUsage:\n  gatetest ${def.usage}\n`;
  }
  const lines = [
    'GateTest Sovereign CLI — Zero-Egress Offline Verification Subcommands', '',
    'Usage:', '  gatetest <subcommand> [options]', '', 'Subcommands:',
  ];
  for (const d of SUBCOMMAND_DEFS) {
    lines.push(`  ${d.name.padEnd(15)} ${d.summary}`);
    lines.push(`                  Usage: ${d.usage}`);
  }
  lines.push('', 'Exit codes:',
    '  0  Clean / Verified / Advisory (unless --strict)',
    '  1  Blocked / Tampered / Policy violation',
    '  2  NOT CHECKED (missing engine, invalid args, or unreadable input)');
  return `${lines.join('\n')}\n`;
}

function makeFail(subcommand, error, asJson) {
  const payload = { ok: false, subcommand: subcommand || '', verdict: 'NOT CHECKED', exitCode: 2, error };
  return { ...payload, stdout: asJson ? `${JSON.stringify(payload, null, 2)}\n` : '', stderr: `${error}\n` };
}

function makeOutcome(subcommand, verdict, exitCode, result, asJson, summaryLine) {
  const ok = exitCode === 0;
  const payload = { ok, subcommand, verdict, exitCode, result };
  const stdout = asJson
    ? `${JSON.stringify(payload, null, 2)}\n`
    : `${summaryLine || `[${subcommand}] verdict=${verdict} exit=${exitCode}`}\n`;
  return { ok, subcommand, verdict, exitCode, result, stdout, stderr: exitCode === 2 ? `${summaryLine || 'NOT CHECKED'}\n` : '' };
}

function validatePathArg(rawPath, label, baseDir) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return { ok: false, error: `Missing required path for ${label}` };
  if (/[\0\r\n]/.test(rawPath)) return { ok: false, error: `Unsafe control character in ${label} path` };
  if (rawPath.split(/[\\/]/).includes('..')) return { ok: false, error: `Path traversal segment ".." rejected in ${label}: ${rawPath}` };
  const resolved = path.resolve(baseDir || process.cwd(), rawPath);
  if (baseDir) {
    const rel = path.relative(path.resolve(baseDir), resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: `Path escapes base directory for ${label}: ${rawPath}` };
  }
  return { ok: true, resolved };
}

function readRegularFileSafe(filePath, label, maxBytes = MAX_INPUT_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, error: `${label} is not a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, error: `${label} exceeds ${maxBytes} byte limit` };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, error: `Failed to read ${label} (${err.code || 'ERR_READ'}): ${err.message}` };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

function writeRegularFileSafe(filePath, content, label) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o600);
    if (!fs.fstatSync(fd).isFile()) return { ok: false, error: `${label} output target is not a regular file` };
    fs.writeFileSync(fd, content, 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Failed to write ${label} (${err.code || 'ERR_WRITE'}): ${err.message}` };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

function readFlagFile(raw, label, baseDir, parseJson) {
  const p = validatePathArg(raw, label, baseDir);
  if (!p.ok) return p;
  const r = readRegularFileSafe(p.resolved, label);
  if (!r.ok) return r;
  if (!parseJson) return { ok: true, path: p.resolved, data: r.content };
  try { return { ok: true, path: p.resolved, data: JSON.parse(r.content) }; }
  catch (err) { return { ok: false, error: `Invalid JSON in ${label}: ${err.message}` }; }
}

function writeOptJson(raw, label, data, baseDir) {
  if (!raw) return { ok: true };
  const p = validatePathArg(raw, label, baseDir);
  return p.ok ? writeRegularFileSafe(p.resolved, `${JSON.stringify(data, null, 2)}\n`, label) : p;
}

function extractList(data, key, label) {
  const list = Array.isArray(data) ? data : (data && data[key]);
  return Array.isArray(list) ? { ok: true, list } : { ok: false, error: `${label} JSON must be an array or { ${key}: [] }` };
}

function parseSubcommandArgs(rawArgs, def) {
  const valueSet = new Set(def.valueFlags);
  const boolSet = new Set(def.boolFlags);
  const flags = {};
  const positional = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const tok = rawArgs[i];
    if (typeof tok !== 'string') return { ok: false, error: 'Arguments must be strings' };
    if (tok === '--') { positional.push(...rawArgs.slice(i + 1)); break; }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const key = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const inline = eq >= 0 ? tok.slice(eq + 1) : null;
      if (boolSet.has(key)) {
        if (inline !== null) return { ok: false, error: `Flag --${key} does not accept a value` };
        flags[key] = true;
      } else if (valueSet.has(key)) {
        const val = inline !== null ? inline : rawArgs[i + 1];
        if (inline === null) i += 1;
        if (typeof val !== 'string' || val === '' || (inline === null && val.startsWith('--'))) {
          return { ok: false, error: `Missing value for --${key}` };
        }
        flags[key] = val;
      } else {
        return { ok: false, error: `Unknown option: --${key}` };
      }
    } else if (tok.startsWith('-') && tok.length > 1) {
      return { ok: false, error: `Unknown option: ${tok}` };
    } else {
      positional.push(tok);
    }
  }
  return { ok: true, flags, positional };
}

function loadEngineSafe(moduleName, opts) {
  if (!ALLOWED_ENGINES.has(moduleName)) return { ok: false, error: `Disallowed engine module: ${moduleName}` };
  if (opts && typeof opts.loader === 'function') {
    try {
      const injected = opts.loader(moduleName);
      return injected && typeof injected === 'object'
        ? { ok: true, mod: injected }
        : { ok: false, error: `Sovereign engine "${moduleName}" is not available` };
    } catch (err) {
      return { ok: false, error: `Failed to load sovereign engine "${moduleName}": ${err.message}` };
    }
  }
  const modPath = path.join(__dirname, `${moduleName}.js`);
  try {
    return { ok: true, mod: hasStaticCoreLoader(moduleName) ? loadStaticCore(moduleName) : require(modPath) };
  } catch (err) {
    const msg = err && err.code === 'MODULE_NOT_FOUND'
      ? `Sovereign engine "${moduleName}" is not installed in this build`
      : `Failed to initialize sovereign engine "${moduleName}": ${err.message}`;
    return { ok: false, error: msg };
  }
}

function requireFn(mod, fnName, moduleName) {
  return mod && typeof mod[fnName] === 'function'
    ? { ok: true, fn: mod[fnName] }
    : { ok: false, error: `Engine "${moduleName}" is missing expected export "${fnName}"` };
}

function classifyGenericReport(res, strict = false) {
  if (!res || typeof res !== 'object') return { verdict: 'NOT CHECKED', exitCode: 2 };
  const raw = typeof res.verdict === 'string' ? res.verdict.toUpperCase() : '';
  if (raw === 'NOT CHECKED' || raw === 'NOT_CHECKED') return { verdict: 'NOT CHECKED', exitCode: 2 };
  if (raw === 'BLOCKED' || raw === 'TAMPERED' || raw === 'FAILED' || res.ok === false) return { verdict: raw || 'BLOCKED', exitCode: 1 };
  if (raw === 'REVIEW_REQUIRED' || raw === 'ADVISORY') return { verdict: raw, exitCode: strict ? 1 : 0 };
  if (raw === 'VERIFIED' || raw === 'SAFE_TO_UPDATE' || raw === 'PASSED') return { verdict: raw, exitCode: 0 };
  if (Array.isArray(res.findings) && res.findings.some((f) => f && (f.severity === 'error' || f.risk === 'BLOCKED'))) {
    return { verdict: 'BLOCKED', exitCode: 1 };
  }
  return { verdict: 'PASSED', exitCode: 0 };
}

function outcomeFromReport(sub, res, asJson, strict = false, summaryLine) {
  const { verdict, exitCode } = classifyGenericReport(res, strict);
  return makeOutcome(sub, verdict, exitCode, res, asJson, summaryLine);
}

function handleWpDiff(mod, { flags }, opts) {
  const asJson = Boolean(flags.json);
  const fnRes = requireFn(mod, 'auditWordPressPluginDiff', 'wp-diff-auditor');
  if (!fnRes.ok) return makeFail('wp-diff', fnRes.error, asJson);
  const prev = validatePathArg(flags.prev, '--prev', opts.baseDir);
  if (!prev.ok) return makeFail('wp-diff', prev.error, asJson);
  const next = validatePathArg(flags.next, '--next', opts.baseDir);
  if (!next.ok) return makeFail('wp-diff', next.error, asJson);

  const report = fnRes.fn(prev.resolved, next.resolved);
  if (!report || report.verdict === 'NOT_CHECKED' || report.verdict === 'NOT CHECKED') {
    return makeOutcome('wp-diff', 'NOT CHECKED', 2, report, asJson, `[wp-diff] NOT CHECKED: ${(report && report.reason) || 'unreadable input'}`);
  }
  const count = Array.isArray(report.findings) ? report.findings.length : 0;
  return outcomeFromReport('wp-diff', report, asJson, Boolean(flags.strict), `[wp-diff] ${report.verdict} (${count} finding(s))`);
}

function handleDirEngine(sub, modName, fnName, bomOpt, bomFn, mod, { flags, positional }, opts) {
  const asJson = Boolean(flags.json);
  const fnRes = requireFn(mod, fnName, modName);
  if (!fnRes.ok) return makeFail(sub, fnRes.error, asJson);
  const dir = validatePathArg(flags.dir || positional[0], '<dir>', opts.baseDir);
  if (!dir.ok) return makeFail(sub, dir.error, asJson);

  const report = fnRes.fn(dir.resolved);
  if (bomOpt && flags[bomOpt]) {
    const builder = requireFn(mod, bomFn, modName);
    if (!builder.ok) return makeFail(sub, builder.error, asJson);
    const w = writeOptJson(flags[bomOpt], `--${bomOpt}`, builder.fn(report), opts.baseDir);
    if (!w.ok) return makeFail(sub, w.error, asJson);
  }
  return outcomeFromReport(sub, report, asJson);
}

function handleBaseline(mod, { flags, positional }, opts) {
  const asJson = Boolean(flags.json);
  const action = positional[0];
  if (!['create', 'verify', 'apply'].includes(action)) return makeFail('baseline', 'baseline requires action: create | verify | apply', asJson);
  const keyRes = flags.key ? readFlagFile(flags.key, '--key', opts.baseDir, false) : { ok: true, data: null };
  if (!keyRes.ok) return makeFail('baseline', keyRes.error, asJson);

  if (action === 'create') {
    const f = readFlagFile(flags.findings, '--findings', opts.baseDir, true);
    if (!f.ok) return makeFail('baseline', f.error, asJson);
    const list = extractList(f.data, 'findings', '--findings');
    if (!list.ok) return makeFail('baseline', list.error, asJson);
    const fnRes = requireFn(mod, 'createBaselineManifest', 'baseline-suppression');
    if (!fnRes.ok) return makeFail('baseline', fnRes.error, asJson);
    let out = fnRes.fn(list.list, { reason: flags.reason, expiresAt: flags.expires });
    if (keyRes.data) {
      const signFn = requireFn(mod, 'signBaselineManifest', 'baseline-suppression');
      if (!signFn.ok) return makeFail('baseline', signFn.error, asJson);
      out = signFn.fn(out, keyRes.data);
    }
    const w = writeOptJson(flags.out, '--out', out, opts.baseDir);
    return w.ok ? makeOutcome('baseline', 'PASSED', 0, out, asJson) : makeFail('baseline', w.error, asJson);
  }

  const b = readFlagFile(flags.baseline, '--baseline', opts.baseDir, true);
  if (!b.ok) return makeFail('baseline', b.error, asJson);
  if (action === 'verify') {
    if (!keyRes.data) return makeFail('baseline', 'baseline verify requires --key <pem>', asJson);
    const fnRes = requireFn(mod, 'verifyBaselineSignature', 'baseline-suppression');
    if (!fnRes.ok) return makeFail('baseline', fnRes.error, asJson);
    const ver = fnRes.fn(b.data, keyRes.data);
    return makeOutcome('baseline', ver && ver.ok ? 'VERIFIED' : 'BLOCKED', ver && ver.ok ? 0 : 1, ver, asJson);
  }
  const f = readFlagFile(flags.findings, '--findings', opts.baseDir, true);
  if (!f.ok) return makeFail('baseline', f.error, asJson);
  const list = extractList(f.data, 'findings', '--findings');
  if (!list.ok) return makeFail('baseline', list.error, asJson);
  const fnRes = requireFn(mod, 'applyBaselineSuppressions', 'baseline-suppression');
  if (!fnRes.ok) return makeFail('baseline', fnRes.error, asJson);
  return outcomeFromReport('baseline', fnRes.fn(list.list, b.data, keyRes.data ? { publicKeyPem: keyRes.data } : {}), asJson);
}

function handlePolicy(mod, { flags, positional }, opts) {
  const asJson = Boolean(flags.json);
  const action = positional[0];
  if (!['validate', 'merge', 'eval'].includes(action)) return makeFail('policy', 'policy requires action: validate | merge | eval', asJson);
  const p = readFlagFile(flags.policy, '--policy', opts.baseDir, true);
  if (!p.ok) return makeFail('policy', p.error, asJson);

  if (action === 'validate') {
    const fnRes = requireFn(mod, 'validateOrgPolicy', 'policy-engine');
    if (!fnRes.ok) return makeFail('policy', fnRes.error, asJson);
    const res = fnRes.fn(p.data);
    const ok = Boolean(res && res.valid);
    return makeOutcome('policy', ok ? 'PASSED' : 'BLOCKED', ok ? 0 : 1, res, asJson);
  }
  if (action === 'merge') {
    const o = readFlagFile(flags.override, '--override', opts.baseDir, true);
    if (!o.ok) return makeFail('policy', o.error, asJson);
    const fnRes = requireFn(mod, 'mergePoliciesMonotonic', 'policy-engine');
    if (!fnRes.ok) return makeFail('policy', fnRes.error, asJson);
    const res = fnRes.fn(p.data, o.data);
    if (flags.out && res && res.effectivePolicy) {
      const w = writeOptJson(flags.out, '--out', res.effectivePolicy, opts.baseDir);
      if (!w.ok) return makeFail('policy', w.error, asJson);
    }
    const blocked = !res || res.ok === false || (Array.isArray(res.weakeningViolations) && res.weakeningViolations.length > 0);
    return makeOutcome('policy', blocked ? 'BLOCKED' : 'PASSED', blocked ? 1 : 0, res, asJson);
  }
  const ev = readFlagFile(flags.evidence, '--evidence', opts.baseDir, true);
  if (!ev.ok) return makeFail('policy', ev.error, asJson);
  const fnRes = requireFn(mod, 'evaluateScanAgainstPolicy', 'policy-engine');
  if (!fnRes.ok) return makeFail('policy', fnRes.error, asJson);
  return outcomeFromReport('policy', fnRes.fn(ev.data, p.data), asJson);
}

function handleBundle(mod, { flags, positional }, opts) {
  const asJson = Boolean(flags.json);
  const action = positional[0];
  if (!['package', 'verify'].includes(action)) return makeFail('bundle', 'bundle requires action: package | verify', asJson);
  const keyRes = flags.key ? readFlagFile(flags.key, '--key', opts.baseDir, false) : { ok: true, data: null };
  if (!keyRes.ok) return makeFail('bundle', keyRes.error, asJson);

  if (action === 'package') {
    const out = validatePathArg(flags.out, '--out', opts.baseDir);
    if (!out.ok) return makeFail('bundle', out.error, asJson);
    const ev = readFlagFile(flags.evidence, '--evidence', opts.baseDir, true);
    if (!ev.ok) return makeFail('bundle', ev.error, asJson);
    const fnRes = requireFn(mod, 'packageAuditEvidenceBundle', 'sovereign-audit-bundle');
    if (!fnRes.ok) return makeFail('bundle', fnRes.error, asJson);
    return outcomeFromReport('bundle', fnRes.fn(out.resolved, ev.data, keyRes.data ? { privateKeyPem: keyRes.data } : {}), asJson);
  }
  const b = validatePathArg(flags.bundle || positional[1], '--bundle', opts.baseDir);
  if (!b.ok) return makeFail('bundle', b.error, asJson);
  const fnRes = requireFn(mod, 'verifyAuditEvidenceBundle', 'sovereign-audit-bundle');
  if (!fnRes.ok) return makeFail('bundle', fnRes.error, asJson);
  return outcomeFromReport('bundle', fnRes.fn(b.resolved, keyRes.data), asJson);
}

function handleMcpPin(mod, { flags, positional }, opts) {
  const asJson = Boolean(flags.json);
  const action = positional[0];
  if (!['lock', 'verify', 'audit'].includes(action)) return makeFail('mcp-pin', 'mcp-pin requires action: lock | verify | audit', asJson);

  if (action === 'lock' || action === 'verify') {
    const t = readFlagFile(flags.tools, '--tools', opts.baseDir, true);
    if (!t.ok) return makeFail('mcp-pin', t.error, asJson);
    const list = extractList(t.data, 'tools', '--tools');
    if (!list.ok) return makeFail('mcp-pin', list.error, asJson);
    if (action === 'lock') {
      const fnRes = requireFn(mod, 'generateMcpLockfile', 'mcp-schema-pin');
      if (!fnRes.ok) return makeFail('mcp-pin', fnRes.error, asJson);
      const lock = fnRes.fn(list.list);
      const w = writeOptJson(flags.out, '--out', lock, opts.baseDir);
      return w.ok ? makeOutcome('mcp-pin', 'PASSED', 0, lock, asJson) : makeFail('mcp-pin', w.error, asJson);
    }
    const lf = readFlagFile(flags.lockfile, '--lockfile', opts.baseDir, true);
    if (!lf.ok) return makeFail('mcp-pin', lf.error, asJson);
    const fnRes = requireFn(mod, 'verifyMcpLockfile', 'mcp-schema-pin');
    if (!fnRes.ok) return makeFail('mcp-pin', fnRes.error, asJson);
    return outcomeFromReport('mcp-pin', fnRes.fn(list.list, lf.data), asJson);
  }
  const cfg = flags.config ? readFlagFile(flags.config, '--config', opts.baseDir, true) : { ok: true, data: {} };
  if (!cfg.ok) return makeFail('mcp-pin', cfg.error, asJson);
  const src = flags.source ? validatePathArg(flags.source, '--source', opts.baseDir) : null;
  if (src && !src.ok) return makeFail('mcp-pin', src.error, asJson);
  if (!flags.config && !src) return makeFail('mcp-pin', 'mcp-pin audit requires --config <file> or --source <file>', asJson);
  const fnRes = requireFn(mod, 'auditMcpServerConfig', 'mcp-schema-pin');
  if (!fnRes.ok) return makeFail('mcp-pin', fnRes.error, asJson);
  return outcomeFromReport('mcp-pin', fnRes.fn(cfg.data, src ? [src.resolved] : []), asJson);
}

function handleVex(mod, { flags, positional }, opts) {
  const asJson = Boolean(flags.json);
  if (positional[0] !== 'analyze') return makeFail('vex', 'vex requires action: analyze', asJson);
  const dir = validatePathArg(flags.dir || positional[1], '<dir>', opts.baseDir);
  if (!dir.ok) return makeFail('vex', dir.error, asJson);
  const adv = readFlagFile(flags.advisories, '--advisories', opts.baseDir, true);
  if (!adv.ok) return makeFail('vex', adv.error, asJson);
  const list = extractList(adv.data, 'advisories', '--advisories');
  if (!list.ok) return makeFail('vex', list.error, asJson);
  const fnRes = requireFn(mod, 'analyzeDirectoryReachability', 'vex-reachability');
  if (!fnRes.ok) return makeFail('vex', fnRes.error, asJson);
  const report = fnRes.fn(dir.resolved, list.list);
  if (flags['vex-out']) {
    const bomFn = requireFn(mod, 'buildCycloneDxVexBom', 'vex-reachability');
    if (!bomFn.ok) return makeFail('vex', bomFn.error, asJson);
    const w = writeOptJson(flags['vex-out'], '--vex-out', bomFn.fn(report), opts.baseDir);
    if (!w.ok) return makeFail('vex', w.error, asJson);
  }
  return outcomeFromReport('vex', report, asJson);
}

function runSovereignSubcommand(argv, opts = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const wantsJson = args.includes('--json');
  if (args.length === 0) return makeFail('', 'Missing subcommand. Run "help" to list available sovereign subcommands.', wantsJson);
  const sub = args[0];
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    const target = typeof args[1] === 'string' && !args[1].startsWith('-') ? args[1] : null;
    if (target && !SUBCOMMAND_MAP.has(target)) return makeFail('help', `Unknown sovereign subcommand: ${target}`, wantsJson);
    return { ok: true, subcommand: 'help', verdict: 'PASSED', exitCode: 0, stdout: formatSubcommandHelp(target), stderr: '' };
  }
  const def = SUBCOMMAND_MAP.get(sub);
  if (!def) return makeFail(String(sub), `Unknown sovereign subcommand: ${sub}`, wantsJson);
  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    return { ok: true, subcommand: sub, verdict: 'PASSED', exitCode: 0, stdout: formatSubcommandHelp(sub), stderr: '' };
  }
  const parsed = parseSubcommandArgs(rest, def);
  if (!parsed.ok) return makeFail(sub, parsed.error, wantsJson);
  const loaded = loadEngineSafe(def.module, opts);
  if (!loaded.ok) return makeFail(sub, loaded.error, Boolean(parsed.flags.json));

  switch (sub) {
    case 'wp-diff': return handleWpDiff(loaded.mod, parsed, opts);
    case 'go-scan': return handleDirEngine('go-scan', 'go-ast-prover', 'analyzeGoDirectory', null, null, loaded.mod, parsed, opts);
    case 'license-graph': return handleDirEngine('license-graph', 'license-graph', 'analyzeLicenseGraph', 'bom-out', 'buildLicenseCycloneDxBom', loaded.mod, parsed, opts);
    case 'baseline': return handleBaseline(loaded.mod, parsed, opts);
    case 'policy': return handlePolicy(loaded.mod, parsed, opts);
    case 'bundle': return handleBundle(loaded.mod, parsed, opts);
    case 'mcp-pin': return handleMcpPin(loaded.mod, parsed, opts);
    case 'vex': return handleVex(loaded.mod, parsed, opts);
    case 'ai-inventory': return handleDirEngine('ai-inventory', 'ai-inventory-ast', 'inventoryAiDirectory', 'aibom-out', 'buildExtendedAibom', loaded.mod, parsed, opts);
    default: return makeFail(sub, `Unsupported sovereign subcommand: ${sub}`, Boolean(parsed.flags.json));
  }
}

module.exports = { runSovereignSubcommand, listSovereignSubcommands, formatSubcommandHelp };
