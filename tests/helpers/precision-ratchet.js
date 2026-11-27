'use strict';
/**
 * The precision ratchet's one definition (GT-S.13; Doctrine 2, 4, 16): given
 * the bars as they stood at the base and as they stand now, name every one
 * that was LOOSENED. Pure, so the planted-loosening controls in
 * tests/precision-ratchet.test.js run it on copies, never on the real corpus.
 *
 * A bar is loosened when: a repo's maxBlocking ceiling is raised or removed; a
 * minBlocking floor is lowered or removed; a corpus repo is deleted; a standing
 * constant (MIN_JUDGED, PROVEN_BOUND, WARNING_BOUND) moves so a rule needs
 * less evidence (MIN_JUDGED down, either bound down, Z down); or a rule's
 * standing rises in the generated ledger with no more judged findings than
 * the base had. Tightening and adding repos never violate.
 *
 * A floor may be lowered only by judged false-positive verdicts for the lost
 * units (floorEvidence). There is NO other escape hatch: a bar that must move is Craig's decision, made by
 * him in a PR that changes this contract, not a field a PR can set for itself.
 */
const { execFileSync } = require('child_process');

const CORPUS = 'reliability-corpus/real-world.json';
const STANDING_SRC = 'src/core/rule-standing.js';
const LEDGER = 'website/app/data/rule-standing.json';
const RANK = Object.freeze({ unproven: 0, warning: 1, proven: 2 });
// Higher = stricter, for every one of these.
const STRICTER_WHEN_HIGHER = Object.freeze(['MIN_JUDGED', 'PROVEN_BOUND', 'WARNING_BOUND', 'Z']);

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The judged false-positive verdicts that justify lowering `repo`'s floor: same
 * repo, a module, rule, file and line, `verdict: "false-positive"`, a reason, a
 * fixRef and a `checkedOn` (YYYY-MM-DD) on or after the base commit's date.
 * One unit is one (module, rule, file, line). Anything else is not evidence.
 */
function floorEvidence(repo, verdicts, baseDate) {
  const units = new Set();
  const text = (v) => typeof v === 'string' && v.trim() !== '';
  for (const v of verdicts || []) {
    if (!v || v.repo !== repo || v.verdict !== 'false-positive') continue;
    if (!text(v.module) || !text(v.rule) || !text(v.file) || !Number.isInteger(v.line)) continue;
    if (!text(v.reason) || !text(v.fixRef) || !text(v.checkedOn)) continue;
    if (!baseDate || !(v.checkedOn.slice(0, 10) >= baseDate)) continue;
    units.add(`${v.module}|${v.rule}|${v.file}|${v.line}`);
  }
  return units.size;
}

/**
 * `ctx` = { verdicts: every judged verdict at head, baseDate: 'YYYY-MM-DD' of the
 * base commit }. A floor may drop from N to M only with at least N - M judged
 * false-positive verdicts (floorEvidence); a raise never needs evidence; a
 * ceiling may only go down; removing a floor is never allowed. No allowlist.
 */
function compareCorpus(base, head, ctx = {}) {
  const out = [];
  const headBy = new Map((head.repos || []).map((r) => [r.name, r]));
  for (const b of base.repos || []) {
    const h = headBy.get(b.name);
    if (!h) { out.push(`corpus repo removed: ${b.name}`); continue; }
    const bMax = num(b.maxBlocking), hMax = num(h.maxBlocking);
    if (bMax !== null && (hMax === null || hMax > bMax)) out.push(`${b.name}: maxBlocking ceiling loosened ${bMax} -> ${hMax === null ? 'none' : hMax}`);
    const bMin = num(b.minBlocking), hMin = num(h.minBlocking);
    if (bMin === null || (hMin !== null && hMin >= bMin)) continue;
    if (hMin === null) { out.push(`${b.name}: minBlocking floor loosened ${bMin} -> none`); continue; }
    const need = bMin - hMin;
    const have = floorEvidence(b.name, ctx.verdicts, ctx.baseDate);
    if (have < need) out.push(`${b.name}: minBlocking floor loosened ${bMin} -> ${hMin} with ${have} judged false-positive verdict(s) dated on or after ${ctx.baseDate || 'the base commit'} for ${need} lost unit(s)`);
  }
  return out;
}

/** The numeric top-level `const NAME = <number>;` constants of rule-standing.js source. */
function parseConstants(src) {
  const out = {};
  for (const name of STRICTER_WHEN_HIGHER) {
    const m = new RegExp(`^const ${name} = (\\d+(?:\\.\\d+)?);`, 'm').exec(src);
    out[name] = m ? Number(m[1]) : null;
  }
  return out;
}

