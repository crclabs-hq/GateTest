'use strict';
/**
 * Competitor suppression importer (GT-C.25): reads .snyk, .semgrepignore and the
 * Sonar suppressions in sonar-project.properties, and returns equivalent
 * .gatetestignore lines (and expiring accepted-risk records).
 *
 * Doctrine #1: every source entry ends up in exactly one of `ignoreLines`,
 * `acceptedRisks`, `inline` (NOSONAR, honoured in place) or `notChecked` with a
 * reason. Nothing is dropped silently. Pure analysis; apply() is the only writer.
 */
const fs = require('fs');
const path = require('path');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { WALK_EXCLUDE_SET } = require('./walk-excludes');
const { ACCEPTED_RISKS_RELPATH, loadAcceptedRisks, saveAcceptedRisks } = require('./accept-risk');

// Sonar rule keys with a one-to-one GateTest module (module-wide, scoped by the resource glob).
const SONAR_RULE_MODULES = Object.freeze({ S2068: 'secrets', S6418: 'secrets' });
const SOURCE_EXT = /\.(js|jsx|ts|tsx|mjs|cjs|java|kt|py|go|cs|php|rb|swift|scala|c|cc|cpp|h)$/i;
const MAX_FILES = 20000;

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

function snykEntry(id, pth, meta, out) {
  const reason = String(meta.reason || 'no reason given').replace(/\s+/g, ' ').trim();
  const expires = meta.expires ? String(meta.expires).slice(0, 10) : null;
  const entry = `${id} (path ${pth})`;
  if (!/^(CVE-\d{4}-\d+|GHSA(-[a-z0-9]{4}){3})$/i.test(id)) {
    out.notChecked.push({ source: '.snyk', entry, reason: `Snyk advisory id ${id} has no GateTest equivalent (cve-feed keys on CVE/GHSA ids), so it was not imported; the finding stays visible${expires ? ` (it expired ${expires})` : ''}` });
    return;
  }
  const pkg = String(pth).split('>').pop().trim();
  if (!expires) {
    out.ignoreLines.push({ source: '.snyk', line: `cve-feed:advisory:${id}`, comment: `snyk ignore: ${reason}` });
    return;
  }
  if (Date.parse(`${expires}T23:59:59Z`) < Date.now()) {
    out.notChecked.push({ source: '.snyk', entry, reason: `Snyk ignore expired ${expires}; importing it would mute the finding permanently, so it was not imported and the finding stays visible` });
    return;
  }
  if (!pkg || pkg === '*') {
    out.notChecked.push({ source: '.snyk', entry, reason: `Snyk ignore expires ${expires} but names no package path; a GateTest expiring mute is keyed to one package, and a permanent ignore line would drop the expiry, so it was not imported` });
    return;
  }
  // Runner override ids are `${module}:${check name}` (runner.js), and the module name is cveFeed.
  out.acceptedRisks.push({ source: '.snyk', id: `cveFeed:cve-feed:advisory:${id}:${pkg}`, reason, until: expires, by: 'import-suppressions' });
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

function analyze(root) {
  const out = { sources: [], ignoreLines: [], acceptedRisks: [], notChecked: [], inline: {}, truncated: false };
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
  return out;
}

/** What apply() would add: lines not already in .gatetestignore, risks not already recorded. */
function plan(root, result) {
  const existing = new Set((read(root, '.gatetestignore') || '').split(/\r?\n/).map((l) => l.trim()));
  const seen = new Set();
  const add = [];
  for (const l of result.ignoreLines) {
    if (existing.has(l.line) || seen.has(l.line)) continue;
    seen.add(l.line);
    add.push(`# imported from ${l.source}: ${l.comment}`, l.line);
  }
  const have = new Set(loadAcceptedRisks(root).map((r) => r.id));
  const risks = result.acceptedRisks.filter((r) => !have.has(r.id));
  return { ignoreAdd: add, risksAdd: risks };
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

/** The CLI body. Returns { code, text }. Exit 0 only when something imported or there was nothing to import cleanly; 1 when nothing could be read. */
function run(root, { dryRun = false, json = false } = {}) {
  const result = analyze(root);
  const p = plan(root, result);
  if (!dryRun) apply(root, p);
  const imported = result.ignoreLines.length + result.acceptedRisks.length;
  const payload = { dryRun, sources: result.sources, imported, ignoreLines: result.ignoreLines, acceptedRisks: result.acceptedRisks, notChecked: result.notChecked, inline: result.inline, wrote: !dryRun && (p.ignoreAdd.length > 0 || p.risksAdd.length > 0), diff: diffText(p) };
  const code = result.sources.length ? 0 : 1;
  if (json) return { code, text: JSON.stringify(payload, null, 2) };
  const lines = [`import-suppressions${dryRun ? ' (dry run, nothing written)' : ''}: ${result.sources.join(', ') || 'no sources'}`, `  imported ${imported}, NOT CHECKED ${result.notChecked.length}, inline NOSONAR in ${Object.keys(result.inline).length} file(s) (honoured in place)`];
  if (payload.diff) lines.push(payload.diff);
  for (const n of result.notChecked) lines.push(`  NOT CHECKED [${n.source}] ${n.entry}: ${n.reason}`);
  return { code, text: lines.join('\n') };
}

module.exports = { analyze, plan, apply, run, toGlob, parseProps, SONAR_RULE_MODULES };
