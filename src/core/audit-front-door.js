'use strict';

/**
 * `gatetest audit <kind> [path] [--format json|sarif|cyclonedx|md] [--out <file|dir>] [--out-dir <dir>]`
 * (ADR-035 stage 4). One front door over every offline auditor CLI and every
 * audit pack: it normalises one argument style into each CLI's own flags
 * (`planAudit`, pure) and then runs the CLI (`runAudit`). It never rewrites a
 * CLI. Exit codes: the audit's own (0 passed or advisory, 1 blocked, 2 error),
 * and 3 for what the front door itself could not check (unknown kind, missing
 * input, a format the auditor does not emit, a paid pack without its key).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { AUDITORS, FORMATS, formatsFor, entryForKind } = require('./audit-registry');
const { PAID_PACKS, isPaidPack, packEntitlement, packNotCheckedLine } = require('./paid-packs');
const { SBOM_ARTIFACTS, CYCLONEDX, resolveOut } = require('./cyclonedx-output');
const licensed = require('./licensed-modules');
const { PACKAGE_ROOT } = require('./package-root');

const NOT_CHECKED = 3;
const BIN_DIR = fs.existsSync(path.join(PACKAGE_ROOT, 'bin', 'gatetest-audit.js'))
  ? path.join(PACKAGE_ROOT, 'bin')
  : path.join(PACKAGE_ROOT, 'dist');
const PACKS_DIR = path.join(PACKAGE_ROOT, 'packs');
const PACK_FILES = Object.freeze({
  json: 'report.json', md: 'report.md', sarif: 'report.sarif.json', cyclonedx: SBOM_ARTIFACTS.cyclonedx,
});
const PACK_FORMATS = Object.freeze(['json', 'sarif', 'md']);
const SOC2_VALUE_FLAGS = new Set(['md-out', 'host-evidence', 'policy-manifest', 'scan-json', 'platform', 'sign-key', 'verify', 'pubkey', 'now']);
const SOC2_PATH_FLAGS = new Set(['md-out', 'policy-manifest', 'scan-json', 'sign-key', 'verify', 'pubkey']);
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const USAGE = 'Usage: gatetest audit <kind> [path] [--format json|sarif|cyclonedx|md] [--out <file|dir>] [--out-dir <dir>]\n       gatetest audit --list';

/** Allowed formats for a pack: base pack formats plus `cyclonedx` when declared in pack.json `reportTemplates`. */
function packFormatsFor(pack) {
  const templates = pack && Array.isArray(pack.reportTemplates) ? pack.reportTemplates : [];
  const hasCycloneDx = templates.some((t) => String(t || '').trim().toLowerCase() === CYCLONEDX);
  return hasCycloneDx ? Object.freeze([...PACK_FORMATS, CYCLONEDX]) : PACK_FORMATS;
}

/** Audit packs present on disk (derived from packs/<id>/pack.json; never typed here). */
function listPacks(packsDir = PACKS_DIR) {
  let names;
  try { names = fs.readdirSync(packsDir); } catch { return []; } // error-ok: no packs dir in this install: none listed
  const packs = [];
  for (const id of names.sort()) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(packsDir, id, 'pack.json'), 'utf8'));
      if (m && m.id === id) {
        const reportTemplates = Array.isArray(m.reportTemplates)
          ? m.reportTemplates.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
          : [];
        packs.push({ kind: id, description: String(m.name || m.description || id), reportTemplates });
      }
    } catch { /* error-ok: a directory without a readable pack.json (such as _sdk) is not a pack */ }
  }
  return packs;
}

/** Every kind with a one-line description, derived from the registry and the packs on disk. */
function listKinds(packsDir = PACKS_DIR) {
  const auditors = AUDITORS.map((e) => ({ kind: e.kind, type: 'auditor', description: e.description }));
  const packs = listPacks(packsDir).map((p) => ({ ...p, type: 'pack' }));
  return [...auditors, ...packs].sort((a, b) => a.kind.localeCompare(b.kind));
}

