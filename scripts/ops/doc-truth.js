'use strict';

/**
 * Doc truth: checkers that fail when a living doc contradicts the code.
 * GT-P.2 part 2 (Craig 2026-10-26, decision D-7). tests/doc-truth.test.js is
 * the caller today; the nightly docs audit (GT-P.5) calls the same functions.
 *
 * Every function is pure (text in, problems out) except the *Truth readers,
 * which read the code the docs describe. Expected values are READ from that
 * code, never typed (Doctrine #7). Each checker has a planted-contradiction
 * control in the test: the same function on a doc string with the lie in it.
 *
 * Three states (Doctrine #1): a claim whose subject cannot be resolved is
 * counted in `skipped`, never reported as true.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const WORKFLOW_DIR = '.gluecron/workflows';
const SYSTEMD_DIR = 'scripts/deploy/systemd';

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

function loadYaml() {
  // js-yaml ships transitively with eslint; same resolution as tests/gluecron-merge-gate.test.js.
  try { return require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { return require('js-yaml'); } // error-ok — fallback to the plain resolution
}

/** Lines of `text` outside fenced code blocks: [{ n, text }]. */
function proseLines(text) {
  const out = [];
  let fenced = false;
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return; }
    if (!fenced) out.push({ n: i + 1, text: line });
  });
  return out;
}

/* ------------------------------------------------------------------ 1. cadence */

function expandField(field, lo, hi) {
  const out = new Set();
  for (const part of String(field).split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const [a, b] = m[1] === '*' ? [lo, hi] : m[1].split('-').map(Number);
    const step = m[2] ? Number(m[2]) : 1;
    const end = m[1].includes('-') || m[1] === '*' ? b : m[2] ? hi : a;
    for (let v = a; v <= end; v += step) out.add(v);
  }
  return [...out].sort((x, y) => x - y);
}

/** What one 5-field cron means: fire times (minute of day), and whether dom/dow narrow it. */
function cronCadence(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, ho, , , dw] = [expandField(f[0], 0, 59), expandField(f[1], 0, 23), 0, 0, expandField(f[4], 0, 7)];
  if (!mi || !ho || !dw) return null;
  const fires = ho.flatMap((h) => mi.map((m) => h * 60 + m)).sort((a, b) => a - b);
  const weekdays = f[4] === '*' ? null : new Set(dw.map((d) => d % 7));
  const everyDay = f[2] === '*' && !weekdays;
  const gaps = fires.map((t, i) => (i + 1 < fires.length ? fires[i + 1] : fires[0] + 1440) - t);
  const even = everyDay && gaps.every((g) => g === gaps[0]);
  return { fires, weekdays, everyDay, intervalMin: even ? gaps[0] : null, weekly: f[2] === '*' && Boolean(weekdays) };
}

/** Cron strings from a parsed workflow's `on.schedule` (js-yaml reads a bare `on:` key as `true` too). */
function workflowCrons(doc) {
  const on = doc && (doc.on || doc[true]);
  const sched = on && typeof on === 'object' ? on.schedule : null;
  return Array.isArray(sched) ? sched.map((s) => s && s.cron).filter(Boolean) : [];
}

/** Cadence truth by name: workflows (.yml) and systemd timers, read from the tree. */
function cadenceTruth(root = ROOT) {
  const yaml = loadYaml();
  const truth = new Map();
  const list = (dir) => { try { return fs.readdirSync(path.join(root, dir)); } catch { return []; } }; // error-ok — a missing dir resolves nothing
  for (const f of list(WORKFLOW_DIR).filter((n) => n.endsWith('.yml'))) {
    const crons = workflowCrons(yaml.load(read(root, `${WORKFLOW_DIR}/${f}`)));
    truth.set(f, { crons: crons.map(cronCadence).filter(Boolean), raw: crons });
  }
  for (const f of list(SYSTEMD_DIR).filter((n) => n.endsWith('.timer'))) {
    const m = /^OnUnitActiveSec=(\d+)\s*min/m.exec(read(root, `${SYSTEMD_DIR}/${f}`));
    truth.set(f, { crons: [], timerMin: m ? Number(m[1]) : null, raw: [] });
  }
  return truth;
}

