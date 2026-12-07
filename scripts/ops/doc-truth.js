'use strict';

/**
 * Doc truth: checkers that fail when a living doc contradicts the code.
 * GT-P.2 part 2 (Craig 2026-10-26, decision D-7). tests/doc-truth.test.js and
 * the nightly docs audit (scripts/ops/docs-audit.js, GT-P.5) call these same functions.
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

const { workflowDir } = require('./workflow-dir');

const ROOT = path.join(__dirname, '..', '..');
const SYSTEMD_DIR = 'scripts/deploy/systemd';
// The web unit: bound to loopback on gatetest-1 (the old gatetest-web@ template, box 161, is gone).
const WEB_UNIT = 'infra/systemd/gatetest-web.service';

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
  const wfDir = workflowDir(root);
  for (const f of list(wfDir).filter((n) => n.endsWith('.yml'))) {
    const crons = workflowCrons(yaml.load(read(root, `${wfDir}/${f}`)));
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
const REF_RE = /(?:\.(?:merjax|gluecron)\/workflows\/|scripts\/deploy\/systemd\/)?[A-Za-z0-9._@-]+\.(?:yml|timer)\b/g; // retired-ok: compatibility workflow directory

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

/** The bind host the code uses: the web unit's `-H`, tick.sh's default base, and every `${*_HOST:-x}` / `GATETEST_TICK_BASE` default in the deploy scripts. */
function bindTruth(root = ROOT) {
  const unit = /-H\s+(\d+\.\d+\.\d+\.\d+)/.exec(read(root, WEB_UNIT));
  const tick = /GATETEST_TICK_BASE:-https?:\/\/(\d+\.\d+\.\d+\.\d+):(\d+)/.exec(read(root, 'scripts/deploy/tick.sh'));
  const defaults = {};
  // A name defaulted to two different hosts is recorded as the conflict, so the comparison below fails on it.
  const record = (name, host) => { defaults[name] = name in defaults && defaults[name] !== host ? `${defaults[name]}|${host}` : host; };
  const dir = path.join(root, 'scripts/deploy');
  for (const f of fs.readdirSync(dir).filter((n) => /\.(?:sh|js)$/.test(n))) {
    const text = read(root, `scripts/deploy/${f}`);
    if (f.endsWith('.sh')) for (const m of text.matchAll(/\$\{([A-Z_]*HOST):-(\d+\.\d+\.\d+\.\d+)\}/g)) record(m[1], m[2]);
    // `${GATETEST_TICK_BASE:-http://ip:port}` in shell, `env.GATETEST_TICK_BASE || 'http://ip:port'` in node: the drain scripts' defaults were once unchecked and named a host that was not there.
    for (const m of text.matchAll(/GATETEST_TICK_BASE(?::-|\s*\|\|\s*)['"]?https?:\/\/(\d+\.\d+\.\d+\.\d+):\d+/g)) record('GATETEST_TICK_BASE', m[1]);
  }
  return { unitHost: unit && unit[1], tickHost: tick && tick[1], tickPort: tick && tick[2], defaults };
}

const IP_RE = '(\\d{1,3}(?:\\.\\d{1,3}){3})';
// "binds", "listens on", "bound to": a statement about what IS. "bind" (no s) and "binding" are
// targets ("Target: bind 127.0.0.1", "Never bind 0.0.0.0"), so they are not here.
const BIND_VERB = '(?:binds|listens\\s+on|listening\\s+on|bound\\s+to)';
const BIND_NEGATED_RE = /\b(?:not|never|no longer|n't)\b[^.`]{0,25}$/i;

/**
 * Statements of the bind address: "the service binds `10.0.1.1:3000`", "listens on `ip:port`",
 * "bound to ip:port", an unbackticked "binds ip:port", and a `-H ip` flag (Next's host flag, how the
 * web unit sets it). A negated verb ("must not be bound to 0.0.0.0") is a rule, not a claim.
 */
function bindClaims(text) {
  const found = new Map();
  const add = (m, host, port, label) => {
    if (BIND_NEGATED_RE.test(text.slice(Math.max(0, m.index - 40), m.index))) return;
    found.set(m.index, { line: lineOf(text, m.index), host, port: port || null, text: label.replace(/\s+/g, ' ') });
  };
  for (const m of text.matchAll(new RegExp(`\\b${BIND_VERB}\\b[^\`]{0,80}\`${IP_RE}(?::(\\d+))?\``, 'gi'))) add(m, m[1], m[2], m[0]);
  for (const m of text.matchAll(new RegExp(`\\b${BIND_VERB}\\s+${IP_RE}(?::(\\d+))?(?!\\d|\\.\\d)`, 'gi'))) add(m, m[1], m[2], m[0]);
  for (const m of text.matchAll(new RegExp(`(?<=^|[\\s\`])-H\\s+${IP_RE}(?!\\d|\\.\\d)`, 'g'))) add(m, m[1], null, m[0]);
  return [...found.values()].sort((a, b) => a.line - b.line);
}

/** Documented `*_HOST` / `*_BASE` env defaults: table rows like "| `GATETEST_TICK_BASE` | `http://127.0.0.1:3000` |" (a bare address is read too). */
function bindDefaultClaims(text) {
  return proseLines(text).flatMap(({ n, text: l }) => {
    const m = /^\|\s*`([A-Z_]*(?:HOST|BASE))`\s*\|\s*`(?:https?:\/\/)?(\d+\.\d+\.\d+\.\d+)(?::\d+)?`/.exec(l);
    return m ? [{ line: n, name: m[1], host: m[2], text: l.slice(0, 80) }] : [];
  });
}

// A line naming another service ("Postgres listens on `127.0.0.1:5432`") states that service's
// address, not the web unit's: it is not a bind claim about the site (review of PR 7170).
const OTHER_SERVICE_RE = /\b(?:postgres(?:ql)?|redis|mysql|mariadb|mongo(?:db)?|memcached|clickhouse|garage|minio)\b/i;

function bindProblems(doc, text, truth) {
  const problems = [];
  const lines = text.split('\n');
  for (const c of bindClaims(text)) {
    if (OTHER_SERVICE_RE.test(lines[c.line - 1] || '')) continue;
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

const LINK_RE = /!?\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

/** Repo-relative path a markdown link target points at, or null for a URL, an anchor, a site route or a path that leaves the repo. */
function linkTargetPath(target, docDir) {
  if (/^(?:#|\/|[A-Za-z][\w+.-]*:)/.test(target) || PLACEHOLDER_RE.test(target)) return null;
  const rel = target.replace(/[#?].*$/, '');
  if (!rel) return null;
  const p = path.posix.normalize(path.posix.join(docDir || '.', rel)).replace(/\/$/, '');
  return p === '.' || p.startsWith('..') ? null : p;
}

/**
 * Repo-path citations outside fenced code: [{ line, cited, path }]. Two shapes: a backticked path,
 * and a markdown link `[x](path)` / `![x](path)` (a link target is resolved against `docDir`, the
 * doc's own directory, because that is what a renderer does). A one-segment backticked name that
 * ends in a known extension (`package.json`, `CLAUDE.md`, `deploy-on-box.sh`) is found by file name
 * anywhere in the tree (`bare`), like a unit name: a doc says `pull-deploy.sh` for scripts/deploy/pull-deploy.sh.
 * `topLevel` is the set of first segments in the tree.
 */
function citedPaths(text, topLevel, docDir = '') {
  const out = [];
  const seen = new Set();
  const push = (c) => { const k = `${c.line}|${c.path}`; if (!seen.has(k)) { seen.add(k); out.push(c); } };
  for (const { n, text: line } of proseLines(text)) {
    for (const m of line.matchAll(LINK_RE)) {
      const p = linkTargetPath(m[1], docDir);
      if (p && !DOMAIN_RE.test(p.split('/')[0])) push({ line: n, cited: m[1], path: p, link: true });
    }
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const cited = m[1].trim();
      if (/[\s*?<>{}$()|=\\,;~]|:\/\/|^[/@]|\.\.|^[A-Za-z][\w-]*:/.test(cited) || PLACEHOLDER_RE.test(cited)) continue;
      const p = cited.replace(/^\.\//, '').replace(/(?:::?[\w$.-]+|#.*)$/, '');
      const segs = p.split('/');
      if (segs.length === 1 && BARE_UNIT_RE.test(p)) { push({ line: n, cited, path: p, bare: true }); continue; }
      // `Next.js`, `Node.js`: a framework name, not a file (this repo's .js files are lowercase).
      if (segs.length === 1 && EXT_RE.test(p) && p.replace(EXT_RE, '') && !DOMAIN_RE.test(p) && !/^[A-Z][a-z0-9]*\.js$/.test(p)) { push({ line: n, cited, path: p, bare: true }); continue; }
      if (segs.length < 2 || DOMAIN_RE.test(segs[0])) continue;
      if (!topLevel.has(segs[0]) && !EXT_RE.test(segs[segs.length - 1])) continue;
      push({ line: n, cited, path: p });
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
  const dir = path.posix.dirname(String(doc).replace(/\\/g, '/'));
  return citedPaths(text, topLevel, dir === '.' ? '' : dir)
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

/* ------------------------------------------------------------------ the docs checked, and the shrink-only allow-lists */

/**
 * One definition for the nightly audit (scripts/ops/docs-audit.js) and tests/doc-truth.test.js:
 * which docs each checker reads, and the cited-path problems already known. Both callers apply
 * the lists the same way, so the audit cannot go red on a listed problem the test accepts.
 */
const CADENCE_DOCS = ['docs/ops/off-github.md', 'CLAUDE.md'];
const BIND_DOCS = ['CLAUDE.md', 'docs/ops/TALLRIG-ONBOARDING-MANIFEST.md', 'docs/deploy/PULL-DEPLOY.md'];

/** The living docs (docs/LIVING-DOCS.json) plus the three docs every session reads first. */
function livingPaths(root = ROOT) {
  return JSON.parse(read(root, 'docs/LIVING-DOCS.json')).docs.map((d) => d.path);
}
const citeDocs = (root = ROOT) => [...new Set([...livingPaths(root), 'CLAUDE.md', 'docs/DOCTRINE.md', 'docs/ENGINEERING_STANDARD.md'])];

/* Real doc bugs the check finds, each to be fixed and then deleted here. Empty since 2026-10-26: the first run found 3 (CLAUDE.md x2, PULL-DEPLOY.md) and they were fixed in the same PR. */
const KNOWN_STALE = [];

/* Dated 2026-10-26 (the 2026-10-27 additions are marked below). Not stale, not checkable here: another repo's file, a file the reader is told to create, a deleted file named as history, an illustration. */
const NOT_IN_THIS_TREE = [
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/workflow-token.ts:437', lines: [52], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md:264', lines: [52], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/run-timeouts.ts:29', lines: [53], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md:77', lines: [54, 152], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/local-composite-actions.ts:99', lines: [54, 152], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/__tests__/actions-runtime-compat.test.ts', lines: [55], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md', lines: [56, 128], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/repo-tokens.ts', lines: [57], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/uses-dispatch.ts:20', lines: [64, 152], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/workflow-dag.ts:41', lines: [71], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/push-workflow-sync.ts:285', lines: [72], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'scripts/run.sh', lines: [79], reason: 'the thin action in the Gluecron mirror repo' },
  { doc: 'docs/ops/off-github.md', cited: 'medic-heartbeat.yml', lines: [127], reason: 'a deleted workflow, named as history' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/RUNNER.md:69', lines: [151], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'docs/handoff/2026-10-14-gluecron-overnight.md:45', lines: [153], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'src/lib/workflow-run-webhook.ts', lines: [153], reason: 'other repo (Gluecron)' },
  { doc: 'docs/deploy/PULL-DEPLOY.md', cited: 'src/lib/deploy-token-api.ts', lines: [108], reason: 'other repo (Gluecron)' },
  { doc: 'docs/deploy/PULL-DEPLOY.md', cited: 'scripts/deploy/RECOVER_REQUEST', lines: [606], reason: 'a file the operator is told to commit to request a recovery' },
  { doc: 'integrations/marketplace/listing.md', cited: 'docs/GITHUB-MARKETPLACE-LISTING.md', lines: [4], reason: 'a deleted draft, named as history' },
  { doc: 'integrations/marketplace/listing.md', cited: 'docs/marketplace-listing.md', lines: [5], reason: 'a deleted draft, named as history' },
  { doc: 'integrations/marketplace/listing.md', cited: 'docs/marketplace/listing-draft.md', lines: [5], reason: 'a deleted draft, named as history' },
  { doc: 'docs/ops/WORK-CLAIMS.md', cited: 'src/lib/agent-multiplayer.ts', lines: [21], reason: 'other repo (Gluecron)' },
  { doc: 'CLAUDE.md', cited: 'docs/BUILD_BIBLE.md', lines: [384], reason: 'other repo (Vapron)' },
  { doc: 'CLAUDE.md', cited: 'src/hooks/post-receive.ts', lines: [385], reason: 'other repo (Gluecron.com)' },
  { doc: 'CLAUDE.md', cited: '.github/workflows/gatetest-gate.yml', lines: [407], reason: 'what the installer writes into a PROTECTED repo' },
  { doc: 'docs/DOCTRINE.md', cited: 'src/index.html', lines: [91], reason: 'an illustration of a substring false match' },
  { doc: 'docs/DOCTRINE.md', cited: 'src/latest/', lines: [106], reason: 'an illustration of a substring false match' },
  /* Dated 2026-10-27, found when citedPaths learned markdown links and one-segment file names (GT-P.5). */
  { doc: 'docs/ops/off-github.md', cited: 'BUILD_BIBLE.md:785', lines: [55], reason: 'other repo (Gluecron)' },
  { doc: 'docs/ops/off-github.md', cited: 'cli-version.txt', lines: [105], reason: 'the version pin in the thin action in the Gluecron mirror repo' },
  { doc: 'docs/ops/off-github.md', cited: 'mutation-run.json', lines: [133], reason: 'a report the mutation workflow writes while it runs; not committed' },
  { doc: 'docs/deploy/PULL-DEPLOY.md', cited: 'SHASUMS256.txt', lines: [438], reason: 'the checksum file inside a Node.js release download, not a repo file' },
  { doc: 'docs/BUILD-PLAN.md', cited: 'ESTATE_PLAN.md', lines: [93], reason: 'other repo (Tallrig)' },
  { doc: 'docs/BUILD-PLAN.md', cited: 'COMPUTE_TIER_2026-10-23.md', lines: [93], reason: 'other repo (Tallrig)' },
  { doc: 'CLAUDE.md', cited: 'GATETEST_HOOK.md', lines: [385], reason: 'other repo (Gluecron.com)' },
  { doc: 'docs/DOCTRINE.md', cited: 'apps.py', lines: [82], reason: 'a Django file name given as an example of an entrypoint, not a file here' },
  { doc: 'docs/DOCTRINE.md', cited: 'attestation.js', lines: [106], reason: 'an illustration of a substring false match' },
  { doc: 'docs/DOCTRINE.md', cited: 'inspect.js', lines: [106], reason: 'an illustration of a substring false match' },
];

const citeKey = (c) => `${c.doc}|${c.cited}`;
/** The allow-lists as diffAllowList wants them: [{ key, count }]. */
const allowedCitations = () => [...KNOWN_STALE, ...NOT_IN_THIS_TREE].map((e) => ({ key: citeKey(e), count: e.lines.length }));

module.exports = {
  ROOT, proseLines, expandField, cronCadence, workflowCrons, cadenceTruth, extractCadenceClaims, claimHolds, cadenceProblems,
  bindTruth, bindClaims, bindDefaultClaims, bindProblems, citedPaths, topLevelNames, brokenCitations, retiredTokens, findRetiredHits, diffAllowList,
  CADENCE_DOCS, BIND_DOCS, livingPaths, citeDocs, KNOWN_STALE, NOT_IN_THIS_TREE, citeKey, allowedCitations,
};