function compareConstants(base, head) {
  const out = [];
  for (const name of STRICTER_WHEN_HIGHER) {
    if (base[name] === null) continue;
    if (head[name] === null) out.push(`${name}: no longer readable as a top-level numeric constant (was ${base[name]})`);
    else if (head[name] < base[name]) out.push(`${name}: standing bar loosened ${base[name]} -> ${head[name]}`);
  }
  return out;
}

/**
 * A ledger's rules, or the reason it cannot be read. Fail closed: a missing or
 * non-array `rules` key, a row without a ruleId, or a standing string outside
 * RANK is a problem, never an empty list and never a skipped row.
 */
function ledgerRules(ledger, label) {
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.rules)) {
    return { rules: [], problems: [`${label} ledger: \`rules\` is missing or not an array (not comparable)`] };
  }
  const problems = [];
  for (const r of ledger.rules) {
    if (!r || typeof r.ruleId !== 'string') problems.push(`${label} ledger: a rule row has no ruleId`);
    else if (!Object.prototype.hasOwnProperty.call(RANK, r.standing)) problems.push(`${r.ruleId}: unknown standing ${JSON.stringify(r.standing)} in the ${label} ledger`);
  }
  return { rules: ledger.rules, problems };
}

function compareStanding(base, head) {
  const b0 = ledgerRules(base, 'base');
  const h0 = ledgerRules(head, 'head');
  const out = [...b0.problems, ...h0.problems];
  if (out.length) return out;
  const baseBy = new Map(b0.rules.map((r) => [r.ruleId, r]));
  for (const h of h0.rules) {
    const b = baseBy.get(h.ruleId);
    // A rule absent at the base had no bar to loosen: a control pair alone earns it warning (earnedStanding in
    // rule-standing.js), so that is its starting rank; proven still needs judged evidence.
    const bRank = b ? RANK[b.standing] : (h.controlPair ? RANK.warning : RANK.unproven);
    if (RANK[h.standing] <= bRank) continue;
    const bN = b ? b.n || 0 : 0;
    if (!((h.n || 0) > bN)) out.push(`${h.ruleId}: standing ${b ? b.standing : 'new'} -> ${h.standing} with no new judged evidence (n ${bN} -> ${h.n || 0})`);
  }
  return out;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
}

/**
 * The commit to judge against, or null (the caller reports NOT CHECKED).
 * Order: the PR base sha CI provides, then the merge-base with the main refs.
 */
function resolveBase(cwd, env = process.env) {
  const tryRev = (rev) => { try { return git(['rev-parse', '--verify', `${rev}^{commit}`], cwd).trim() || null; } catch { return null; } }; // error-ok — unresolvable is "not checked"
  for (const v of ['GATETEST_RATCHET_BASE', 'PR_BASE_SHA', 'GITHUB_BASE_SHA', 'GITHUB_EVENT_PULL_REQUEST_BASE_SHA']) {
    if (env[v]) { const sha = tryRev(env[v]); if (sha) return { sha, via: v }; }
  }
  for (const ref of ['origin/main', 'merjax/main', 'gluecron/main']) {
    try { const sha = git(['merge-base', 'HEAD', ref], cwd).trim(); if (sha) return { sha, via: `merge-base HEAD ${ref}` }; } catch { /* next ref */ } // error-ok — loop
  }
  return null;
}

function showAt(cwd, sha, file) {
  try { return git(['show', `${sha}:${file}`], cwd); } catch { return null; } // error-ok — absent at base is "not checked"
}

/** Commit date (YYYY-MM-DD) of `sha`, or null. */
function commitDate(cwd, sha) {
  try { return git(['show', '-s', '--format=%cs', sha], cwd).trim() || null; } catch { return null; } // error-ok — unknown date means no evidence is accepted
}

/** Every judged verdict in the tree at `cwd`: verdicts.json plus reliability-corpus/verdicts/*.json. */
function loadVerdicts(cwd) {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(cwd, 'reliability-corpus');
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const out = [...(read(path.join(dir, 'verdicts.json')).verdicts || [])];
  const sub = path.join(dir, 'verdicts');
  if (fs.existsSync(sub)) for (const f of fs.readdirSync(sub).filter((n) => n.endsWith('.json')).sort()) out.push(...(read(path.join(sub, f)).verdicts || []));
  return out;
}

module.exports = { floorEvidence, commitDate, loadVerdicts, CORPUS, STANDING_SRC, LEDGER, compareCorpus, parseConstants, compareConstants, compareStanding, resolveBase, showAt };
