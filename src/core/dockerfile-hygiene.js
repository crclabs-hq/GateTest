'use strict';

/**
 * Pure Dockerfile hygiene helpers for stage-level and shell-segment analysis.
 * Built on the shared Dockerfile AST tokenizer & variable interpolator.
 */

const fs = require('fs');
const path = require('path');
const { tokenizeArgs, interpolateVars } = require('./ast-dockerfile');
const { stripShellLiterals, literalKindAt } = require('./source-strip');

const TRUTHY_ENV_RE = /^(?:1|true|yes|on)$/i;
const APT_LISTS_CLEANUP_RE = /\brm\s+(?:-[a-zA-Z]+\s+)*(?:--\s+)?(?:[^\n;&|]*\s)?\/var\/lib\/apt\/lists\b|\bfind\s+\/var\/lib\/apt\/lists\b[^;&|\n]*-delete\b/;
const PIP_CACHE_CLEANUP_RE = /\bpip3?\s+cache\s+purge\b|\brm\s+(?:-[a-zA-Z]+\s+)*(?:--\s+)?(?:[^\n;&|]*\s)?(?:\/root|~|\$HOME|\$\{HOME\})\/\.cache(?:\/pip|\/\*|\b)/;
const NPM_PRUNE_RE = /\bnpm\s+prune\b[^\n;&|]*(?:--production|--omit(?:=|\s+)(?:[^\s]*,)?dev(?:,|\s|$))/;
const RM_NODE_MODULES_RE = /\brm\s+(?:-[a-zA-Z]+\s+)*(?:--\s+)?(?:[^\n;&|]*\s)?(?:\.\/)?node_modules\b/;
const SHELL_INTERP_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|da|a|z)?sh$|^(?:\.|source)$/;
const SHELL_PREFIX_RE = /^(?:env|command|time|nice|ionice|exec|if|then|else|elif|do|!)$/;
const NPM_VALUE_FLAGS = new Set([
  '--registry', '--prefix', '--cache', '--loglevel', '--userconfig', '--globalconfig',
  '--omit', '--include', '--only', '--location', '--workspace', '-w', '--os', '--cpu', '--libc',
]);

function hasCacheMountFor(inst, targetRe) {
  return Boolean(inst && Array.isArray(inst.flags) && inst.flags.some((f) =>
    f && f.name === 'mount' && typeof f.value === 'string' && /(?:^|,)type=cache(?:,|$)/i.test(f.value) && targetRe.test(f.value)));
}

function shellCommentStart(rawLine, maskedLine) {
  if (!rawLine.includes('#')) return rawLine.length;
  const rawLines = [rawLine];
  const maskedLines = [maskedLine];
  for (let i = rawLine.indexOf('#'); i !== -1; i = rawLine.indexOf('#', i + 1)) {
    const kind = literalKindAt(rawLines, maskedLines, 0, i);
    if (kind !== 'code' && kind !== 'string') return i;
  }
  return rawLine.length;
}

function splitShellSegments(line) {
  const segs = [];
  for (const rawLine of String(line || '').split(/\r?\n/)) {
    if (!rawLine) continue;
    const masked = stripShellLiterals(rawLine);
    const end = shellCommentStart(rawLine, masked);
    let from = 0;
    let cmdSubDepth = 0;
    const flush = (to) => { const t = rawLine.slice(from, to).trim(); if (t) segs.push(t); };
    for (let i = 0; i < end; i += 1) {
      const ch = masked[i];
      if (ch === '\\') { i += 1; continue; }
      if (ch === '$' && masked[i + 1] === '(') { cmdSubDepth += 1; i += 1; continue; }
      if (cmdSubDepth > 0) {
        if (ch === '(') cmdSubDepth += 1;
        else if (ch === ')') cmdSubDepth -= 1;
        continue;
      }
      if (ch === ';') { flush(i); from = i + 1; continue; }
      if (ch === '|') {
        flush(i);
        if (masked[i + 1] === '|' || masked[i + 1] === '&') i += 1;
        from = i + 1;
        continue;
      }
      if (ch === '&' && masked[i + 1] === '&') { flush(i); i += 1; from = i + 1; }
    }
    flush(end);
  }
  return segs;
}

