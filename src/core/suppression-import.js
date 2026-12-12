'use strict';
/**
 * Competitor suppression importer (GT-C.25): reads .snyk, .semgrepignore and the
 * Sonar suppressions in sonar-project.properties, and returns equivalent
 * .gatetestignore lines (and expiring accepted-risk records).
 *
 * Every imported suppression EXPIRES (GT-C.25): a source's own date wins (Snyk
 * `expires`); an entry with none gets today + `expiresDays` (default 90, max 365),
 * written as the ignore line's `until=YYYY-MM-DD` mute option (ignore-file.js, GT-C.15).
 * Re-running never duplicates a line and never extends one already in the file.
 *
 * Doctrine #1: every source entry ends up in exactly one of `ignoreLines`,
 * `acceptedRisks`, `inline` (NOSONAR, honoured in place) or `notChecked` with a
 * reason. Nothing is dropped silently. Pure analysis; apply() is the only writer.
 */
const fs = require('fs');
const path = require('path');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { WALK_EXCLUDE_SET } = require('./walk-excludes');
const { ACCEPTED_RISKS_RELPATH, DEFAULT_OVERRIDE_DAYS, addDays, loadAcceptedRisks, saveAcceptedRisks } = require('./accept-risk');
const { splitMute } = require('./ignore-file');

// Sonar rule keys with a one-to-one GateTest module (module-wide, scoped by the resource glob).
const SONAR_RULE_MODULES = Object.freeze({ S2068: 'secrets', S6418: 'secrets' });
const SOURCE_EXT = /\.(js|jsx|ts|tsx|mjs|cjs|java|kt|py|go|cs|php|rb|swift|scala|c|cc|cpp|h)$/i;
const MAX_FILES = 20000;
const MAX_EXPIRES_DAYS = 365;

function read(root, rel) {
  try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } // error-ok: absent source is reported as absent
}

/** A gitignore-style pattern as one .gatetestignore path glob, or a reason it cannot be. */
function toGlob(raw) {
  let p = raw.trim();
  if (!p) return { reason: 'empty pattern' };
  if (p.startsWith('!')) return { reason: 'negated pattern: .gatetestignore has no un-ignore' };
  if (p.startsWith(':')) return { reason: 'directive (e.g. :include) has no GateTest equivalent' };
  const anchored = p.startsWith('/');
  p = p.replace(/^\/+/, '');
  const dir = p.endsWith('/');
  p = p.replace(/\/+$/, '');
  if (!p) return { reason: 'pattern selects nothing' };
  if (/[@\s]/.test(p)) return { reason: 'pattern contains "@" or whitespace, which the ignore grammar cannot carry' };
  if (!anchored && !p.includes('/') && !p.startsWith('**')) p = `**/${p}`;
  return { glob: dir || !/[*?]/.test(p.split('/').pop()) && !p.split('/').pop().includes('.') ? `${p}/**` : p };
}

/** The in-repo YAML AST (js-yaml is dev-only and not shipped) as plain objects, scalars kept as strings. */
function toPlain(node) {
  if (!node) return null;
  if (node.type === 'map') {
    const o = {};
    for (const [k, v] of Object.entries(node.map)) o[k] = toPlain(v);
    return o;
  }
  if (node.type === 'seq') return node.items.map(toPlain);
  return node.value === '' || node.value === '~' || node.value === 'null' ? null : node.value;
}

function importSnyk(text, out) {
  let doc;
  try {
    const docs = parseYamlDocuments(text);
    doc = (docs.length ? toPlain(docs[0]) : null) || {};
    if (typeof doc !== 'object' || Array.isArray(doc)) throw new Error('top level is not a mapping');
  } catch (e) {
    out.notChecked.push({ source: '.snyk', entry: '(whole file)', reason: `unparseable YAML: ${String(e.message).split('\n')[0]}` });
    return;
  }
  const ex = doc.exclude || {};
  for (const g of [].concat(ex.global || [], ex.code || [])) {
    const r = toGlob(String(g));
    if (r.glob) out.ignoreLines.push({ source: '.snyk', line: r.glob, comment: 'snyk exclude' });
    else out.notChecked.push({ source: '.snyk', entry: `exclude ${g}`, reason: r.reason });
  }
  for (const [id, paths] of Object.entries(doc.ignore || {})) {
    for (const item of Array.isArray(paths) ? paths : []) {
      for (const [pth, meta] of Object.entries(item || {})) {
        snykEntry(id, pth, meta || {}, out);
      }
    }
  }
}

