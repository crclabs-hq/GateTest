'use strict';

/**
 * Unified Zero-Egress Sovereign Compliance & SecOps CLI Router (`sovereign-compliance-cli.js`).
 * Exposes Wave 16-20 deterministic engines with fail-closed validation (`NOT CHECKED`, exit 2),
 * path-traversal refusal, zero-TOCTOU file I/O (`O_NOFOLLOW` + `fstatSync`), and vendor-neutral copy.
 */

const fs = require('node:fs');
const path = require('node:path');
const { hasStaticCoreLoader, loadStaticCore } = require('./sovereign-engine-loaders');
const {
  POSTURE_CLI_COMMANDS,
  POSTURE_SUBCOMMAND_DEFS,
  formatPostureHelp,
  runPostureCliCommand,
} = require('./sovereign-posture-cli');

const POSTURE_CMD_SET = new Set(POSTURE_CLI_COMMANDS);

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const SCORECARD_FORMATS = new Set(['json', 'md', 'html']);
const SIEM_FORMATS = new Set(['ocsf', 'cef', 'leef', 'splunk', 'splunk-hec']);
const PR_PLATFORMS = new Set(['github', 'gitlab', 'forgejo', 'bitbucket', 'azure']);
const FS_NOT_CHECKED_CODES = new Set(['ELOOP', 'ENOENT', 'EINVAL', 'EACCES', 'EEXIST', 'ENOTDIR', 'EISDIR']);

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const parseCsv = (raw) => (typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter(Boolean) : []);
const defCmd = (name, module, summary, usage, valueFlags, boolFlags = ['json']) => Object.freeze({
  name, module, summary, usage, valueFlags: Object.freeze(valueFlags), boolFlags: Object.freeze(boolFlags),
});

const SUBCOMMAND_DEFS = Object.freeze([
  defCmd('cra-annex', 'cra-annex-builder', 'Build, sign, or verify EU CRA Annex I & VII technical documentation',
    'cra-annex <build|sign|verify> [--evidence <json>] [--annex <json>] [--envelope <json>] [--input <json>] [--key <pem>] [--product-name <name>] [--product-version <ver>] [--repo <name>] [--commit <sha>] [--subject <str>] [--require-verdict <v>] [--sbom-sha256 <hex>] [--md-out <file>] [--out <file>] [--strict] [--json]',
    ['evidence', 'annex', 'envelope', 'input', 'key', 'product-name', 'product-version', 'repo', 'commit', 'subject', 'require-verdict', 'sbom-sha256', 'md-out', 'out'], ['strict', 'json']),
  defCmd('ai-act', 'eu-ai-act-conformity', 'Evaluate, sign, or verify EU AI Act conformity and human-oversight dossiers',
    'ai-act <evaluate|sign|verify> [--input <json>] [--evidence <json>] [--dossier <json>] [--envelope <json>] [--key <pem>] [--risk-tier <tier>] [--repo <name>] [--commit <sha>] [--require-verdict <v>] [--md-out <file>] [--out <file>] [--strict] [--json]',
    ['input', 'evidence', 'dossier', 'envelope', 'key', 'risk-tier', 'repo', 'commit', 'require-verdict', 'md-out', 'out'], ['strict', 'json']),
  defCmd('mcp-supply-chain', 'mcp-supply-chain-auditor', 'Audit MCP servers, tool lockfiles, and IDE extensions (VSIX) offline',
    'mcp-supply-chain audit <dir> [--allowed-publishers <csv>] [--md-out <file>] [--out <file>] [--strict] [--json]',
    ['dir', 'allowed-publishers', 'md-out', 'out'], ['strict', 'json']),
  defCmd('scorecard', 'executive-scorecard', 'Build and render offline multi-repo fleet executive risk scorecards',
    'scorecard build --input <json> [--format md|html|json] [--out <file>] [--fleet-name <name>] [--org <name>] [--strict] [--json]',
    ['input', 'format', 'out', 'fleet-name', 'org'], ['strict', 'json']),
  defCmd('sarif-diff', 'sarif-diff', 'Compute deterministic SARIF 2.1.0 differential regression and burndown ratchets',
    'sarif-diff --baseline <sarif> --current <sarif> [--out <file>] [--md-out <file>] [--fail-on-warning] [--strict] [--json]',
    ['baseline', 'current', 'out', 'md-out'], ['fail-on-warning', 'strict', 'json']),
  defCmd('siem-export', 'siem-exporter', 'Export scan reports offline to OCSF v1.3.0, CEF 0, LEEF 2.0, or Splunk HEC NDJSON',
    'siem-export --input <json> --format <ocsf|cef|leef|splunk> [--out <file>] [--repo <name>] [--commit <sha>] [--host <name>] [--index <name>] [--json]',
    ['input', 'format', 'out', 'repo', 'commit', 'host', 'index'], ['json']),
  defCmd('pr-comment', 'pr-comment-renderer', 'Render deterministic cross-VCS PR gate comments and inline annotations offline',
    'pr-comment --input <json> [--platform github|gitlab|forgejo|bitbucket] [--out <file>] [--repo <name>] [--commit <sha>] [--strict] [--json]',
    ['input', 'platform', 'out', 'repo', 'commit'], ['strict', 'json']),
  defCmd('ledger', 'attestation-ledger', 'Initialize, append DSSE attestations to, or verify an offline hash-chained ledger',
    'ledger <init|append|verify> --ledger <file> [--envelope <json>] [--key <pem>] [--pub-key <pem>] [--key-id <id>] [--repo <name>] [--commit <sha>] [--timestamp <iso>] [--json]',
    ['ledger', 'envelope', 'key', 'pub-key', 'key-id', 'repo', 'commit', 'timestamp'], ['json']),
  defCmd('license', 'appliance-license', 'Issue or verify offline Ed25519 DSSE appliance licenses and pack entitlements',
    'license <issue|verify> [--payload <json>] [--license <json>] [--input <json>] [--key <pem>] [--key-id <id>] [--pack <id>] [--now <iso>] [--revoked-keys <csv>] [--out <file>] [--strict] [--json]',
    ['payload', 'license', 'input', 'key', 'key-id', 'pack', 'now', 'revoked-keys', 'out'], ['strict', 'json']),
]);