function formatList(packsDir = PACKS_DIR) {
  const rows = listKinds(packsDir);
  const w = Math.max(...rows.map((r) => r.kind.length));
  const lines = rows.map((r) => `  ${r.kind.padEnd(w)}  ${r.type === 'pack' ? '[pack] ' : ''}${r.description}`);
  const note = listPacks(packsDir).length === 0
    ? ['', 'NOT CHECKED: no audit packs are shipped in this install (they run from a GateTest checkout or the sovereign appliance).']
    : [];
  return [`${rows.length} audit kinds:`, ...lines, ...note, '', USAGE, ''].join('\n');
}

/** Parse the front door's own arguments. Throws RangeError with the plain reason. */
function parseArgs(argv) {
  const o = { kind: null, input: null, format: null, out: null, outDir: null, list: false, help: false, extra: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (a === '--list') o.list = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (
      a === '--format' || a === '--out' || a === '--out-dir'
      || a.startsWith('--format=') || a.startsWith('--out=') || a.startsWith('--out-dir=')
    ) {
      const eq = a.indexOf('=');
      const rawKey = (eq > 0 ? a.slice(2, eq) : a.slice(2));
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (typeof val !== 'string' || !val || val.startsWith('--')) throw new RangeError(`--${rawKey} needs a value`);
      o[rawKey === 'out-dir' ? 'outDir' : rawKey] = val;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = (eq > 0 ? a.slice(2, eq) : a.slice(2));
      if (!SOC2_VALUE_FLAGS.has(key)) throw new RangeError(`unknown option "${a}"`);
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (typeof val !== 'string' || !val || (eq < 0 && val.startsWith('--'))) throw new RangeError(`--${key} needs a value`);
      o.extra[key] = val;
    } else if (a.startsWith('-')) throw new RangeError(`unknown option "${a}"`);
    else if (!o.kind) o.kind = a;
    else if (!o.input) o.input = a;
    else throw new RangeError(`unexpected argument "${a}"`);
  }
  return o;
}

const fail = (reason) => ({ ok: false, exitCode: NOT_CHECKED, message: `NOT CHECKED: ${reason}` });

function planAuditor(e, o) {
  const fmt = o.format || 'json';
  const map = e.formatMap || {};
  if (!formatsFor(e).includes(fmt)) return fail(`the ${e.kind} auditor does not emit ${fmt} (it emits ${formatsFor(e).join(', ')}). Nothing was audited.`);
  if (o.outDir) return fail(`the ${e.kind} auditor writes a single report with --out <file>, not --out-dir. Nothing was audited.`);
  const input = path.resolve(o.input || '.');
  const args = [];
  if (e.style === 'target') {
    args.push('--target', input, '--format', map[fmt] || fmt);
    if (o.out) args.push('--out', path.resolve(o.out));
  } else if (e.style === 'soc2') {
    const extra = o.extra || {};
    if (extra.verify) {
      args.push('--verify', PATH_TRAVERSAL_RE.test(extra.verify) ? extra.verify : path.resolve(extra.verify));
      if (extra.pubkey) args.push('--pubkey', PATH_TRAVERSAL_RE.test(extra.pubkey) ? extra.pubkey : path.resolve(extra.pubkey));
      if (o.format) args.push('--format', fmt);
    } else {
      args.push('--dir', input, '--format', fmt);
      if (o.out) args.push('--out', path.resolve(o.out));
      for (const [k, v] of Object.entries(extra)) {
        if (k === 'host-evidence') {
          args.push('--host-evidence', v === 'auto' || PATH_TRAVERSAL_RE.test(v) ? v : path.resolve(v));
        } else if (SOC2_PATH_FLAGS.has(k)) {
          args.push(`--${k}`, PATH_TRAVERSAL_RE.test(v) ? v : path.resolve(v));
        } else {
          args.push(`--${k}`, v);
        }
      }
    }
  } else if (e.style === 'plugin') {
    args.push('--plugin-dir', input, '--json');
    return { ok: true, script: path.join(BIN_DIR, `${e.script}.js`), args, input, captureTo: o.out ? path.resolve(o.out) : null };
  } else {
    const flag = { dir: '--dir', dirjson: '--dir', spec: '--spec', file: '--file' }[e.style];
    args.push(flag, input);
    if (fmt === 'sarif') {
      if (!o.out) return fail(`the ${e.kind} auditor writes SARIF to a file: add --out <file>. Nothing was audited.`);
      args.push('--sarif', path.resolve(o.out));
    } else {
      args.push('--json');
      if (o.out) args.push('--out', path.resolve(o.out));
    }
  }
  return { ok: true, script: path.join(BIN_DIR, `${e.script}.js`), args, input };
}