const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const CLAIM_RES = [
  [/\bevery (\d+)\s*(min(?:ute)?s?|h(?:ours?)?)\b/gi, (m) => ({ kind: 'interval', min: Number(m[1]) * (/^h/i.test(m[2]) ? 60 : 1) })],
  [/\b(\d{2}):(\d{2})\s*(?:UTC|Z)\b|\b(\d{2}):(\d{2})Z\b/g, (m) => ({ kind: 'time', min: Number(m[1] || m[3]) * 60 + Number(m[2] || m[4]) })],
  [/\b(nightly|daily|weekly|hourly)\b|\bevery night\b/gi, (m) => ({ kind: 'freq', word: (m[1] || 'nightly').toLowerCase() })],
  [/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\b/g, (m) => ({ kind: 'dow', day: DOW[m[1].toLowerCase()] })],
];
// A claim near one of these words describes what a schedule WAS; not checked (60 chars before, 30 after).
const HISTORY_RE = /\b(ran|was|were|became|until|old|used to|instead)\b/i;
// A sentence with one of these says a schedule was taken away; none of its cadence claims are checked.
const REMOVAL_RE = /\b(removed|deleted|dropped|no longer)\b/i;
const REF_RE = /(?:\.gluecron\/workflows\/|scripts\/deploy\/systemd\/)?[A-Za-z0-9._@-]+\.(?:yml|timer)\b/g;

/**
 * Cadence claims in a doc: [{ line, subject, kind, ..., text }]. `subject` is the workflow or timer
 * the claim is about: the nearest preceding reference that resolves to a file in `truth`, reset
 * at each sentence of prose (a table row keeps its subject: the row is about its workflow).
 * `skipped` lists claims left unchecked (no resolvable subject, or history wording).
 */
function extractCadenceClaims(text, truth) {
  const claims = [];
  const skipped = [];
  for (const { n, text: line } of proseLines(text)) {
    const isRow = line.trimStart().startsWith('|');
    const refs = [...line.matchAll(REF_RE)].map((m) => ({ at: m.index, end: m.index + m[0].length, name: path.basename(m[0]) }));
    const masked = refs.reduce((s, r) => s.slice(0, r.at) + ' '.repeat(r.end - r.at) + s.slice(r.end), line);
    for (const [re, build] of CLAIM_RES) {
      for (const m of masked.matchAll(re)) {
        const before = refs.filter((r) => r.end <= m.index);
        let subject = null;
        for (const r of before) {
          const sentenceBreak = !isRow && /\.\s+[A-Z*`(]/.test(line.slice(r.end, m.index));
          subject = sentenceBreak ? null : truth.has(r.name) ? r.name : isRow ? subject : null;
        }
        const end = m.index + m[0].length;
        const sentence = line.split(/\.\s+(?=[A-Z*`(])/).find((x) => line.indexOf(x) <= m.index && m.index < line.indexOf(x) + x.length) || line;
        const history = REMOVAL_RE.test(sentence) || HISTORY_RE.test(masked.slice(Math.max(0, m.index - 60), m.index)) || HISTORY_RE.test(masked.slice(end, end + 30));
        if (!subject || history) { skipped.push({ line: n, text: m[0], why: subject ? 'history wording' : 'no resolvable subject' }); continue; }
        claims.push({ line: n, subject, text: m[0], ...build(m) });
      }
    }
  }
  return { claims, skipped };
}

function claimHolds(claim, t) {
  const c = t.crons;
  switch (claim.kind) {
    case 'interval': return t.timerMin === claim.min || c.some((x) => x.intervalMin === claim.min);
    case 'time': return c.some((x) => x.fires.includes(claim.min));
    case 'dow': return c.some((x) => x.weekdays && x.weekdays.has(claim.day));
    case 'freq':
      if (claim.word === 'hourly') return c.some((x) => x.intervalMin === 60) || t.timerMin === 60;
      if (claim.word === 'weekly') return c.some((x) => x.weekly);
      return c.some((x) => x.everyDay && x.fires.length === 1);
    default: return false;
  }
}

/** Problems: claims that the named workflow's `on.schedule` (or timer) does not back. */
function cadenceProblems(doc, text, truth) {
  const { claims, skipped } = extractCadenceClaims(text, truth);
  const problems = claims
    .filter((c) => !claimHolds(c, truth.get(c.subject)))
    .map((c) => {
      const t = truth.get(c.subject);
      const has = t.raw.length ? `cron ${t.raw.join(' | ')}` : t.timerMin ? `timer ${t.timerMin} min` : 'no schedule';
      return { doc, line: c.line, claim: c.text, subject: c.subject, message: `${doc}:${c.line} says "${c.text}" of ${c.subject}, which has ${has}` };
    });
  return { problems, checked: claims.length, skipped: skipped.length, skippedClaims: skipped, subjects: [...new Set(claims.map((c) => c.subject))] };
}