const SUBCOMMAND_MAP = new Map(SUBCOMMAND_DEFS.map((d) => [d.name, d]));
const ALLOWED_ENGINES = new Set(SUBCOMMAND_DEFS.map((d) => d.module));

class CliFail extends Error {
  constructor(msg) { super(msg); this.isCliFail = true; }
}

const must = (res) => { if (!res.ok) throw new CliFail(res.error); return res; };
const failIf = (cond, msg) => { if (cond) throw new CliFail(msg); };

function listComplianceSubcommands() {
  return [...SUBCOMMAND_DEFS, ...POSTURE_SUBCOMMAND_DEFS].map(({ name, module, summary, usage }) => ({ name, module, summary, usage }));
}

function formatComplianceHelp(target) {
  if (target && POSTURE_CMD_SET.has(target)) return formatPostureHelp(target);
  if (target && SUBCOMMAND_MAP.has(target)) {
    const def = SUBCOMMAND_MAP.get(target);
    return `GateTest Sovereign Compliance Subcommand: ${def.name}\n\nSummary:\n  ${def.summary}\n\nUsage:\n  gatetest ${def.usage}\n`;
  }
  const lines = [
    'GateTest Sovereign Compliance & SecOps CLI — Zero-Egress Offline Subcommands', '',
    'Usage:', '  gatetest <subcommand> [options]', '', 'Subcommands:',
  ];
  for (const d of [...SUBCOMMAND_DEFS, ...POSTURE_SUBCOMMAND_DEFS]) {
    lines.push(`  ${d.name.padEnd(18)} ${d.summary}`, `                     Usage: ${d.usage}`);
  }
  lines.push('', 'Exit codes:',
    '  0  PASSED / Verified / Clean (or ADVISORY unless --strict)',
    '  1  BLOCKED / Tampered / Regression / Policy failure',
    '  2  NOT CHECKED (invalid args, path traversal, symlink, or unreadable input)');
  return `${lines.join('\n')}\n`;
}

function makeFail(subcommand, error, asJson) {
  const payload = { ok: false, subcommand: subcommand || '', verdict: 'NOT CHECKED', exitCode: 2, result: null, error };
  return { ...payload, stdout: asJson ? `${JSON.stringify(payload, null, 2)}\n` : '', stderr: `${error}\n` };
}

