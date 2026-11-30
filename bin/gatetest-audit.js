#!/usr/bin/env node
'use strict';

/**
 * GateTest Sovereign Pack Audit CLI (`gatetest-audit`).
 *
 * Validates a plugin pack against `packs/_sdk/pack-contract.js`, runs it with
 * a frozen `CoreContext`, normalizes findings into a canonical four-state
 * report (`PASSED` / `BLOCKED` / `ADVISORY` / `NOT CHECKED`), renders requested
 * formats (`md`, `html`, `json`, `sarif`), and optionally signs an Ed25519 DSSE
 * attestation.
 */

const fs = require('node:fs');
const path = require('node:path');

const { loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, normalizeAudience, normalizeFormatList } = require('../src/core/pack-context');
const { writeFileAtomic } = require('../src/core/sovereign-gate');
const { PAID_PACKS, isPaidPack, packEntitlement, packNotCheckedLine } = require('../src/core/paid-packs');
const licensed = require('../src/core/licensed-modules');
const { hasBlockingStanding } = require('../src/core/rule-standing-gate');

const KEBAB_PACK_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DEFAULT_PACKS_DIR = path.resolve(__dirname, '..', 'packs');
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const FORMAT_FILENAMES = Object.freeze({
  md: 'report.md', html: 'report.html', json: 'report.json', sarif: 'report.sarif.json',
});
const SBOM_FORMAT = 'cyclonedx';
// The SBOM and dossier are pack-built artifacts, not renderings of the canonical report, so they are written as the pack made them.
const SBOM_ARTIFACTS = Object.freeze({ cyclonedx: 'sbom.cdx.json', dossierJson: 'dossier.json', dossierMd: 'dossier.md', dossierHtml: 'dossier.html' });
const USAGE = [
  'Usage: gatetest-audit <target-dir> --profile=<pack-id> [options]',
  '  --packs-dir=<dir>            Override packs root directory',
  '  --prev-dir=<dir>             Optional previous-version directory for diff packs',
  '  --format=md,html,json,sarif  Output formats (default: json)',
  '  --out-dir=<dir>              Write rendered reports & attestation',
  '  --attest --key=<pem-file>    Sign DSSE v1 Ed25519 attestation',
  '  --audience=plain|auditor|both Report audience (default: both)',
  '  --repo=<name> --commit=<sha> --branch=<name>',
  '',
].join('\n');

const FLAG_MAP = Object.freeze({
  profile: 'profile', 'packs-dir': 'packsDir', 'prev-dir': 'prevDir', format: 'formats',
  'out-dir': 'outDir', out: 'outDir', key: 'key', audience: 'audience', repo: 'repo', commit: 'commitSha', branch: 'branch',
});

function isContainedPath(rootReal, candidateReal) {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function readRegularTextFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`"${filePath}" is not a regular file`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function parseCliArgs(argv) {
  const opts = { formats: ['json'], audience: 'both', attest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--attest') { opts.attest = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq !== -1 ? arg.slice(2, eq) : arg.slice(2);
      const val = eq !== -1
        ? arg.slice(eq + 1)
        : (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--') ? argv[++i] : true);
      if (key === 'attest') opts.attest = val !== 'false' && val !== false;
      else if (FLAG_MAP[key]) opts[FLAG_MAP[key]] = val;
      else throw new RangeError(`Unknown flag "--${key}"`);
      continue;
    }
    if (!opts.targetDir) opts.targetDir = arg;
    else throw new RangeError(`Unexpected positional argument "${arg}"`);
  }
  return opts;
}

/** The pack's own CycloneDX SBOM and dossier as text, or null when it built either one empty. */
function collectSbomArtifacts(raw) {
  const r = raw && raw.reports && typeof raw.reports === 'object' ? raw.reports : {};
  const dossierJson = raw && raw.dossier ? `${JSON.stringify(raw.dossier, null, 2)}\n` : null;
  const out = { cyclonedx: r.cyclonedx, dossierJson, dossierMd: r.md, dossierHtml: r.html };
  return Object.values(out).every((v) => typeof v === 'string' && v !== '') ? out : null;
}

function normalizeRelUri(rawPath) {
  const cleaned = String(rawPath || 'unknown').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\/+/, '').trim();
  return !cleaned || cleaned.split('/').some((seg) => seg === '..' || seg === '') ? 'unknown' : cleaned;
}