const DAY_MS = 86400000;

/**
 * A Snyk `expires` as the mute's `until` date. THE RULE (UTC): the value is read as an instant (a
 * date alone, or a time with no zone, is UTC) and `until` is its UTC calendar date. A mute lasts
 * through the whole of its `until` day, so an instant later than midnight UTC maps to the day
 * BEFORE (the mute never outlasts the source); midnight UTC, which is how Snyk writes a picked
 * date, and a bare date map to that date. Returns { until } or { error }.
 */
function parseSnykDate(raw) {
  const s = String(raw).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(s);
  if (!m) return { error: `"${s.slice(0, 40)}" is not a date (expected YYYY-MM-DD or an ISO 8601 time)` };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1970 || day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return { error: `"${s.slice(0, 40)}" is not a real calendar date` };
  if (m[4] === undefined) return { until: s.slice(0, 10) };
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] || 0) > 59) return { error: `"${s.slice(0, 40)}" has an impossible time of day` };
  let zone = m[8] ? m[8].toUpperCase() : 'Z';
  if (zone !== 'Z') {
    const z = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone);
    if (Number(z[2]) > 23 || Number(z[3] || 0) > 59) return { error: `"${s.slice(0, 40)}" has an impossible zone offset` };
    zone = `${z[1]}${z[2]}:${z[3] || '00'}`;
  }
  const ms = Date.parse(`${s.slice(0, 10)}T${m[4]}:${m[5]}:${m[6] || '00'}${m[7] || ''}${zone}`);
  if (Number.isNaN(ms)) return { error: `"${s.slice(0, 40)}" is not a readable time` };
  const midnight = Math.floor(ms / DAY_MS) * DAY_MS;
  return { until: new Date(ms === midnight ? midnight : midnight - DAY_MS).toISOString().slice(0, 10) };
}

/** The package a Snyk path is keyed on: its last `>` segment without a `@version` (the runner's id carries the bare name). */
function snykPackage(pth) {
  const last = String(pth).split('>').pop().trim();
  const at = last.lastIndexOf('@');
  return at > 0 ? last.slice(0, at) : last;
}

/** Add an imported Snyk record once per target. A second path to the same target keeps the EARLIER expiry (never extends) and is named. */
function addSnykOnce(list, key, rec, out, entry) {
  const prior = list.find((r) => r.source === '.snyk' && r[key] === rec[key]);
  if (!prior) { list.push(rec); return; }
  const earlier = !prior.until || (rec.until && rec.until < prior.until) ? rec.until : prior.until;
  const kept = earlier || 'no expiry';
  prior.until = earlier;
  out.notChecked.push({ source: '.snyk', entry, reason: `another .snyk path already imports ${rec[key]}; the earlier expiry (${kept}) is kept, so this path adds no separate mute` });
}