function makeOutcome(subcommand, verdict, exitCode, result, asJson, plainStdout) {
  const ok = exitCode === 0;
  const payload = { ok, subcommand, verdict, exitCode, result };
  const text = plainStdout !== undefined && plainStdout !== null ? plainStdout : `[${subcommand}] verdict=${verdict} exit=${exitCode}\n`;
  const stdout = asJson ? `${JSON.stringify(payload, null, 2)}\n` : (text.endsWith('\n') ? text : `${text}\n`);
  return { ok, subcommand, verdict, exitCode, result, stdout, stderr: exitCode === 2 ? `[${subcommand}] NOT CHECKED\n` : '' };
}

function exitForFourState(rawVerdict, strict = false) {
  const v = typeof rawVerdict === 'string' ? rawVerdict.toUpperCase().trim().replace(/_/g, ' ') : '';
  if (v === 'PASSED' || v === 'VERIFIED') return { verdict: v, exitCode: 0 };
  if (v === 'ADVISORY') return { verdict: 'ADVISORY', exitCode: strict ? 1 : 0 };
  if (v === 'BLOCKED' || v === 'TAMPERED' || v === 'FAILED') return { verdict: v, exitCode: 1 };
  return { verdict: 'NOT CHECKED', exitCode: 2 };
}

function validatePathArg(rawPath, label, baseDir) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return { ok: false, error: `Missing required path for ${label}` };
  if (rawPath.includes('\0') || rawPath.includes('\r') || rawPath.includes('\n')) return { ok: false, error: `Unsafe control character in ${label} path` };
  if (rawPath.split('/').includes('..') || rawPath.split('\\').includes('..')) return { ok: false, error: `Path traversal segment ".." rejected in ${label}: ${rawPath}` };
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
    const code = err && err.code ? err.code : 'ERR_READ';
    return { ok: false, error: code === 'ELOOP' ? `${label} symlink refused (O_NOFOLLOW)` : `Failed to read ${label} (${code}): ${err.message}` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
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
    const code = err && err.code ? err.code : 'ERR_WRITE';
    return { ok: false, error: code === 'ELOOP' ? `${label} output symlink refused (O_NOFOLLOW)` : `Failed to write ${label} (${code}): ${err.message}` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function validateDirNoFollow(dirPath, label) {
  let fd = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isDirectory()) return { ok: false, error: `${label} is not a directory: ${dirPath}` };
    return { ok: true };
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_DIR';
    return { ok: false, error: code === 'ELOOP' ? `${label} symlink directory refused (O_NOFOLLOW)` : `Failed to open ${label} (${code}): ${err.message}` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function readFlagFile(raw, label, baseDir, parseJson) {
  const p = must(validatePathArg(raw, label, baseDir));
  const r = must(readRegularFileSafe(p.resolved, label));
  if (!parseJson) return { path: p.resolved, data: r.content };
  try { return { path: p.resolved, data: JSON.parse(r.content) }; }
  catch (err) { throw new CliFail(`Invalid JSON in ${label}: ${err.message}`); }
}

function writeOptText(raw, label, text, baseDir) {
  if (!raw) return null;
  const p = must(validatePathArg(raw, label, baseDir));
  must(writeRegularFileSafe(p.resolved, text, label));
  return p.resolved;
}

const writeOptJson = (raw, label, data, baseDir) => writeOptText(raw, label, `${JSON.stringify(data, null, 2)}\n`, baseDir);

function getFn(mod, fnName, moduleName) {
  failIf(!mod || typeof mod[fnName] !== 'function', `Engine "${moduleName}" is missing expected export "${fnName}"`);
  return mod[fnName];
}

function writeReportOutputs(flags, mod, modName, mdFnName, report, baseDir) {
  if (flags['md-out']) writeOptText(flags['md-out'], '--md-out', getFn(mod, mdFnName, modName)(report), baseDir);
  writeOptJson(flags.out, '--out', report, baseDir);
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
        if (typeof val !== 'string' || val === '' || (inline === null && val.startsWith('--'))) return { ok: false, error: `Missing value for --${key}` };
        flags[key] = val;
      } else return { ok: false, error: `Unknown option: --${key}` };
    } else if (tok.startsWith('-') && tok.length > 1) return { ok: false, error: `Unknown option: ${tok}` };
    else positional.push(tok);
  }
  return { ok: true, flags, positional };
}