// A roll-up has no file and no line and is always advisory: it can be no stronger than the findings under it,
// and a roll-up with nothing under it is dropped. The location, if a pack sent one, is discarded.
function normalizeRollups(items, packId, blockingAfterLedger) {
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const d = item.derivedFrom && typeof item.derivedFrom === 'object' ? item.derivedFrom : null;
    const total = d ? Number(d.total) || 0 : 0;
    if (total < 1) continue;
    // The pack's own "blocking" is a claim; only findings that kept their standing through the ledger count.
    const blocking = Math.min(Number(d.blocking) || 0, blockingAfterLedger);
    const advisory = total - blocking;
    const note = blocking > 0 ? `${blocking} blocking, ${advisory} advisory` : 'all advisory, none proven';
    out.push({
      ruleId: String(item.ruleId || item.rule || `${packId}:rollup`), prover: String(item.prover || packId),
      standing: 'advisory', severity: 'warning', rollup: true,
      decision: { effect: 'warn', basis: (item.decision && item.decision.basis) || 'rollup-advisory' },
      message: `Advisory roll-up of ${total} finding(s) (${note}): ${String(item.message || 'derived from other findings')}`,
      suggestion: item.suggestion ? String(item.suggestion) : null,
      derivedFrom: { total, blocking, advisory },
    });
  }
  return out.sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.message.localeCompare(b.message));
}

function normalizeCanonicalReport(rawResult, loadedPack, targetReal, standingOpts = {}) {
  const raw = rawResult && typeof rawResult === 'object' ? rawResult : {};
  const packId = loadedPack.id;
  const ruleMap = new Map();
  for (const r of (loadedPack.manifest && loadedPack.manifest.rules) || []) {
    if (r && typeof r.id === 'string') ruleMap.set(r.id, r);
  }

  const findings = [];
  const rollupItems = Array.isArray(raw.rollups) ? [...raw.rollups] : [];
  for (const item of Array.isArray(raw.findings) ? raw.findings : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.rollup === true) { rollupItems.push(item); continue; }
    const ruleId = String(item.ruleId || item.rule || `${packId}:finding`);
    const rule = ruleMap.get(ruleId) || null;
    const wantsBlock = (item.decision && item.decision.effect === 'block') || item.standing === 'blocking'
      || item.severity === 'error' || item.verdict === 'BLOCKED' || (rule && rule.defaultVerdict === 'BLOCKED');
    // Only the measured ledger can grant blocking; a rule's own "standing" in pack.json is ignored.
    const blocking = wantsBlock && hasBlockingStanding(ruleId, packId, standingOpts);
    const lineNum = Number(item.line);
    findings.push({
      ruleId,
      prover: String(item.prover || packId),
      file: normalizeRelUri(item.file || item.relPath || item.path || 'unknown'),
      line: Number.isFinite(lineNum) && lineNum >= 1 ? Math.floor(lineNum) : 1,
      message: String(item.message || `Policy finding for ${ruleId}`),
      suggestion: item.suggestion ? String(item.suggestion) : null,
      standing: blocking ? 'blocking' : 'advisory',
      severity: blocking ? 'error' : 'warning',
      decision: {
        effect: blocking ? 'block' : 'warn',
        basis: (item.decision && item.decision.basis)
          || (blocking ? 'pack-proven' : (wantsBlock ? 'downgraded-unproven' : 'pack-advisory')),
      },
    });
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));

  const blockingFindings = findings.filter((f) => f.decision.effect === 'block');
  const advisoryFindings = findings.filter((f) => f.decision.effect !== 'block');
  const rollups = normalizeRollups(rollupItems, packId, blockingFindings.length);
  const notChecked = (Array.isArray(raw.notChecked) ? raw.notChecked : []).map((nc) => (
    typeof nc === 'string'
      ? { path: nc, reason: 'not checked' }
      : { path: String((nc && (nc.path || nc.file)) || '.'), reason: String((nc && nc.reason) || 'not checked') }
  ));

  const rawVerdict = String(raw.verdict || '').toUpperCase().trim();
  const filesScanned = Number(raw.filesScanned !== undefined ? raw.filesScanned : (raw.summary && raw.summary.filesScanned)) || 0;
  let verdict = 'PASSED';
  let exitCode = 0;
  if (blockingFindings.length > 0) { verdict = 'BLOCKED'; exitCode = 1; }
  else if (rawVerdict === 'NOT CHECKED' || rawVerdict === 'NOT_CHECKED' || notChecked.length > 0) { verdict = 'NOT CHECKED'; exitCode = 2; }
  else if (advisoryFindings.length > 0 || rawVerdict === 'ADVISORY') { verdict = 'ADVISORY'; exitCode = 0; }

  const canonical = {
    packId,
    packVersion: loadedPack.manifest.version,
    verdict,
    exitCode,
    summary: {
      dir: targetReal,
      filesScanned,
      totalFindings: findings.length,
      blockingCount: blockingFindings.length,
      advisoryCount: advisoryFindings.length,
      notCheckedCount: notChecked.length,
    },
    findings,
    rollups,
    blockingFindings,
    advisoryFindings,
    notChecked,
    aibomSummary: raw.aibomSummary || null,
    attestation: null,
    artifacts: {},
  };
  if (raw.scorecard !== undefined) canonical.scorecard = alignScorecard(raw.scorecard, rawVerdict, verdict);
  if (raw.fleetSummary !== undefined) canonical.fleetSummary = raw.fleetSummary;
  if (raw.fleetTableMarkdown !== undefined) canonical.fleetTableMarkdown = raw.fleetTableMarkdown;
  return canonical;
}