function planPack(pack, o, opts = {}) {
  const fmt = o.format || 'json';
  const allowed = packFormatsFor(pack);
  if (!allowed.includes(fmt)) return fail(`the ${pack.kind} audit pack emits ${allowed.join(', ')}, not ${fmt}. Nothing was audited.`);
  const input = path.resolve(o.input || '.');
  return {
    ok: true, pack: pack.kind, fmt, input,
    packsDir: opts.packsDir ? path.resolve(opts.packsDir) : null,
    script: path.join(BIN_DIR, 'gatetest-audit.js'),
  };
}

/**
 * Pure planning: a request becomes { ok:true, script, args, input } or
 * { ok:false, exitCode:3, message }. `opts.packsDir` is a test seam.
 */
function planAudit(o, opts = {}) {
  if (!o.kind) return fail(`no audit kind given. Run "gatetest audit --list". ${USAGE.split('\n')[0]}`);
  if (o.format && !FORMATS.includes(o.format)) return fail(`unknown format "${o.format}" (use ${FORMATS.join(', ')}). Nothing was audited.`);
  const e = entryForKind(o.kind);
  const pack = e ? null : listPacks(opts.packsDir).find((p) => p.kind === o.kind);
  if (!e && !pack) {
    const noPacks = listPacks(opts.packsDir).length === 0 ? ' (audit packs are not shipped in this install)' : '';
    return fail(`unknown audit kind "${o.kind}"${noPacks}. Run "gatetest audit --list" for the kinds. Nothing was audited.`);
  }
  const extraKeys = o.extra ? Object.keys(o.extra) : [];
  if (extraKeys.length > 0 && !(e && e.style === 'soc2')) {
    return fail(`option "--${extraKeys[0]}" is only supported for the soc2 auditor. Nothing was audited.`);
  }
  if (!o.input && !(e && (e.style === 'target' || e.style === 'soc2'))) return fail(`the ${o.kind} audit needs an input path: gatetest audit ${o.kind} <path>. Nothing was audited.`);
  if (o.input && !fs.existsSync(o.input)) return fail(`input "${o.input}" does not exist. Nothing was audited.`);
  return e ? planAuditor(e, o) : planPack(pack, o, opts);
}

/** The paid-pack gate (PAID_PACKS, ADR-035 stage 4). `seam` carries test registries and entitlements. */
async function checkPaidGate(kind, seam = {}) {
  const registry = seam.paidPacks || PAID_PACKS;
  if (!isPaidPack(kind, registry)) return { ok: true };
  if (seam.entitlements instanceof Set) {
    return seam.entitlements.has(packEntitlement(kind, registry)) ? { ok: true } : { ok: false, message: packNotCheckedLine(kind) };
  }
  if (licensed.isFirstPartyGranted()) return { ok: true };
  const res = await licensed.resolveEntitlements({ env: seam.env || process.env, fetch: seam.fetch });
  if (res.entitlements && res.entitlements.has(packEntitlement(kind, registry))) return { ok: true };
  return { ok: false, message: packNotCheckedLine(kind, res.keyReason) };
}

function isExistingDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; } // error-ok: output path may not exist yet
}