function snykEntry(id, pth, meta, out) {
  const reason = String(meta.reason || 'no reason given').replace(/\s+/g, ' ').trim();
  const entry = `${id} (path ${pth})`;
  let expires = null;
  let clamped = '';
  if (meta.expires) {
    const d = parseSnykDate(meta.expires);
    if (d.error) {
      out.notChecked.push({ source: '.snyk', entry, reason: `Snyk expiry ${d.error}; the entry was not imported (an unreadable date would mute without an end) and the finding stays visible` });
      return;
    }
    expires = d.until;
    const limit = addDays(out.now, MAX_EXPIRES_DAYS);
    if (expires > limit) { clamped = ` (source date ${expires} capped to ${MAX_EXPIRES_DAYS} days)`; expires = limit; }
  }
  const note = `snyk ignore: ${reason}${clamped}`;
  if (!/^(CVE-\d{4}-\d+|GHSA(-[a-z0-9]{4}){3})$/i.test(id)) {
    out.notChecked.push({ source: '.snyk', entry, reason: `Snyk advisory id ${id} has no GateTest equivalent (cve-feed keys on CVE/GHSA ids), so it was not imported; the finding stays visible${expires ? ` (it expired ${expires})` : ''}` });
    return;
  }
  const pkg = snykPackage(pth);
  if (!expires) {
    addSnykOnce(out.ignoreLines, 'line', { source: '.snyk', line: `cve-feed:advisory:${id}`, comment: note }, out, entry);
    return;
  }
  if (Date.parse(`${expires}T23:59:59Z`) < out.now.getTime()) {
    out.notChecked.push({ source: '.snyk', entry, reason: `Snyk ignore expired ${expires}; importing it would mute the finding permanently, so it was not imported and the finding stays visible` });
    return;
  }
  if (!pkg || pkg === '*') { // no package to key an accepted risk on: an advisory-wide ignore line that carries the source's own date
    addSnykOnce(out.ignoreLines, 'line', { source: '.snyk', line: `cve-feed:advisory:${id}`, comment: note, until: expires }, out, entry);
    return;
  }
  // Runner override ids are `${module}:${check name}` (runner.js), and the module name is cveFeed.
  addSnykOnce(out.acceptedRisks, 'id', { source: '.snyk', id: `cveFeed:cve-feed:advisory:${id}:${pkg}`, reason, until: expires, by: 'import-suppressions' }, out, entry);
}

function importSemgrep(text, out) {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const r = toGlob(line);
    if (r.glob) out.ignoreLines.push({ source: '.semgrepignore', line: r.glob, comment: `semgrepignore ${line}` });
    else out.notChecked.push({ source: '.semgrepignore', entry: line, reason: r.reason });
  }
}

function parseProps(text) {
  const props = {};
  for (const raw of text.replace(/\\\r?\n\s*/g, '').split(/\r?\n/)) {
    const m = /^\s*([^#!=:\s][^=:]*?)\s*[=:]\s*(.*?)\s*$/.exec(raw);
    if (m) props[m[1]] = m[2];
  }
  return props;
}

function importSonar(text, out) {
  const props = parseProps(text);
  for (const g of String(props['sonar.exclusions'] || '').split(',').filter((s) => s.trim())) {
    const r = toGlob(g);
    if (r.glob) out.ignoreLines.push({ source: 'sonar-project.properties', line: r.glob, comment: `sonar.exclusions ${g.trim()}` });
    else out.notChecked.push({ source: 'sonar-project.properties', entry: `sonar.exclusions ${g}`, reason: r.reason });
  }
  const prefix = 'sonar.issue.ignore.multicriteria';
  for (const id of String(props[prefix] || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const rule = props[`${prefix}.${id}.ruleKey`];
    const res = props[`${prefix}.${id}.resourceKey`];
    const entry = `${id}: ruleKey=${rule} resourceKey=${res}`;
    if (!rule || !res) { out.notChecked.push({ source: 'sonar-project.properties', entry, reason: 'multicriteria entry lacks ruleKey or resourceKey' }); continue; }
    const g = toGlob(res);
    if (!g.glob) { out.notChecked.push({ source: 'sonar-project.properties', entry, reason: g.reason }); continue; }
    if (rule === '*') { out.ignoreLines.push({ source: 'sonar-project.properties', line: g.glob, comment: `sonar multicriteria ${id}: all rules` }); continue; }
    const mod = SONAR_RULE_MODULES[rule.split(':').pop()];
    if (mod) out.ignoreLines.push({ source: 'sonar-project.properties', line: `${mod}@${g.glob}`, comment: `sonar multicriteria ${id}: ${rule}` });
    else out.notChecked.push({ source: 'sonar-project.properties', entry, reason: `Sonar rule ${rule} has no mapped GateTest module:rule` });
  }
}

/** //NOSONAR counts per file. GateTest honours NOSONAR line-wide in place (foreign-markers.js), so these need no ignore line. */
function countNoSonar(root) {
  const counts = {};
  let seen = 0;
  const walk = (dir) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } // error-ok: unreadable dir contributes no count
    for (const e of ents) {
      if (seen > MAX_FILES) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!WALK_EXCLUDE_SET.has(e.name)) walk(full); continue; }
      if (!e.isFile() || !SOURCE_EXT.test(e.name)) continue;
      seen++;
      let n = 0;
      try { n = (fs.readFileSync(full, 'utf8').match(/\bNOSONAR\b/g) || []).length; } catch { continue; } // error-ok: unreadable file is skipped
      if (n) counts[path.relative(root, full).split(path.sep).join('/')] = n;
    }
  };
  walk(root);
  return { counts, truncated: seen > MAX_FILES };
}

