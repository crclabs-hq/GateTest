#!/usr/bin/env node
/**
 * CI wrapper for build-goal-proof.mjs + enforce-goal-guardrails.mjs.
 *
 * On pull_request, push, workflow_dispatch, and single-PR merge_group previews,
 * runs the unmodified proof builder and guardrail enforcer once against --base
 * with 100% strict single-PR limits (G7 <= 500 net LOC, G11 <= 2500 added).
 *
 * On multi-PR merge_group batch commits (first-parent chain of >= 2 merge
 * commits between --base and HEAD), each individual PR merge commit in the
 * batch is verified strictly against its first parent using the unmodified
 * proof builder and guardrail enforcer. Every PR must still obey all 15
 * guardrails (including G7 <= 500 net LOC unless carrying its own
 * Loc-Justification trailer, and G11 <= 2500 added lines), without false-failing
 * when N individually compliant PRs sum above a single-PR budget.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LOC_JUST_RE = /^[ \t]*Loc-Justification:[ \t]*(\S.*)$/m;

export function parseArgs(argv) {
  const opts = {
    base: 'origin/main',
    proof: null,
    tmpDir: null,
    cwd: process.cwd(),
    buildScript: 'scripts/build-goal-proof.mjs',
    enforceScript: 'scripts/enforce-goal-guardrails.mjs',
    mode: 'ci',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (a.startsWith('--proof=')) opts.proof = a.slice(8);
    else if (a === '--proof' && argv[i + 1]) opts.proof = argv[++i];
    else if (a.startsWith('--tmp-dir=')) opts.tmpDir = a.slice(10);
    else if (a === '--tmp-dir' && argv[i + 1]) opts.tmpDir = argv[++i];
    else if (a.startsWith('--cwd=')) opts.cwd = path.resolve(a.slice(6));
    else if (a === '--cwd' && argv[i + 1]) opts.cwd = path.resolve(argv[++i]);
    else if (a.startsWith('--build-script=')) opts.buildScript = a.slice(15);
    else if (a === '--build-script' && argv[i + 1]) opts.buildScript = argv[++i];
    else if (a.startsWith('--enforce-script=')) opts.enforceScript = a.slice(17);
    else if (a === '--enforce-script' && argv[i + 1]) opts.enforceScript = argv[++i];
    else if (a.startsWith('--mode=')) opts.mode = a.slice(7);
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryGit(cwd, args) {
  try {
    return { ok: true, out: git(cwd, args) };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

export function readEventName(env = process.env) {
  return String(
    env.GITHUB_EVENT_NAME
    || env.MERJAX_EVENT_NAME
    || env.GLUECRON_EVENT_NAME // retired-ok: GLUECRON_EVENT_NAME compatibility alias
    || '',
  ).trim();
}

export function extractLocJustification(cwd, rangeSpec, fallbackSha = 'HEAD') {
  const fromRange = tryGit(cwd, ['log', '-n', '20', '--format=%B', rangeSpec]);
  if (fromRange.ok && fromRange.out) {
    const m = LOC_JUST_RE.exec(fromRange.out);
    if (m) return m[1].trim();
  }
  const fromTip = tryGit(cwd, ['log', '-1', '--format=%B', fallbackSha]);
  if (fromTip.ok && fromTip.out) {
    const m = LOC_JUST_RE.exec(fromTip.out);
    if (m) return m[1].trim();
  }
  return '';
}

/**
 * Resolve a multi-PR merge-train batch chain `[ { sha, base } ... ]` in
 * chronological order (oldest PR merge first, HEAD last). Returns null unless
 * every commit along the first-parent path from merge-base(base, HEAD) to HEAD
 * is a genuine >= 2-parent merge commit and there are at least 2 such commits.
 */
export function resolveMergeBatchChain(cwd, baseRef) {
  const mb = tryGit(cwd, ['merge-base', baseRef, 'HEAD']);
  if (!mb.ok || !mb.out) return null;
  const baseSha = mb.out;
  const revList = tryGit(cwd, ['rev-list', '--first-parent', '--reverse', `${baseSha}..HEAD`]);
  if (!revList.ok || !revList.out) return null;
  const shas = revList.out.split(/\r?\n/).filter(Boolean);
  if (shas.length < 2) return null;

  const chain = [];
  let prev = baseSha;
  for (const sha of shas) {
    const p = tryGit(cwd, ['rev-list', '--parents', '-n', '1', sha]);
    if (!p.ok || !p.out) return null;
    const parents = p.out.split(/\s+/).slice(1);
    if (parents.length < 2 || parents[0] !== prev) return null;
    chain.push({ sha, base: prev });
    prev = sha;
  }
  return chain;
}