function stripShellRedirections(str) {
  return str
    .replace(/(?:^|\s)(?:&>>?|\d*(?:[<>]&|>\||>>|<<[-<]?|<>|[<>]))(?:\s*(?:"[^"]*"|'[^']*'|[^\s;|&]+))?/g, ' ')
    .trim();
}

function addScriptKey(map, key, text) {
  if (!key || key === '.' || key === '..' || key === './' || key === '/' || key.endsWith('/')) return;
  map.set(key, text);
}

/** Record `COPY <local.sh> <dest>` scripts incrementally in instruction order (never keying bare dirs). */
function recordCopiedScripts(inst, scripts, workdir, dockerfilePath, projectRoot, realRoot, scope) {
  if (!realRoot || inst.args.length < 2 || (inst.flags || []).some((f) => f.name === 'from')) return;
  const rawDest = interpolateVars(inst.args[inst.args.length - 1], scope).replace(/\\/g, '/');
  const sources = inst.args.slice(0, -1);
  const isDirDest = sources.length > 1 || rawDest === '.' || rawDest === '..' || rawDest === '/'
    || rawDest.endsWith('/') || rawDest.endsWith('/.') || rawDest.endsWith('/..');
  const contexts = [path.dirname(dockerfilePath), projectRoot];
  for (const src of sources) {
    if (!/\.sh$/i.test(src) || /[*?$]/.test(src)) continue;
    for (const base of contexts) {
      try {
        const real = fs.realpathSync(path.resolve(base, src));
        if (!real.startsWith(`${realRoot}${path.sep}`)) continue;
        const text = fs.readFileSync(real, 'utf-8');
        const srcBase = path.posix.basename(src.replace(/\\/g, '/'));
        const absDest = isDirDest
          ? path.posix.normalize(rawDest.startsWith('/') ? path.posix.join(rawDest, srcBase) : path.posix.join(workdir, rawDest, srcBase))
          : path.posix.normalize(rawDest.startsWith('/') ? rawDest : path.posix.join(workdir, rawDest));
        const relDest = rawDest.startsWith('/')
          ? null
          : path.posix.normalize(isDirDest ? path.posix.join(rawDest, srcBase) : rawDest);
        addScriptKey(scripts, isDirDest ? srcBase : path.posix.basename(absDest), text);
        addScriptKey(scripts, absDest, text);
        if (relDest && !relDest.startsWith('..')) addScriptKey(scripts, relDest, text);
        break;
      } catch { /* file not in this context dir */ }
    }
  }
}

function segmentInvokedCommand(seg) {
  const toks = tokenizeArgs(seg.replace(/^[({\s]+|[)}\s]+$/g, ''));
  let i = 0;
  while (i < toks.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i]) || SHELL_PREFIX_RE.test(toks[i]))) i += 1;
  let cmd = toks[i];
  if (!cmd) return null;
  if (SHELL_INTERP_RE.test(cmd)) {
    i += 1;
    while (i < toks.length && toks[i].startsWith('-')) {
      if (toks[i] === '--') { i += 1; break; }
      if (/^-[^-]*c/i.test(toks[i])) return null;
      i += 1;
    }
    cmd = toks[i];
  }
  return cmd || null;
}

function copiedScriptSatisfies(segs, afterIdx, copiedScripts, re) {
  if (!copiedScripts || copiedScripts.size === 0) return false;
  for (let i = afterIdx + 1; i < segs.length; i += 1) {
    const cmd = segmentInvokedCommand(segs[i]);
    if (!cmd) continue;
    const norm = cmd.replace(/\\/g, '/');
    const key = norm.startsWith('./') ? norm.slice(2) : norm;
    const text = copiedScripts.get(key);
    if (text && re.test(text)) return true;
  }
  return false;
}