/** Give every ignore line its expiry and its final text. The source's date wins; otherwise today + days. */
function stamp(out, days) {
  const fallback = addDays(out.now, days);
  for (const l of out.ignoreLines) {
    l.untilSource = l.until ? 'source' : 'default';
    l.until = l.until || fallback;
    const why = `${l.comment} (imported ${addDays(out.now, 0)})`.replace(/["\r\n]+/g, ' ').slice(0, 120);
    l.text = `${l.line} until=${l.until} reason="${why}"`;
  }
}

function analyze(root, { now = new Date(), expiresDays = DEFAULT_OVERRIDE_DAYS } = {}) {
  const out = { now: new Date(now), expiresDays, sources: [], ignoreLines: [], acceptedRisks: [], notChecked: [], inline: {}, truncated: false };
  const jobs = [['.snyk', importSnyk], ['.semgrepignore', importSemgrep], ['sonar-project.properties', importSonar]];
  for (const [rel, fn] of jobs) {
    const text = read(root, rel);
    if (text === null) continue;
    out.sources.push(rel);
    fn(text, out);
  }
  const ns = countNoSonar(root);
  out.inline = ns.counts;
  out.truncated = ns.truncated;
  if (ns.truncated) out.notChecked.push({ source: 'NOSONAR', entry: '(file walk)', reason: `stopped after ${MAX_FILES} files; NOSONAR counts are partial` });
  if (!out.sources.length) out.notChecked.push({ source: 'all', entry: '(none)', reason: 'no .snyk, .semgrepignore or sonar-project.properties found: nothing was imported' });
  stamp(out, expiresDays);
  return out;
}

/** One existing .gatetestignore line by its target (mute options cut off), with the state of its expiry. */
function existingTargets(root, now) {
  const map = new Map();
  for (const raw of (read(root, '.gatetestignore') || '').split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    const m = splitMute(t);
    let state = 'has no expiry (it never expires)';
    if (m.error) state = 'has an unreadable expiry (it mutes nothing)';
    else if (m.expiresMs !== null) state = m.expiresMs <= now.getTime() ? `expired ${m.until} (it mutes nothing)` : `expires ${m.until}`;
    if (!map.has(m.body)) map.set(m.body, state);
  }
  return map;
}

/** What apply() would add: lines whose target is not already in .gatetestignore, risks not already recorded; `kept` is what was found and left alone. */
function plan(root, result) {
  const existing = existingTargets(root, result.now || new Date());
  const seen = new Set();
  const add = [];
  const kept = [];
  for (const l of result.ignoreLines) {
    if (seen.has(l.line)) continue;
    seen.add(l.line);
    if (existing.has(l.line)) { kept.push({ line: l.line, state: existing.get(l.line) }); continue; }
    add.push(`# imported from ${l.source}: ${l.comment}`, l.text);
  }
  const have = new Set(loadAcceptedRisks(root).map((r) => r.id));
  const risks = result.acceptedRisks.filter((r) => !have.has(r.id));
  return { ignoreAdd: add, risksAdd: risks, kept };
}

function diffText(p) {
  const out = [];
  if (p.ignoreAdd.length) out.push('--- .gatetestignore', ...p.ignoreAdd.map((l) => `+ ${l}`));
  if (p.risksAdd.length) out.push(`--- ${ACCEPTED_RISKS_RELPATH}`, ...p.risksAdd.map((r) => `+ ${r.id} until ${r.until} (${r.reason})`));
  return out.join('\n');
}

function apply(root, p) {
  if (p.ignoreAdd.length) {
    const file = path.join(root, '.gatetestignore');
    const cur = read(root, '.gatetestignore') || '';
    fs.writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${p.ignoreAdd.join('\n')}\n`);
  }
  if (p.risksAdd.length) {
    const recs = p.risksAdd.map(({ source: _s, ...r }) => ({ ...r, created: new Date().toISOString().slice(0, 10) }));
    saveAcceptedRisks(root, [...loadAcceptedRisks(root), ...recs]);
  }
}

/** `--expires-days N` / `--expires-days=N`: a positive integer, capped at 365. Returns { days, capped } or { error }. */
function parseExpiresDays(argv) {
  const i = argv.findIndex((a) => a === '--expires-days' || a.startsWith('--expires-days='));
  if (i < 0) return { days: DEFAULT_OVERRIDE_DAYS, capped: false };
  const raw = argv[i].includes('=') ? argv[i].slice(argv[i].indexOf('=') + 1) : argv[i + 1];
  if (!/^[1-9]\d{0,8}$/.test(String(raw))) return { error: `--expires-days needs a positive whole number of days (got "${raw === undefined ? '' : raw}"); nothing was imported` };
  const n = Number(raw);
  return { days: Math.min(n, MAX_EXPIRES_DAYS), capped: n > MAX_EXPIRES_DAYS };
}

/** The CLI body. Returns { code, text }. Exit 0 when something imported or there was nothing to import cleanly; 1 when nothing could be read; 2 on a bad flag. */
function run(root, { dryRun = false, json = false, now = new Date(), expiresDays = DEFAULT_OVERRIDE_DAYS, capped = false } = {}) {
  const result = analyze(root, { now, expiresDays });
  const p = plan(root, result);
  if (!dryRun) apply(root, p);
  const imported = result.ignoreLines.length + result.acceptedRisks.length;
  const payload = { dryRun, expiresDays, expiresDaysCapped: capped, sources: result.sources, imported, ignoreLines: result.ignoreLines.map(({ source, line, comment, until, untilSource, text }) => ({ source, line, comment, until, untilSource, text })), acceptedRisks: result.acceptedRisks, kept: p.kept, notChecked: result.notChecked, inline: result.inline, wrote: !dryRun && (p.ignoreAdd.length > 0 || p.risksAdd.length > 0), diff: diffText(p) };
  const code = result.sources.length ? 0 : 1;
  if (json) return { code, text: JSON.stringify(payload, null, 2) };
  const lines = [`import-suppressions${dryRun ? ' (dry run, nothing written)' : ''}: ${result.sources.join(', ') || 'no sources'}`, `  imported ${imported} (each expires: the source's date, else ${expiresDays} days from today${capped ? `; --expires-days was capped at ${MAX_EXPIRES_DAYS}` : ''}), NOT CHECKED ${result.notChecked.length}, inline NOSONAR in ${Object.keys(result.inline).length} file(s) (honoured in place)`];
  if (payload.diff) lines.push(payload.diff);
  for (const k of p.kept) lines.push(`  KEPT ${k.line}: already in .gatetestignore and ${k.state}; not changed`);
  for (const n of result.notChecked) lines.push(`  NOT CHECKED [${n.source}] ${n.entry}: ${n.reason}`);
  return { code, text: lines.join('\n') };
}

const USAGE = [
  'Usage: gatetest import-suppressions [--dry-run] [--json] [--expires-days N]',
  '',
  '  Reads .snyk, .semgrepignore and sonar-project.properties in the current directory and',
  '  writes each suppression as an expiring .gatetestignore line (or accepted risk).',
  '  --dry-run         print what would be written; write nothing',
  '  --json            machine-readable output',
  '  --expires-days N  lifetime of an entry with no date of its own: 1-365, default 90',
  '  -h, --help        print this help and change nothing',
].join('\n');

/** The CLI entry: argv after the subcommand. Never throws; a bad flag is exit 2 with the reason. */
function runCli(root, argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { code: 0, text: USAGE };
  const d = parseExpiresDays(argv);
  if (d.error) return { code: 2, text: `import-suppressions: ${d.error}` };
  return run(root, { dryRun: argv.includes('--dry-run'), json: argv.includes('--json'), expiresDays: d.days, capped: d.capped });
}

module.exports = { analyze, plan, apply, run, runCli, parseExpiresDays, toGlob, parseProps, SONAR_RULE_MODULES };