function loadEngineSafe(moduleName, opts) {
  if (!ALLOWED_ENGINES.has(moduleName)) return { ok: false, error: `Disallowed engine module: ${moduleName}` };
  if (opts && typeof opts.loader === 'function') {
    try {
      const injected = opts.loader(moduleName);
      return isPlainObject(injected) ? { ok: true, mod: injected } : { ok: false, error: `Engine "${moduleName}" is not available` };
    } catch (err) { return { ok: false, error: `Failed to load engine "${moduleName}": ${err.message}` }; }
  }
  try { return { ok: true, mod: hasStaticCoreLoader(moduleName) ? loadStaticCore(moduleName) : require(path.join(__dirname, `${moduleName}.js`)) }; }
  catch (err) { return { ok: false, error: `Failed to initialize compliance engine "${moduleName}": ${err.message}` }; }
}

function handleSignedDoc(spec, mod, { flags, positional }, opts) {
  const asJson = Boolean(flags.json);
  const action = positional[0];
  failIf(![spec.buildAction, 'sign', 'verify'].includes(action), `${spec.sub} requires action: ${spec.buildAction} | sign | verify`);
  if (action === spec.buildAction) {
    const inp = readFlagFile(flags[spec.buildFlag] || flags[spec.buildAlt], `--${spec.buildFlag}`, opts.baseDir, true);
    const optKey = spec.allowBuildKey && flags.key ? readFlagFile(flags.key, '--key', opts.baseDir, false).data : null;
    const doc = getFn(mod, spec.buildFn, spec.modName)(inp.data, spec.buildOpts(flags, optKey));
    writeReportOutputs(flags, mod, spec.modName, spec.mdFn, doc, opts.baseDir);
    const { verdict, exitCode } = exitForFourState(doc.verdict, Boolean(flags.strict));
    return makeOutcome(spec.sub, verdict, exitCode, doc, asJson);
  }
  const keyPem = readFlagFile(flags.key, '--key', opts.baseDir, false).data;
  if (action === 'sign') {
    const inp = readFlagFile(flags[spec.signFlag] || flags.input, `--${spec.signFlag}`, opts.baseDir, true);
    const env = getFn(mod, spec.signFn, spec.modName)(inp.data, keyPem, spec.signOpts(flags));
    writeOptJson(flags.out, '--out', env, opts.baseDir);
    return makeOutcome(spec.sub, 'PASSED', 0, env, asJson);
  }
  const env = readFlagFile(flags.envelope || flags.input, '--envelope', opts.baseDir, true);
  const ver = getFn(mod, spec.verifyFn, spec.modName)(env.data, keyPem, spec.verifyOpts(flags));
  if (ver && ver.ok) return makeOutcome(spec.sub, 'VERIFIED', 0, ver, asJson);
  const nc = ver && ver.status === 'not-checked';
  return makeOutcome(spec.sub, nc ? 'NOT CHECKED' : 'BLOCKED', nc ? 2 : 1, ver, asJson);
}

const CRA_SPEC = {
  sub: 'cra-annex', modName: 'cra-annex-builder', buildAction: 'build', buildFlag: 'evidence', buildAlt: 'input',
  signFlag: 'annex', buildFn: 'buildCraTechnicalAnnex', mdFn: 'renderCraAnnexMarkdown', signFn: 'signCraAnnex', verifyFn: 'verifyCraAnnex',
  buildOpts: (f) => ({ productName: f['product-name'], productVersion: f['product-version'], repo: f.repo, commitSha: f.commit }),
  signOpts: (f) => (f.subject ? { subject: f.subject } : {}),
  verifyOpts: (f) => ({ ...(f['require-verdict'] ? { requireVerdict: f['require-verdict'] } : {}), ...(f['sbom-sha256'] ? { sbomSha256: f['sbom-sha256'] } : {}) }),
};

const AI_ACT_SPEC = {
  sub: 'ai-act', modName: 'eu-ai-act-conformity', buildAction: 'evaluate', buildFlag: 'input', buildAlt: 'evidence',
  signFlag: 'dossier', allowBuildKey: true, buildFn: 'evaluateAiActReadiness', mdFn: 'renderAiActMarkdown', signFn: 'signAiActDossier', verifyFn: 'verifyAiActDossier',
  buildOpts: (f, key) => ({ riskTier: f['risk-tier'], repo: f.repo, commitSha: f.commit, ...(key ? { publicKeyPem: key } : {}) }),
  signOpts: (f) => ({ repo: f.repo, commitSha: f.commit }),
  verifyOpts: (f) => ({ ...(f['require-verdict'] ? { requireVerdict: f['require-verdict'] } : {}), ...(f.commit ? { commitSha: f.commit } : {}) }),
};