/* ------------------------------------------------------------------ 2. bind address */

/** The bind host the code uses: the web unit's `-H`, tick.sh's default base, and every `${*_HOST:-x}` default. */
function bindTruth(root = ROOT) {
  const unit = /-H\s+(\d+\.\d+\.\d+\.\d+)/.exec(read(root, `${SYSTEMD_DIR}/gatetest-web@.service`));
  const tick = /GATETEST_TICK_BASE:-https?:\/\/(\d+\.\d+\.\d+\.\d+):(\d+)/.exec(read(root, 'scripts/deploy/tick.sh'));
  const defaults = {};
  const dir = path.join(root, 'scripts/deploy');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.sh'))) {
    for (const m of read(root, `scripts/deploy/${f}`).matchAll(/\$\{([A-Z_]*HOST):-(\d+\.\d+\.\d+\.\d+)\}/g)) defaults[m[1]] = m[2];
  }
  return { unitHost: unit && unit[1], tickHost: tick && tick[1], tickPort: tick && tick[2], defaults };
}

/** "the service binds `10.0.1.1:3000`" statements; "Target: bind 127.0.0.1" (a goal, no `s`) is not one. */
function bindClaims(text) {
  return [...text.matchAll(/\bbinds\b[^`]{0,80}`(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?`/g)]
    .map((m) => ({ line: lineOf(text, m.index), host: m[1], port: m[2] || null, text: m[0].replace(/\s+/g, ' ') }));
}

/** Documented `*_HOST` env defaults: table rows like "| `PULL_DEPLOY_BIND_HOST` | `10.0.1.1` |". */
function bindDefaultClaims(text) {
  return proseLines(text).flatMap(({ n, text: l }) => {
    const m = /^\|\s*`([A-Z_]*HOST)`\s*\|\s*`(\d+\.\d+\.\d+\.\d+)`/.exec(l);
    return m ? [{ line: n, name: m[1], host: m[2], text: l.slice(0, 80) }] : [];
  });
}

function bindProblems(doc, text, truth) {
  const problems = [];
  for (const c of bindClaims(text)) {
    const portBad = c.port && truth.tickPort && c.port !== truth.tickPort;
    if (c.host !== truth.unitHost || portBad) {
      problems.push({ doc, line: c.line, claim: c.text, message: `${doc}:${c.line} says the service binds ${c.host}${c.port ? `:${c.port}` : ''}; the unit binds ${truth.unitHost}${truth.tickPort ? `, tick.sh hits :${truth.tickPort}` : ''}` });
    }
  }
  for (const c of bindDefaultClaims(text)) {
    const actual = truth.defaults[c.name];
    if (actual !== c.host) problems.push({ doc, line: c.line, claim: c.name, message: `${doc}:${c.line} documents ${c.name} default ${c.host}; the script default is ${actual || '(not found)'}` });
  }
  return problems;
}

/* ------------------------------------------------------------------ 3. cited paths */

const EXT_RE = /\.(?:js|cjs|mjs|ts|tsx|json|md|ya?ml|sh|css|html|txt|service|timer|path|py|php|toml)$/;
// A bare unit or workflow file name (`gatetest-web.service`): found by file name anywhere in the tree.
const BARE_UNIT_RE = /^[A-Za-z0-9][\w@.-]*\.(?:service|timer|path|yml)$/;
const PLACEHOLDER_RE = /\b[vV]?X\.Y\.Z\b|\bYYYY\b|\bNNN\b/;
// Build and runtime output: absent from a checkout by design.
const GENERATED_RE = /(^|\/)(node_modules|\.next|\.git)(\/|$)/;
const DOMAIN_RE = /^[\w-]+(\.[\w-]+)*\.(com|io|ai|dev|org|net|app)$/i;

/** Backticked repo-path citations outside fenced code: [{ line, cited, path }]. `topLevel` is the set of first segments in the tree. */
function citedPaths(text, topLevel) {
  const out = [];
  for (const { n, text: line } of proseLines(text)) {
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const cited = m[1].trim();
      if (/[\s*?<>{}$()|=\\,;~]|:\/\/|^[/@]|\.\.|^[A-Za-z][\w-]*:/.test(cited) || PLACEHOLDER_RE.test(cited)) continue;
      const p = cited.replace(/^\.\//, '').replace(/(?:::?[\w$.-]+|#.*)$/, '');
      const segs = p.split('/');
      if (segs.length === 1 && BARE_UNIT_RE.test(p)) { out.push({ line: n, cited, path: p, bare: true }); continue; }
      if (segs.length < 2 || DOMAIN_RE.test(segs[0])) continue;
      if (!topLevel.has(segs[0]) && !EXT_RE.test(segs[segs.length - 1])) continue;
      out.push({ line: n, cited, path: p });
    }
  }
  return out;
}

const topLevelNames = (root = ROOT) => new Set(fs.readdirSync(root));

/** Base names of every tracked file (what a bare `unit.service` citation can mean). */
function trackedBasenames(root = ROOT) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  return new Set(out.split('\0').filter(Boolean).map((f) => path.basename(f)));
}

/** True when git ignores the path (a generated or runtime file: absent from a checkout by design). */
function gitIgnored(root, p) {
  try { execFileSync('git', ['check-ignore', '-q', p], { cwd: root, stdio: 'ignore' }); return true; } catch { return false; } // error-ok — exit 1 means not ignored
}

/** Citations whose path is not in the tree and is not generated output. `exists` and `generated` are injectable for the control. */
function brokenCitations(doc, text, {
  root = ROOT, topLevel = topLevelNames(root), basenames = null,
  exists = (p) => (p.includes('/') ? fs.existsSync(path.join(root, p)) : (basenames = basenames || trackedBasenames(root)).has(p.replace(/@[^@.]+\./, '@.'))),
  generated = (p) => GENERATED_RE.test(p) || gitIgnored(root, p),
} = {}) {
  return citedPaths(text, topLevel)
    .filter((c) => !exists(c.path) && !generated(c.path))
    .map((c) => ({ doc, line: c.line, cited: c.cited, message: `${doc}:${c.line} cites \`${c.cited}\`, which is not in the tree` }));
}

/* ------------------------------------------------------------------ 4. retired names */

/** Retired-list entries that apply to `platform` (no scope, or a scope naming it), compiled. */
function retiredTokens(retired, platform = 'gatetest') {
  return retired
    .filter((e) => !e.scope || e.scope.includes(platform))
    .map((e) => ({ id: e.id, re: new RegExp(e.regex, `${e.flags}g`), replacement: e.replacement }));
}

/** Every retired token on every line of one file; `retired-ok:` skips a line, an ARCHIVED SNAPSHOT first line skips the file. */
function findRetiredHits(rel, source, tokens) {
  if (/archived\s+snapshot/i.test(source.split('\n', 1)[0] || '')) return [];
  const hits = [];
  source.split(/\r?\n/).forEach((line, i) => {
    if (line.includes('retired-ok:')) return;
    for (const t of tokens) {
      t.re.lastIndex = 0;
      for (const m of line.matchAll(t.re)) hits.push({ file: rel, line: i + 1, id: t.id, text: m[0], replacement: t.replacement, src: line.trim().slice(0, 140) });
    }
  });
  return hits;
}

/* ------------------------------------------------------------------ shrink-only allow-lists */

/**
 * Compare what a checker observed with a dated allow-list. `allowed` is [{ key, count }]. Returns
 * `unlisted` (observed more times than allowed: a NEW problem) and `stale` (allowed more times
 * than observed: the doc was fixed, so the entry must be deleted). An allow-list can only shrink.
 */
function diffAllowList(observedKeys, allowed) {
  const seen = new Map();
  for (const k of observedKeys) seen.set(k, (seen.get(k) || 0) + 1);
  const room = new Map(allowed.map((a) => [a.key, a.count]));
  const unlisted = [];
  for (const [k, n] of seen) if (n > (room.get(k) || 0)) unlisted.push(`${k} (x${n - (room.get(k) || 0)})`);
  const stale = [];
  for (const [k, n] of room) if ((seen.get(k) || 0) < n) stale.push(`${k} (x${n - (seen.get(k) || 0)})`);
  return { unlisted, stale };
}

module.exports = {
  ROOT, proseLines, expandField, cronCadence, workflowCrons, cadenceTruth, extractCadenceClaims, claimHolds, cadenceProblems,
  bindTruth, bindClaims, bindDefaultClaims, bindProblems, citedPaths, topLevelNames, brokenCitations, retiredTokens, findRetiredHits, diffAllowList,
};