/** Resolve `--out` / `--out-dir` for pack runs into directory and/or file targets without EISDIR. */
function resolvePackOutTarget(fmt, o) {
  const outRaw = typeof o.out === 'string' && o.out.trim() ? o.out.trim() : null;
  const outDirRaw = typeof o.outDir === 'string' && o.outDir.trim() ? o.outDir.trim() : null;
  let destDir = outDirRaw ? path.resolve(outDirRaw) : null;
  let destFile = null;
  if (outRaw) {
    const resolved = path.resolve(outRaw);
    const trailingSep = outRaw.endsWith('/') || outRaw.endsWith(path.sep);
    if (isExistingDir(resolved) || trailingSep) {
      destDir = destDir || resolved;
    } else if (fmt === CYCLONEDX) {
      const split = resolveOut(outRaw, outDirRaw);
      destDir = split.outDir ? path.resolve(split.outDir) : destDir;
      destFile = split.sbomPath ? path.resolve(split.sbomPath) : null;
    } else {
      destFile = resolved;
    }
  }
  return { destDir, destFile };
}

function tryCopyFile(src, dest) {
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function tryReadText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function copyPackArtifactsToDir(tmp, fmt, destDir) {
  const names = fmt === CYCLONEDX ? Object.values(SBOM_ARTIFACTS) : [PACK_FILES[fmt]];
  let copied = 0;
  for (const name of names) {
    if (tryCopyFile(path.join(tmp, name), path.join(destDir, name))) copied += 1;
  }
  return copied;
}

function runPack(plan, o) {
  const { destDir, destFile } = resolvePackOutTarget(plan.fmt, o);
  if (destDir) {
    try {
      if (!fs.statSync(destDir).isDirectory()) {
        process.stderr.write(`NOT CHECKED: output directory "${destDir}" exists and is not a directory. Nothing was audited.\n`);
        return NOT_CHECKED;
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-audit-'));
  try {
    const cliArgs = [plan.script, plan.input, `--profile=${plan.pack}`, `--format=${plan.fmt}`, `--out-dir=${tmp}`];
    if (plan.packsDir) cliArgs.push(`--packs-dir=${plan.packsDir}`);
    const r = spawnSync(process.execPath, cliArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    const file = path.join(tmp, PACK_FILES[plan.fmt]);
    let wrote = false;
    if (destDir) wrote = copyPackArtifactsToDir(tmp, plan.fmt, destDir) > 0 || wrote;
    if (destFile) wrote = tryCopyFile(file, destFile) || wrote;
    if (!wrote) {
      const body = tryReadText(file);
      process.stdout.write(body !== null ? body : r.stdout);
    }
    return r.status === null ? 2 : r.status;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function runAudit(argv, seam = {}) {
  let o;
  try { o = parseArgs(argv); } catch (err) { process.stderr.write(`NOT CHECKED: ${err.message}\n${USAGE}\n`); return NOT_CHECKED; }
  if (o.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (o.list) { process.stdout.write(formatList(seam.packsDir)); return 0; }
  const plan = planAudit(o, seam);
  if (!plan.ok) { process.stderr.write(`${plan.message}\n`); return plan.exitCode; }
  if (plan.pack) {
    const gate = await checkPaidGate(plan.pack, seam);
    if (!gate.ok) { process.stderr.write(`${gate.message}\n`); return NOT_CHECKED; }
    return runPack(plan, o);
  }
  if (plan.captureTo) {
    const c = spawnSync(process.execPath, [plan.script, ...plan.args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    fs.writeFileSync(plan.captureTo, c.stdout || '');
    return c.status === null ? 2 : c.status;
  }
  const r = spawnSync(process.execPath, [plan.script, ...plan.args], { stdio: 'inherit' });
  return r.status === null ? 2 : r.status;
}

/** `gatetest audit ...` entry used by bin/gatetest.js: the subcommand's `main(args)`. */
module.exports = {
  main: runAudit, runAudit, planAudit, parseArgs, listKinds, listPacks, formatList,
  checkPaidGate, packFormatsFor, resolvePackOutTarget, NOT_CHECKED,
};