const HANDLERS = {
  'cra-annex': (mod, parsed, opts) => handleSignedDoc(CRA_SPEC, mod, parsed, opts),
  'ai-act': (mod, parsed, opts) => handleSignedDoc(AI_ACT_SPEC, mod, parsed, opts),

  'mcp-supply-chain': (mod, { flags, positional }, opts) => {
    failIf(positional[0] !== 'audit', 'mcp-supply-chain requires action: audit <dir>');
    const dir = must(validatePathArg(flags.dir || positional[1], '<dir>', opts.baseDir));
    must(validateDirNoFollow(dir.resolved, '<dir>'));
    const allowed = parseCsv(flags['allowed-publishers']).map((s) => s.toLowerCase());
    const report = getFn(mod, 'auditMcpAndIdeSupplyChain', 'mcp-supply-chain-auditor')(dir.resolved, allowed.length ? { allowedPublishers: allowed } : {});
    writeReportOutputs(flags, mod, 'mcp-supply-chain-auditor', 'renderMcpSupplyChainMarkdown', report, opts.baseDir);
    const { verdict, exitCode } = exitForFourState(report && report.verdict, Boolean(flags.strict));
    return makeOutcome('mcp-supply-chain', verdict, exitCode, report, Boolean(flags.json));
  },

  scorecard: (mod, { flags, positional }, opts) => {
    failIf(positional[0] !== 'build', 'scorecard requires action: build');
    const fmt = (flags.format || 'json').toLowerCase().trim();
    failIf(!SCORECARD_FORMATS.has(fmt), `Unsupported scorecard format "${flags.format}"; expected md, html, or json`);
    const inp = readFlagFile(flags.input, '--input', opts.baseDir, true).data;
    const entries = Array.isArray(inp) ? inp : (isPlainObject(inp) && Array.isArray(inp.repos) ? inp.repos : null);
    failIf(!entries, '--input JSON must be a repository array or { repos: [] }');
    const meta = isPlainObject(inp) ? inp : {};
    const sc = getFn(mod, 'buildFleetScorecard', 'executive-scorecard')(entries, {
      fleetName: flags['fleet-name'] || meta.fleetName, organization: flags.org || meta.organization, generatedAt: meta.generatedAt, message: meta.message,
    });
    const rendered = fmt === 'json' ? `${JSON.stringify(sc, null, 2)}\n` : getFn(mod, fmt === 'md' ? 'renderScorecardMarkdown' : 'renderScorecardHtml', 'executive-scorecard')(sc);
    const outputPath = writeOptText(flags.out, '--out', rendered, opts.baseDir);
    const { verdict, exitCode } = exitForFourState(sc.fleetVerdict, Boolean(flags.strict));
    return makeOutcome('scorecard', verdict, exitCode, { format: fmt, scorecard: sc, rendered, outputPath }, Boolean(flags.json), fmt === 'json' ? undefined : rendered);
  },

  'sarif-diff': (mod, { flags }, opts) => {
    const base = readFlagFile(flags.baseline, '--baseline', opts.baseDir, true).data;
    const curr = readFlagFile(flags.current, '--current', opts.baseDir, true).data;
    const report = getFn(mod, 'diffSarifReports', 'sarif-diff')(base, curr, { failOnWarning: Boolean(flags['fail-on-warning']) });
    writeReportOutputs(flags, mod, 'sarif-diff', 'renderSarifDiffMarkdown', report, opts.baseDir);
    const { verdict, exitCode } = exitForFourState(report && report.verdict, Boolean(flags.strict));
    return makeOutcome('sarif-diff', verdict, exitCode, report, Boolean(flags.json));
  },

  'siem-export': (mod, { flags }, opts) => {
    const rawFmt = typeof flags.format === 'string' ? flags.format.toLowerCase().trim() : '';
    failIf(!SIEM_FORMATS.has(rawFmt), 'siem-export requires --format <ocsf|cef|leef|splunk>');
    const inp = readFlagFile(flags.input, '--input', opts.baseDir, true).data;
    failIf(!isPlainObject(inp), '--input JSON must be an object');
    const fnMap = { ocsf: 'toOcsfFindings', cef: 'toCefEvents', leef: 'toLeefEvents', splunk: 'toSplunkHecNdjson', 'splunk-hec': 'toSplunkHecNdjson' };
    const rawOut = getFn(mod, fnMap[rawFmt], 'siem-exporter')(inp, { repo: flags.repo, commitSha: flags.commit, host: flags.host, index: flags.index });
    const payload = rawFmt === 'ocsf' ? `${JSON.stringify(rawOut, null, 2)}\n` : (Array.isArray(rawOut) ? `${rawOut.join('\n')}\n` : `${rawOut}\n`);
    const eventCount = Array.isArray(rawOut) ? rawOut.length : (rawOut ? rawOut.split('\n').length : 0);
    const outputPath = writeOptText(flags.out, '--out', payload, opts.baseDir);
    return makeOutcome('siem-export', 'PASSED', 0, { format: rawFmt === 'splunk' ? 'splunk-hec' : rawFmt, eventCount, payload, outputPath }, Boolean(flags.json), payload);
  },

  'pr-comment': (mod, { flags }, opts) => {
    const platform = (flags.platform || 'github').toLowerCase().trim();
    failIf(!PR_PLATFORMS.has(platform), `Unsupported platform "${flags.platform}"; expected github, gitlab, forgejo, or bitbucket`);
    const inp = readFlagFile(flags.input, '--input', opts.baseDir, true).data;
    failIf(!isPlainObject(inp), '--input JSON must be an object');
    const renderOpts = { repository: flags.repo, commitSha: flags.commit };
    const state = getFn(mod, 'normalizeScanResult', 'pr-comment-renderer')(inp, renderOpts);
    const markdown = getFn(mod, 'renderMarkdownSummary', 'pr-comment-renderer')(inp, renderOpts);
    const result = { platform, verdict: state.verdict, markdown };
    const extraMap = { github: ['annotations', 'formatGitHubCheckAnnotations'], gitlab: ['codeQuality', 'formatGitLabCodeQuality'], bitbucket: ['codeInsights', 'formatBitbucketCodeInsights'], azure: ['threads', 'formatAzureDevOpsThreads'] };
    if (extraMap[platform]) result[extraMap[platform][0]] = getFn(mod, extraMap[platform][1], 'pr-comment-renderer')(inp, renderOpts);
    result.outputPath = writeOptText(flags.out, '--out', flags.out && flags.out.toLowerCase().endsWith('.json') ? `${JSON.stringify(result, null, 2)}\n` : markdown, opts.baseDir);
    const { verdict, exitCode } = exitForFourState(state.verdict, Boolean(flags.strict));
    return makeOutcome('pr-comment', verdict, exitCode, result, Boolean(flags.json), markdown);
  },

  ledger: (mod, { flags, positional }, opts) => {
    const asJson = Boolean(flags.json);
    const action = positional[0];
    failIf(!['init', 'append', 'verify'].includes(action), 'ledger requires action: init | append | verify');
    const ledgerPath = must(validatePathArg(flags.ledger, '--ledger', opts.baseDir)).resolved;
    if (action === 'init') {
      const pub = readFlagFile(flags['pub-key'], '--pub-key', opts.baseDir, false).data;
      const priv = flags.key ? readFlagFile(flags.key, '--key', opts.baseDir, false).data : undefined;
      return makeOutcome('ledger', 'PASSED', 0, getFn(mod, 'initLedger', 'attestation-ledger')(ledgerPath, { operatorKeyId: flags['key-id'], operatorPublicKeyPem: pub, operatorPrivateKeyPem: priv, timestamp: flags.timestamp }), asJson);
    }
    if (action === 'append') {
      const env = readFlagFile(flags.envelope, '--envelope', opts.baseDir, true).data;
      const priv = flags.key ? readFlagFile(flags.key, '--key', opts.baseDir, false).data : undefined;
      try {
        const res = getFn(mod, 'appendAttestation', 'attestation-ledger')(ledgerPath, { dsseEnvelope: env, commitSha: flags.commit || null, repo: flags.repo || null, signerKeyId: flags['key-id'], timestamp: flags.timestamp, operatorPrivateKeyPem: priv });
        return makeOutcome('ledger', 'PASSED', 0, res, asJson);
      } catch (err) {
        if ((err && FS_NOT_CHECKED_CODES.has(err.code)) || err instanceof TypeError) throw new CliFail(`Ledger append not checked: ${err.message}`);
        return makeOutcome('ledger', 'BLOCKED', 1, { ok: false, error: err.message }, asJson, `[ledger] BLOCKED: ${err.message}\n`);
      }
    }
    const opKey = (flags.key || flags['pub-key']) ? readFlagFile(flags.key || flags['pub-key'], '--key', opts.baseDir, false).data : null;
    const ver = getFn(mod, 'verifyLedger', 'attestation-ledger')(ledgerPath, opKey ? { operatorPublicKeyPem: opKey } : {});
    return makeOutcome('ledger', ver && ver.ok ? 'VERIFIED' : 'BLOCKED', ver && ver.ok ? 0 : 1, ver, asJson);
  },

  license: (mod, { flags, positional }, opts) => {
    const asJson = Boolean(flags.json);
    const action = positional[0];
    failIf(!['issue', 'verify'].includes(action), 'license requires action: issue | verify');
    const keyPem = readFlagFile(flags.key, '--key', opts.baseDir, false).data;
    if (action === 'issue') {
      const payload = readFlagFile(flags.payload || flags.input, '--payload', opts.baseDir, true).data;
      const env = getFn(mod, 'issueLicense', 'appliance-license')(payload, { privateKeyPem: keyPem, keyId: flags['key-id'] });
      writeOptJson(flags.out, '--out', env, opts.baseDir);
      return makeOutcome('license', 'PASSED', 0, env, asJson);
    }
    const lic = readFlagFile(flags.license || flags.input, '--license', opts.baseDir, true).data;
    const ver = getFn(mod, 'verifyLicense', 'appliance-license')(lic, { publicKeyPem: keyPem, now: flags.now, revokedKeyIds: parseCsv(flags['revoked-keys']) });
    let result = ver;
    if (flags.pack) {
      const entitlement = getFn(mod, 'checkPackEntitlement', 'appliance-license')(ver, flags.pack);
      result = { ...ver, entitlement };
      if (ver.ok && !entitlement.entitled) return makeOutcome('license', 'NOT CHECKED', 2, result, asJson);
    }
    if (ver.status === 'VALID') return makeOutcome('license', 'VERIFIED', 0, result, asJson);
    if (ver.status === 'GRACE_WARNING') return makeOutcome('license', 'ADVISORY', flags.strict ? 1 : 0, result, asJson);
    return makeOutcome('license', ver.status === 'NOT_PRESENT' ? 'NOT CHECKED' : 'BLOCKED', ver.status === 'NOT_PRESENT' ? 2 : 1, result, asJson);
  },
};