// A pack builds its scorecard before the audit gate applies the ledger, so the scorecard can still
// carry the pack's own verdict (BLOCKED) after the gate has downgraded the run to ADVISORY. One
// report, one verdict: the scorecard is restated with the final verdict and keeps the pack's as packVerdict.
function alignScorecard(scorecard, rawVerdict, verdict) {
  if (!scorecard || typeof scorecard !== 'object') return scorecard;
  const packVerdict = String(scorecard.verdict || rawVerdict || '').toUpperCase().trim().replace('_', ' ');
  if (!packVerdict || packVerdict === verdict) return scorecard;
  const restate = (s) => (typeof s === 'string' ? s.split(`— ${scorecard.verdict}`).join(`— ${verdict}`) : s);
  const audiences = {};
  for (const [k, a] of Object.entries(scorecard.audiences || {})) {
    audiences[k] = a && typeof a === 'object' ? { ...a, headline: restate(a.headline), markdown: restate(a.markdown) } : a;
  }
  return {
    ...scorecard, verdict, packVerdict: scorecard.verdict,
    overallReadiness: scorecard.overallReadiness === scorecard.verdict ? verdict : scorecard.overallReadiness,
    audiences,
  };
}

const failClosed = (error, packId = null) => ({
  ok: false, verdict: 'NOT CHECKED', exitCode: 2, packId,
  report: null, rendered: {}, artifacts: {}, attestation: null, error,
});

function resolvePackDirSafe(packsDir, packId) {
  if (typeof packId !== 'string' || !KEBAB_PACK_ID_RE.test(packId)) {
    throw new Error(`Invalid --profile "${packId}": must be strictly lowercase kebab-case`);
  }
  const packsRootReal = fs.realpathSync(path.resolve(packsDir || DEFAULT_PACKS_DIR));
  if (!fs.statSync(packsRootReal).isDirectory()) throw new Error(`Packs root is not a directory: ${packsDir || DEFAULT_PACKS_DIR}`);
  const candidate = path.join(packsRootReal, packId);
  const lst = fs.lstatSync(candidate);
  if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error(`Pack "${packId}" must be a real non-symlink directory`);
  const packReal = fs.realpathSync(candidate);
  if (!isContainedPath(packsRootReal, packReal) || packReal === packsRootReal) {
    throw new Error(`Pack "${packId}" escapes packs root directory`);
  }
  return packReal;
}

/**
 * The paid-pack gate (ADR-035 stage 4). A free pack passes untouched. A paid pack
 * needs `pack:<id>` in the run's entitlements: `opts.entitlements` (a Set, which
 * main() resolves once), else the in-process first-party grant that our own
 * scripts take. `opts.paidPacks` is a test seam for the registry.
 * @returns {{ ok: true } | { ok: false, line: string }}
 */