function initAlternatesCheckout(sourceCwd, workDir) {
  const commonRel = git(sourceCwd, ['rev-parse', '--git-common-dir']);
  const commonAbs = path.resolve(sourceCwd, commonRel);
  const objectsDir = path.join(commonAbs, 'objects');
  execFileSync('git', ['init', '--quiet', workDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  const infoDir = path.join(workDir, '.git', 'objects', 'info');
  fs.mkdirSync(infoDir, { recursive: true });
  const altLines = [objectsDir];
  const parentAlts = path.join(objectsDir, 'info', 'alternates');
  try {
    for (const raw of fs.readFileSync(parentAlts, 'utf8').split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        altLines.push(path.isAbsolute(trimmed) ? trimmed : path.resolve(objectsDir, trimmed));
      }
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  fs.writeFileSync(path.join(infoDir, 'alternates'), `${altLines.join('\n')}\n`, 'utf8');
  const shallowSrc = path.join(commonAbs, 'shallow');
  try {
    fs.copyFileSync(shallowSrc, path.join(workDir, '.git', 'shallow'));
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

function runNodeScript(scriptAbs, args, cwd) {
  const res = spawnSync(process.execPath, [scriptAbs, ...args], {
    cwd,
    stdio: 'inherit',
    env: process.env,
  });
  if (res.error) throw res.error;
  return res.status === null ? 1 : res.status;
}

function verifySingleSlice({ cwd, baseRef, proofPath, locJust, buildAbs, enforceAbs, mode }) {
  const buildArgs = ['--cwd', cwd, '--base', baseRef, '--out', proofPath];
  if (locJust) buildArgs.push(`--loc-justification=${locJust}`);
  const bCode = runNodeScript(buildAbs, buildArgs, cwd);
  if (bCode !== 0) return bCode;
  return runNodeScript(enforceAbs, [`--mode=${mode}`, '--cwd', cwd, `--base=${baseRef}`, `--proof=${proofPath}`], cwd);
}

export function runVerify(opts, env = process.env) {
  const cwd = path.resolve(opts.cwd);
  const buildAbs = path.isAbsolute(opts.buildScript) ? opts.buildScript : path.resolve(cwd, opts.buildScript);
  const enforceAbs = path.isAbsolute(opts.enforceScript) ? opts.enforceScript : path.resolve(cwd, opts.enforceScript);
  const proofPathOpt = opts.proof ? path.resolve(cwd, opts.proof) : null;
  const ownsTmp = !opts.tmpDir && !proofPathOpt;
  const tmpDir = opts.tmpDir
    ? path.resolve(opts.tmpDir)
    : (proofPathOpt ? path.dirname(proofPathOpt) : fs.mkdtempSync(path.join(os.tmpdir(), 'gt-guardrails-')));
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    const eventName = readEventName(env);
    const batchChain = eventName === 'merge_group' ? resolveMergeBatchChain(cwd, opts.base) : null;

    if (!batchChain) {
      const locJust = extractLocJustification(cwd, `${opts.base}..HEAD`, 'HEAD');
      return verifySingleSlice({
        cwd,
        baseRef: opts.base,
        proofPath: proofPathOpt || path.join(tmpDir, 'ci-goal-proof.json'),
        locJust,
        buildAbs,
        enforceAbs,
        mode: opts.mode,
      });
    }

    process.stdout.write(
      `merge_group batch detected (${batchChain.length} PR merge commits): verifying each PR individually against its parent\n`,
    );

    const workDir = path.join(tmpDir, 'batch-work');
    initAlternatesCheckout(cwd, workDir);

    for (let i = 0; i < batchChain.length; i += 1) {
      const { sha, base } = batchChain[i];
      const isTip = i === batchChain.length - 1;
      const sliceCwd = isTip ? cwd : workDir;
      if (!isTip) {
        execFileSync('git', ['checkout', '--quiet', '--force', sha], { cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      const locJust = extractLocJustification(cwd, `${base}..${sha}`, sha);
      process.stdout.write(
        `[batch ${i + 1}/${batchChain.length}] verifying ${sha.slice(0, 12)} against parent ${base.slice(0, 12)}\n`,
      );
      const code = verifySingleSlice({
        cwd: sliceCwd,
        baseRef: base,
        proofPath: path.join(tmpDir, `ci-goal-proof-pr-${i + 1}.json`),
        locJust,
        buildAbs,
        enforceAbs,
        mode: opts.mode,
      });
      if (code !== 0) {
        process.stderr.write(
          `merge_group batch BLOCKED on PR ${i + 1}/${batchChain.length} (${sha.slice(0, 12)} vs ${base.slice(0, 12)})\n`,
        );
        return code;
      }
    }

    process.stdout.write(`merge_group batch PASSED (${batchChain.length}/${batchChain.length} PRs verified)\n`);
    return 0;
  } finally {
    if (ownsTmp) fs.rmSync(tmpDir, { recursive: true, force: true });
    else fs.rmSync(path.join(tmpDir, 'batch-work'), { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`verify-merge-group-guardrails: ${err.message}\n`);
    process.exit(2);
  }
  try {
    process.exit(runVerify(opts));
  } catch (err) {
    process.stderr.write(`verify-merge-group-guardrails: FATAL: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