function runComplianceSubcommand(argv, opts = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const wantsJson = args.includes('--json');
  if (args.length === 0) return makeFail('', 'Missing subcommand. Run "help" to list available compliance subcommands.', wantsJson);
  const sub = args[0];
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    const target = typeof args[1] === 'string' && !args[1].startsWith('-') ? args[1] : null;
    if (target && !SUBCOMMAND_MAP.has(target) && !POSTURE_CMD_SET.has(target)) {
      return makeFail('help', `Unknown compliance subcommand: ${target}`, wantsJson);
    }
    return { ok: true, subcommand: 'help', verdict: 'PASSED', exitCode: 0, result: null, stdout: formatComplianceHelp(target), stderr: '' };
  }
  if (POSTURE_CMD_SET.has(sub)) return runPostureCliCommand(sub, args.slice(1), opts);
  const def = SUBCOMMAND_MAP.get(sub);
  if (!def) return makeFail(String(sub), `Unknown compliance subcommand: ${sub}`, wantsJson);
  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    return { ok: true, subcommand: sub, verdict: 'PASSED', exitCode: 0, result: null, stdout: formatComplianceHelp(sub), stderr: '' };
  }
  const parsed = parseSubcommandArgs(rest, def);
  if (!parsed.ok) return makeFail(sub, parsed.error, wantsJson);
  const loaded = loadEngineSafe(def.module, opts);
  if (!loaded.ok) return makeFail(sub, loaded.error, Boolean(parsed.flags.json));
  try {
    return HANDLERS[sub](loaded.mod, parsed, opts);
  } catch (err) {
    return makeFail(sub, err && err.isCliFail ? err.message : `${sub} failed: ${err.message}`, Boolean(parsed.flags.json));
  }
}

module.exports = { runComplianceSubcommand, listComplianceSubcommands, formatComplianceHelp };