function checkPackEntitlement(opts) {
  const registry = opts.paidPacks || PAID_PACKS;
  if (!isPaidPack(opts.profile, registry)) return { ok: true };
  if (opts.entitlements instanceof Set) {
    if (opts.entitlements.has(packEntitlement(opts.profile, registry))) return { ok: true };
  } else if (licensed.isFirstPartyGranted()) return { ok: true };
  return { ok: false, line: packNotCheckedLine(opts.profile, opts.keyReason) };
}

function runPackAudit(argsOrOptions) {
  let opts;
  try { opts = Array.isArray(argsOrOptions) ? parseCliArgs(argsOrOptions) : { ...(argsOrOptions || {}) }; }
  catch (err) { return failClosed(err.message); }
  if (opts.help) return { ok: true, help: true, verdict: 'PASSED', exitCode: 0, usage: USAGE };
  if (typeof opts.targetDir !== 'string' || !opts.targetDir.trim()) return failClosed('Missing required <target-dir> positional argument');
  if (typeof opts.profile !== 'string' || !opts.profile.trim()) return failClosed('Missing required --profile=<pack-id> option');

  const gate = checkPackEntitlement(opts);
  if (!gate.ok) return { ...failClosed(gate.line, opts.profile), needsKey: true };

  let formats;
  let wantsSbom = false;
  let writeFormats = [];
  let audience;
  let targetReal;
  let prevDirReal;
  let packDir;
  let privateKeyPem = null;
  try {
    const asked = opts.formats !== undefined ? opts.formats : ['json'];
    const list = (Array.isArray(asked) ? asked : String(asked).split(',')).map((f) => String(f || '').trim().toLowerCase());
    wantsSbom = list.includes(SBOM_FORMAT);
    const rest = list.filter((f) => f !== SBOM_FORMAT);
    formats = normalizeFormatList(rest.length > 0 || !wantsSbom ? rest : ['json']);
    writeFormats = rest.length > 0 || !wantsSbom ? formats : [];
    audience = normalizeAudience(opts.audience);
    targetReal = fs.realpathSync(path.resolve(opts.targetDir));
    if (!fs.statSync(targetReal).isDirectory()) return failClosed(`Target path is not a directory: ${opts.targetDir}`, opts.profile);
    if (opts.prevDir !== undefined && opts.prevDir !== null && opts.prevDir !== '') {
      if (typeof opts.prevDir !== 'string' || !opts.prevDir.trim()) return failClosed('--prev-dir must be a non-empty directory path', opts.profile);
      prevDirReal = fs.realpathSync(path.resolve(opts.prevDir.trim()));
      if (!fs.statSync(prevDirReal).isDirectory()) return failClosed(`--prev-dir is not a directory: ${opts.prevDir}`, opts.profile);
    }
    packDir = resolvePackDirSafe(opts.packsDir, opts.profile);
    if (opts.attest) {
      if (typeof opts.keyPem === 'string' && opts.keyPem.includes('BEGIN')) privateKeyPem = opts.keyPem;
      else if (typeof opts.key === 'string' && opts.key.trim()) privateKeyPem = readRegularTextFile(path.resolve(opts.key.trim()));
      else return failClosed('--attest requires --key=<ed25519-private-key.pem>', opts.profile);
    }
  } catch (err) { return failClosed(err.message, opts.profile); }

  const coreContext = createCoreContext({
    projectRoot: targetReal, repo: opts.repo || path.basename(targetReal), commitSha: opts.commitSha, branch: opts.branch,
  });

  let loadedPack;
  let rawResult;
  try {
    loadedPack = loadValidatedPack(packDir, coreContext);
    rawResult = loadedPack.run({
      targetDir: targetReal,
      target: targetReal,
      options: { audience, formats, repo: opts.repo, commitSha: opts.commitSha, branch: opts.branch, prevDir: prevDirReal },
    });
  } catch (err) { return failClosed(err.message, loadedPack ? loadedPack.id : opts.profile); }

  const report = normalizeCanonicalReport(rawResult, loadedPack, targetReal, { ledger: opts.ledger });
  const artifacts = {};
  const outDir = typeof opts.outDir === 'string' && opts.outDir.trim() ? path.resolve(opts.outDir.trim()) : null;

  if (opts.attest) {
    try {
      report.attestation = coreContext.createAttestation(report, privateKeyPem, {
        projectRoot: targetReal, repo: opts.repo || path.basename(targetReal), commitSha: opts.commitSha, branch: opts.branch,
      });
      if (outDir) {
        artifacts.attestation = writeFileAtomic(path.join(outDir, 'attestation.dsse.json'), `${JSON.stringify(report.attestation, null, 2)}\n`, 0o644);
      }
    } catch (err) { return failClosed(`Attestation signing failed: ${err.message}`, loadedPack.id); }
  }
  report.artifacts = artifacts;

  let rendered;
  try {
    rendered = coreContext.renderReport(report, formats, { audience });
    if (outDir) {
      for (const fmt of writeFormats) artifacts[fmt] = writeFileAtomic(path.join(outDir, FORMAT_FILENAMES[fmt]), rendered[fmt], 0o644);
    }
  } catch (err) { return failClosed(`Report rendering failed: ${err.message}`, loadedPack.id); }

  if (wantsSbom) {
    const sbom = collectSbomArtifacts(rawResult);
    if (!sbom) return failClosed(`Pack "${loadedPack.id}" built no CycloneDX SBOM and dossier, so --format=cyclonedx has nothing to write (NOT CHECKED)`, loadedPack.id);
    rendered.cyclonedx = sbom.cyclonedx;
    if (outDir) {
      try { for (const [key, name] of Object.entries(SBOM_ARTIFACTS)) artifacts[key] = writeFileAtomic(path.join(outDir, name), sbom[key], 0o644); }
      catch (err) { return failClosed(`Writing the SBOM and dossier failed: ${err.message}`, loadedPack.id); }
    }
  }

  return {
    ok: report.verdict === 'PASSED' || report.verdict === 'ADVISORY',
    verdict: report.verdict, exitCode: report.exitCode, packId: loadedPack.id,
    report, rendered, artifacts, attestation: report.attestation, error: null,
  };
}