function isPureAptFixBroken(line) {
  if (/\bapt-get\s+update\b/.test(line)) return false;
  const installs = [...line.matchAll(/\bapt-get\s+install\b([^;&|\n]*)/g)];
  return installs.length > 0 && installs.every((m) => {
    const toks = m[1].trim().split(/\s+/).filter(Boolean);
    return toks.some((t) => t === '-f' || t === '--fix-broken') && !toks.some((t) => !t.startsWith('-'));
  });
}

/** Discarded intermediate builder stages: non-final, never `FROM`-inherited, copied from by a later stage. */
function findDiscardedBuilderStages(ast) {
  const stages = ast.stages || [];
  if (stages.length <= 1) return new Set();
  const inherited = new Set();
  const copiedFrom = new Set();
  const aliasToIdx = new Map();
  for (const s of stages) {
    if (s.alias) aliasToIdx.set(s.alias.toLowerCase(), s.index);
    if (s.parentStage) inherited.add(s.parentStage.index);
  }
  const markRef = (ref, consumerIdx) => {
    const targetIdx = ref && aliasToIdx.has(ref.toLowerCase()) ? aliasToIdx.get(ref.toLowerCase()) : (/^\d+$/.test(ref || '') ? Number(ref) : -1);
    if (targetIdx >= 0 && targetIdx < consumerIdx) copiedFrom.add(targetIdx);
  };
  for (const s of stages) {
    for (const inst of s.instructions) {
      for (const f of inst.flags || []) {
        if (f.name === 'from' && typeof f.value === 'string') markRef(f.value, s.index);
        if (f.name === 'mount' && typeof f.value === 'string') {
          const m = /(?:^|,)from=([^,]+)/.exec(f.value);
          if (m) markRef(m[1], s.index);
        }
      }
    }
  }
  const finalIdx = stages.length - 1;
  return new Set(stages.filter((s) => s.index !== finalIdx && !inherited.has(s.index) && copiedFrom.has(s.index)).map((s) => s.index));
}

function isUnsafeNpmInstallSegment(seg) {
  const clean = seg.replace(/^[({\s]+|[)}\s]+$/g, '');
  const m = /\bnpm\s+install\b/.exec(clean);
  if (!m) return false;
  const before = clean.slice(0, m.index);
  if (/\bNODE_ENV=production\b/i.test(before) || /\bNPM_CONFIG_PRODUCTION=(?:1|true|yes|on)\b/i.test(before)
    || /\bNPM_CONFIG_OMIT=[^\s]*\bdev\b/i.test(before)) return false;
  const after = stripShellRedirections(clean.slice(m.index + m[0].length));
  if (/(?:^|\s)(?:-g|--global|--location(?:=|\s+)global)(?:\s|$)/.test(after)) return false;
  if (/(?:^|\s)(?:--production|--omit(?:=|\s+)(?:[^\s]*,)?dev(?:,|\s|$)|--only=prod(?:uction)?(?:\s|$))/.test(after)) return false;
  if (/(?:^|\s)(?:-D|--save-dev|--include(?:=|\s+)dev)(?:\s|$)/.test(after)) return true;
  const toks = after ? tokenizeArgs(after) : [];
  for (let i = 0; i < toks.length; i += 1) {
    if (!toks[i] || toks[i] === '--') continue;
    if (toks[i].startsWith('-')) { if (NPM_VALUE_FLAGS.has(toks[i]) && !toks[i].includes('=')) i += 1; continue; }
    return false;
  }
  return true;
}

function hasUnsafeNpmInstall(segs) {
  let hasUnsafe = false;
  for (const seg of segs) {
    if (NPM_PRUNE_RE.test(seg) || RM_NODE_MODULES_RE.test(seg)) hasUnsafe = false;
    else if (isUnsafeNpmInstallSegment(seg)) hasUnsafe = true;
  }
  return hasUnsafe;
}

module.exports = {
  TRUTHY_ENV_RE,
  APT_LISTS_CLEANUP_RE,
  PIP_CACHE_CLEANUP_RE,
  hasCacheMountFor,
  splitShellSegments,
  recordCopiedScripts,
  copiedScriptSatisfies,
  isPureAptFixBroken,
  findDiscardedBuilderStages,
  hasUnsafeNpmInstall,
};