/** Resolve a paid pack's entitlements once (same resolver as No-Slop); a free pack makes no call. */
async function resolvePackOptions(args, env, fetchFn) {
  let opts;
  try { opts = parseCliArgs(args); } catch { return args; } // error-ok: runPackAudit reports the bad flag
  if (!isPaidPack(opts.profile)) return args;
  const res = await licensed.resolveEntitlements({ env, fetch: fetchFn });
  return { ...opts, entitlements: res.entitlements, keyReason: res.keyReason };
}

function printResult(res) {
  if (res.help) { process.stdout.write(res.usage); process.exitCode = 0; return; }
  if (res.error) {
    // A paid pack without its entitlement gets one plain line, then the usual JSON verdict.
    if (res.needsKey) process.stderr.write(`${res.error}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, verdict: res.verdict, exitCode: res.exitCode, packId: res.packId, error: res.error }, null, 2)}\n`);
    process.exitCode = res.exitCode;
    return;
  }
  const keyid = res.attestation && res.attestation.signatures && res.attestation.signatures[0] ? res.attestation.signatures[0].keyid : null;
  const cliPayload = {
    ok: res.ok, verdict: res.verdict, exitCode: res.exitCode, packId: res.packId,
    summary: res.report.summary, formats: Object.keys(res.rendered), artifacts: res.artifacts,
    attestation: keyid ? { signed: true, keyid } : null,
  };
  if (res.report.scorecard !== undefined) cliPayload.scorecard = res.report.scorecard;
  if (res.report.fleetSummary !== undefined) cliPayload.fleetSummary = res.report.fleetSummary;
  if (res.report.fleetTableMarkdown !== undefined) cliPayload.fleetTableMarkdown = res.report.fleetTableMarkdown;
  process.stdout.write(`${JSON.stringify(cliPayload, null, 2)}\n`);
  process.exitCode = res.exitCode;
}

/** The CLI entry. Exported so scripts/lib/first-party-audit-cli.js can take the grant first. */
async function main(argv, { env = process.env, fetch: fetchFn } = {}) {
  printResult(runPackAudit(await resolvePackOptions(argv, env, fetchFn)));
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { runPackAudit, main, resolvePackOptions, parseCliArgs, KEBAB_PACK_ID_RE };
