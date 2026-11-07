// =============================================================================
// A lazily created table is never read before its schema is ensured.
//
// Defect class (PR 7749): GET /api/admin/feedback read feedback_events in a
// Promise.all BEFORE awaiting ensureFeedbackSchema(), so the first request on a
// fresh database returned 500 ("relation does not exist"). 7749 fixed that one
// route; this test finds the whole class mechanically.
//
//   1. Tables: every `CREATE TABLE IF NOT EXISTS <t>` inside a function whose
//      name starts ensure*/init* (function name -> tables, per file).
//   2. Accessors: every SQL literal (tagged template, .query() argument, or a
//      string that starts with a SQL verb) that reads or writes <t>, outside
//      the creating function itself.
//   3. Each access must be covered: an ensure for <t> awaited earlier in the
//      accessing function (or an enclosing one), or every call site of that
//      function covered the same way. An access whose enclosing function is
//      called from a Promise.all/allSettled that also holds the ensure is a
//      race, not a cover.
// Pure text analysis: no database. Control pair at the bottom runs the same
// analyzer over fixture strings.
// =============================================================================
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'website/app');
const EXT = /\.(js|ts|tsx|mjs|cjs)$/;
const SKIP = new Set(['node_modules', '.next']);
// The provisioning step docs/ops/TALLRIG-ONBOARDING-MANIFEST.md makes REQUIRED on a new database.
// What it creates exists before any request; the lazy class is the tables it does not.
const PROVISIONING = /\/api\/db\/init\/route\.ts$/;
const ANON = '(anonymous)';
const ENTRY = /\/(?:route|page|layout)\.(?:ts|tsx|js|mjs)$/;
// The defect is a request that FAILS (a throw, or a 5xx) because the table is not there yet.
// A reader whose catch absorbs the failure into a degraded answer, or names the missing table
// (SQLSTATE 42P01, "does not exist"), does not fail the request, so no ensure is owed before it.
const FAILS_REQUEST = /\bthrow\b|status\s*:\s*5\d\d|\b50[0-4]\b/;
const MISSING_TABLE = /42P01|undefined_table|does not exist|isMissingTable|tables? (?:are |is )?not (?:yet )?(?:initiali[sz]ed|created)/i;
// The tightened exemption: the handler says "not checked"/"unknown" (the third state), or
// creates the table itself. Swallowing the error into an empty answer is not enough.
const NOT_CHECKED = /not[_ -]?checked|notChecked|['"]unknown['"]|status\s*[:=]\s*unknown/i;
const CREATES_INLINE = /CREATE\s+TABLE|\bensure\w*\s*\(/i;
const SQL_VERB = /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|TRUNCATE|ALTER|DROP|CREATE)\b/i;
const TABLE_REF = /\b(?:FROM|INTO|UPDATE|JOIN|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)/gi;
const CREATE_REF = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)/gi;

// Blank comments, strings and regexes out of the code (positions preserved) and
// return the string/template literals separately.
function tokenize(src) {
  const out = src.split('');
  const lits = [];
  const blank = (a, b) => { for (let k = a; k < b; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  const stack = []; // open template literal frames: brace depth to resume at
  let i = 0, depth = 0, last = '';
  const readQuoted = (q) => {
    const s = i; i += 1;
    while (i < src.length && src[i] !== q && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
    i += 1; lits.push({ start: s, text: src.slice(s + 1, i - 1), tagged: false }); blank(s, i);
  };
  const readTemplate = (tagged) => {
    const s = i; let text = ''; i += 1;
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '$' && src[i + 1] === '{') {
        lits.push({ start: s, text, tagged }); blank(s, i + 2); stack.push(depth); depth += 1; i += 2; return true;
      }
      text += src[i]; i += 1;
    }
    i += 1; lits.push({ start: s, text, tagged }); blank(s, i); return false;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const s = i; while (i < src.length && src[i] !== '\n') i += 1; blank(s, i); continue; }
    if (c === '/' && src[i + 1] === '*') { const s = i; i = src.indexOf('*/', i + 2); i = i < 0 ? src.length : i + 2; blank(s, i); continue; }
    if (c === '"' || c === "'") { readQuoted(c); last = '"'; continue; }
    if (c === '`') { const tagged = /[\w$)\]]/.test(src[i - 1] || ''); readTemplate(tagged); last = '"'; continue; }
    if (c === '/' && /[(,=:[!&|?{};\n]|^$/.test(last) ) {
      const s = i; i += 1; let cls = false;
      while (i < src.length && src[i] !== '\n' && (cls || src[i] !== '/')) { if (src[i] === '\\') i += 1; else if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false; i += 1; }
      i += 1; blank(s, i); last = '"'; continue;
    }
    if (c === '{') depth += 1;
    if (c === '}') {
      depth -= 1;
      if (stack.length && stack[stack.length - 1] === depth) { stack.pop(); out[i] = ' '; if (readTemplate(false)) continue; last = '"'; continue; }
    }
    if (!/\s/.test(c)) last = c;
    i += 1;
  }
  return { code: out.join(''), lits };
}

function matchClose(code, open) {
  const o = code[open], cl = o === '(' ? ')' : o === '{' ? '}' : ']';
  let d = 0;
  for (let k = open; k < code.length; k += 1) {
    if (code[k] === o) d += 1;
    else if (code[k] === cl && (d -= 1) === 0) return k;
  }
  return -1;
}

// Where a function body opens after its parameter list closes at `close`: past a TS
// return type (which may hold type literals and generics), or -1 for an arrow with an
// expression body (its end is then the end of the statement).
function bodyOpen(code, close) {
  let i = close + 1, prev = ')', angle = 0;
  for (; i < code.length && i < close + 600; i += 1) {
    const c = code[i];
    if (/\s/.test(c)) continue;
    if (c === '<') angle += 1;
    else if (c === '>' && code[i - 1] !== '=') angle -= 1;
    else if (c === '{' && angle <= 0) {
      if (/[:|&<,(]/.test(prev) && prev !== ')') { i = matchClose(code, i); prev = '}'; continue; }
      return i;
    } else if (c === ';' && angle <= 0) return -2;
    else if (c === '=' && code[i + 1] === '>') { i += 1; prev = '>'; if (/^\s*\{/.test(code.slice(i + 1, i + 40))) continue; return -1; }
    prev = c;
  }
  return -2;
}

function statementEnd(code, from) {
  let d = 0;
  for (let k = from; k < code.length; k += 1) {
    const c = code[k];
    if ('([{'.includes(c)) d += 1;
    else if (')]}'.includes(c)) { d -= 1; if (d < 0) return k; }
    else if ((c === ';' || c === ',') && d === 0) return k;
  }
  return code.length;
}

// Every named function: { name, start, bodyStart, end }.
function functionsOf(code) {
  const fns = [];
  const add = (name, from) => {
    const open = code.indexOf('(', from);
    if (open < 0 || code.slice(from, open).includes('=>')) return;
    const close = matchClose(code, open);
    if (close < 0) return;
    const b = bodyOpen(code, close);
    if (b === -2) return;
    if (b === -1) {
      const arrow = code.indexOf('=>', close) + 2;
      fns.push({ name, start: from, bodyStart: arrow, end: statementEnd(code, arrow) });
      return;
    }
    const end = matchClose(code, b);
    if (end > 0) fns.push({ name, start: from, bodyStart: b, end });
  };
  for (const m of code.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*[(<]/g)) add(m[1], m.index);
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b[^(]*)?(?=\()/g)) add(m[1], m.index + m[0].length);
  // Anonymous arrows (callbacks, object-literal members): they run later than their text, but
  // an ensure inside one runs before the reads that follow it in the same arrow.
  for (const m of code.matchAll(/=>\s*/g)) {
    const at = m.index + m[0].length;
    const end = code[at] === '{' ? matchClose(code, at) : statementEnd(code, at);
    if (end > 0) fns.push({ name: ANON, start: m.index, bodyStart: at, end });
  }
  return fns;
}

const callNames = (code) => new Set([...code.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
// The catch of the try block around `pos`, if any, as source text (innermost first).
const catchesAround = (f, pos) => {
  const out = [];
  for (const m of f.code.matchAll(/\btry\s*\{/g)) {
    const open = m.index + m[0].length - 1, end = matchClose(f.code, open);
    if (pos <= open || pos >= end) continue;
    const c = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(f.code.slice(end + 1, end + 80));
    if (!c) continue;
    const cOpen = end + c[0].length;
    out.push(f.src.slice(cOpen, matchClose(f.code, cOpen)));
  }
  return out;
};
// Old rule (PR 7815): any catch that does not throw or 5xx. Kept only to print what the tightening removed.
const toleratedLoosely = (f, pos) => catchesAround(f, pos).some((h) => MISSING_TABLE.test(h) || !FAILS_REQUEST.test(h));
// Current rule: the handler reports the third state or creates the table.
const toleratesMissing = (f, pos) => catchesAround(f, pos).some((h) => !/\bthrow\b/.test(h) && (NOT_CHECKED.test(h) || CREATES_INLINE.test(h)));

// --- await scope -----------------------------------------------------------------------
// Start of the statement-level expression holding the call at `at`: skips `await` and `obj.` prefixes.
const callPrefix = (code, at) => /(?:\bawait\s*\(?\s*)?(?:[\w$]+\s*(?:\?\.|\.)\s*)*$/.exec(code.slice(Math.max(0, at - 120), at));
const closeParenBack = (code, close) => {
  let d = 0;
  for (let k = close; k >= 0; k -= 1) {
    if (code[k] === ')') d += 1;
    else if (code[k] === '(' && (d -= 1) === 0) return k;
  }
  return -1;
};
// Is the statement at `at` guarded by a condition (if/else/loop without braces, &&, ||, ?:)?
const conditional = (code, at) => {
  const before = code.slice(0, at - callPrefix(code, at)[0].length).replace(/\s+$/, '');
  const last = before[before.length - 1];
  if (last && '&|?:'.includes(last) && !before.endsWith('{')) return !/[;{}]$/.test(before);
  if (/\belse$/.test(before)) return true;
  if (last === ')') {
    const open = closeParenBack(before, before.length - 1);
    return open > 0 && /\b(?:if|while|for)\s*$/.test(before.slice(0, open));
  }
  return false;
};
// Innermost { } block holding `at`.
const blockAt = (code, at, from) => {
  let best = null;
  for (let k = from; k < at; k += 1) {
    if (code[k] !== '{') continue;
    const e = matchClose(code, k);
    if (e > at && (!best || k > best[0])) best = [k, e];
  }
  return best;
};
// Does an ensure call at `at` (inside function scope `sc`) run, awaited and unconditionally, before `pos`?
// An arrow passed as an argument to a function that ensures the table (a request wrapper that opens the
// database, ensures, then runs the callback) runs after that ensure.
const passedToEnsurer = (f, arrow, names) => {
  let d = 0;
  for (let k = arrow.start - 1; k >= 0; k -= 1) {
    if (f.code[k] === ')') d += 1;
    else if (f.code[k] === '(' && (d -= 1) < 0) {
      const callee = /([\w$]+)\s*$/.exec(f.code.slice(Math.max(0, k - 60), k));
      return !!callee && names.includes(callee[1]);
    }
  }
  return false;
};
const awaitedInScope = (f, sc, at, pos, literal = false) => {
  const code = f.code;
  if (!literal && conditional(code, at)) return false;
  let blk = blockAt(code, at, sc.bodyStart) || [sc.bodyStart, sc.end];
  // The memo idiom `if (!ready) { await ensure(); ready = true; }`: the block exists to run the ensure once,
  // so what it ensured holds after it.
  for (;;) {
    const cond = /\bif\s*\(([^()]*)\)\s*$/.exec(code.slice(Math.max(0, blk[0] - 120), blk[0]));
    const body = code.slice(blk[0], blk[1]);
    const ids = cond ? (cond[1].match(/[A-Za-z_$][\w$]*/g) || []) : [];
    if (!ids.some((id) => new RegExp(`(?<![\\w$.])${id.replace(/\$/g, '\\$')}\\s*=(?!=)`).test(body))) break;
    const outer = blockAt(code, blk[0], sc.bodyStart) || [sc.bodyStart, sc.end];
    if (outer[0] === blk[0]) break;
    blk = outer;
  }
  // A try body whose catch always leaves (return/throw) either finishes or ends the request, so what it
  // ensured holds for the code after it.
  for (;;) {
    const tryEnd = blk[1];
    const c = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(code.slice(tryEnd + 1, tryEnd + 80));
    if (!c || !/\btry\s*$/.test(code.slice(0, blk[0])) || !/\b(?:return|throw)\b/.test(f.src.slice(tryEnd + c[0].length, matchClose(code, tryEnd + c[0].length)))) break;
    const outer = blockAt(code, blk[0], sc.bodyStart) || [sc.bodyStart, sc.end];
    if (outer[0] === blk[0]) break;
    blk = outer;
  }
  if (pos > blk[1]) return false; // the ensure sat in a branch that closed before the access
  if (literal) return /\bawait\s+[\w$.]+\s*\(?\s*$/.test(code.slice(Math.max(0, at - 80), at));
  const pre = callPrefix(code, at)[0];
  if (/\bawait/.test(pre)) return true;
  if (/\bawait\s+[\w$.]+\s*\(\s*$/.test(code.slice(Math.max(0, at - pre.length - 60), at - pre.length))) return true; // await wrap(ensure())
  const head = code.slice(Math.max(0, at - pre.length - 80), at - pre.length);
  const assigned = /(?:const|let|var)\s+([\w$]+)\s*=\s*$/.exec(head) || /\b([\w$]+)\s*=\s*$/.exec(head);
  if (assigned && new RegExp(`\\bawait\\s+${assigned[1].replace(/\$/g, '\\$')}\\b|\\b${assigned[1].replace(/\$/g, '\\$')}\\s*\\.\\s*then\\b`).test(code.slice(at, pos))) return true;
  // inside an awaited Promise.all that has finished before the access
  return f.par.some(([o, e]) => at > o && at < e && e < pos && /\bawait\s+Promise\s*\.\s*\w+\s*$/.test(code.slice(Math.max(0, o - 40), o)));
};

const parallelRanges = (code) => [...code.matchAll(/\bPromise\s*\.\s*(?:all|allSettled|race)\s*\(/g)]
  .map((m) => [m.index + m[0].length - 1, matchClose(code, m.index + m[0].length - 1)]);

function analyze(files) {
  const info = files.map(({ file, src }) => {
    const { code, lits } = tokenize(src);
    const fns = functionsOf(code).map((x) => ({ ...x, key: `${file}#${x.name === ANON ? ANON + x.start : x.name}`, file }));
    return { file, src, code, fns, lits: lits.filter((l) => l.tagged || SQL_VERB.test(l.text)), par: parallelRanges(code),
      line: (pos) => src.slice(0, pos).split('\n').length };
  });
  const byFile = new Map(info.map((f) => [f.file, f]));
  const chainAt = (f, pos) => f.fns.filter((x) => pos >= x.bodyStart && pos <= x.end).sort((a, b) => b.bodyStart - a.bodyStart);

  // The files a file can call into: itself and every module its import specifiers resolve to.
  const specsOf = (f) => [...f.src.matchAll(/(?:require\(|\bfrom\s+|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const reach = new Map(info.map((f) => {
    const specs = specsOf(f);
    const hit = info.filter((x) => x === f || specs.some((s) => {
      const stem = x.file.replace(EXT, '').replace(/\/index$/, '');
      if (s.startsWith('.')) return path.resolve(path.dirname(f.file), s.replace(EXT, '')) === stem;
      const clean = s.replace(/^@\//, '').replace(EXT, '');
      return stem.endsWith('/' + clean);
    }));
    return [f, hit];
  }));
  const callable = new Map(info.map((f) => {
    const m = new Map();
    for (const x of reach.get(f)) for (const fn of x.fns.filter((y) => y.name !== ANON)) m.set(fn.name, (m.get(fn.name) || []).concat(fn.key));
    return [f, m];
  }));

  // 1. creators: the ensure*/init* function around each CREATE TABLE IF NOT EXISTS.
  const ens = new Map(); // fn key -> Set(tables it creates, directly or through what it calls)
  const inline = []; // CREATE TABLE in a function not named ensure*/init*: it covers its own reads, defines no lazy table
  const creates = []; // { f, pos, table, fn }
  for (const f of info) {
    for (const l of f.lits) {
      for (const m of l.text.matchAll(CREATE_REF)) {
        const fn = chainAt(f, l.start).find((x) => /^(ensure|init)/i.test(x.name));
        if (!fn) { inline.push({ f, pos: l.start, table: m[1].toLowerCase() }); continue; }
        ens.set(fn.key, (ens.get(fn.key) || new Set()).add(m[1].toLowerCase()));
        creates.push({ f, pos: l.start, table: m[1].toLowerCase() });
      }
    }
  }
  const creators = [...ens.keys()];
  // 2. ensurers: anything that calls a creator (transitively) has ensured the table by the time it returns.
  const calls = new Map(info.flatMap((f) => f.fns.map((fn) => [fn.key, [...callNames(f.code.slice(fn.bodyStart, fn.end))]
    .flatMap((n) => callable.get(f).get(n) || [])])));
  for (let changed = true; changed;) {
    changed = false;
    for (const [key, callees] of calls) {
      for (const c of callees) for (const t of ens.get(c) || []) {
        const have = ens.get(key) || ens.set(key, new Set()).get(key);
        if (!have.has(t)) { have.add(t); changed = true; }
      }
    }
  }
  const provisioned = new Set();
  for (const f of info.filter((x) => PROVISIONING.test(x.file))) {
    for (const l of f.lits) for (const m of l.text.matchAll(CREATE_REF)) provisioned.add(m[1].toLowerCase());
    for (const fn of f.fns) for (const t of ens.get(fn.key) || []) provisioned.add(t);
  }
  const tables = new Set(creates.map((c) => c.table).filter((t) => !provisioned.has(t)));
  const ensurerNames = (f, table) => [...callable.get(f)].filter(([, keys]) => keys.some((k) => ens.get(k)?.has(table))).map(([n]) => n);

  // 3. accesses: SQL naming a lazily created table. A SQL constant counts at each use of the constant.
  const accesses = [];
  for (const f of info) {
    for (const l of f.lits) {
      for (const m of l.text.matchAll(TABLE_REF)) {
        const t = m[1].toLowerCase();
        if (!tables.has(t)) continue;
        const chain = chainAt(f, l.start);
        const decl = !chain.length && /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\(?\s*$/.exec(f.code.slice(Math.max(0, l.start - 80), l.start));
        if (!decl) { accesses.push({ f, pos: l.start, table: t, chain }); continue; }
        for (const u of f.code.matchAll(new RegExp(`(?<![\\w$.])${decl[1]}(?![\\w$])`, 'g'))) {
          if (u.index < l.start - 80 || u.index > l.start) accesses.push({ f, pos: u.index, table: t, chain: chainAt(f, u.index) });
        }
      }
    }
  }
  const parallel = (f, a, b) => f.par.some(([o, e]) => a > o && a < e && b > o && b < e);
  // Is `table` created or ensured, in sequence, before `pos` by the time control reaches it in `chain`?
  const ensuredBefore = (f, chain, pos, table) => {
    const names = ensurerNames(f, table);
    const re = names.length ? new RegExp(`(?<![\\w$])(?:${names.join('|')})\\s*\\(`, 'g') : null;
    for (const sc of chain) {
      if (sc.name === ANON && passedToEnsurer(f, sc, names)) return true;
      for (const c of creates.concat(inline).filter((x) => x.f === f && x.table === table && x.pos > sc.bodyStart && x.pos < pos)) {
        if (awaitedInScope(f, sc, c.pos, pos, true)) return true;
      }
      for (const m of re ? f.code.slice(sc.bodyStart, pos).matchAll(re) : []) {
        const at = sc.bodyStart + m.index;
        if (!parallel(f, at, pos) && awaitedInScope(f, sc, at, pos)) return true;
      }
    }
    return false;
  };
  const callersOf = (fn) => info.filter((f) => reach.get(f).includes(byFile.get(fn.file)))
    .flatMap((f) => [...f.code.matchAll(new RegExp(`(?<![\\w$])${fn.name}\\s*\\(`, 'g'))]
      .filter((m) => !(f.file === fn.file && m.index >= fn.start && m.index <= fn.bodyStart))
      .map((m) => ({ f, pos: m.index })));
  // Returns null when covered, else where control can arrive with no ensure behind it.
  const uncovered = (f, chain, pos, table, seen) => {
    if (ensuredBefore(f, chain, pos, table)) return null;
    if (toleratedLoosely(f, pos)) tolerated.loose.add(site);
    if (toleratesMissing(f, pos)) { tolerated.tight.add(site); return null; }
    const fn = chain.find((x) => x.name !== ANON);
    const here = `${path.relative(ROOT, f.file)}:${f.line(pos)}`;
    if (!fn) return here;
    if (seen.has(fn.key)) return null; // a cycle adds no new entry point
    seen.add(fn.key);
    const sites = callersOf(fn);
    if (!sites.length) {
      if (ENTRY.test(f.file)) return `${here} (${fn.name} is a route or page entry)`;
      unreached.add(fn.key); // a library function nothing in website/app calls: not reachable, so not judged
      return null;
    }
    for (const c of sites) {
      const bad = uncovered(c.f, chainAt(c.f, c.pos), c.pos, table, seen);
      if (bad) return bad;
    }
    return null;
  };
  const raced = (a) => {
    const names = ensurerNames(a.f, a.table);
    if (!names.length) return false;
    const re = new RegExp(`(?<![\\w$])(?:${names.join('|')})\\s*\\(`);
    return a.f.par.some(([o, e]) => a.pos > o && a.pos < e && re.test(a.f.code.slice(o, e)));
  };
  const unreached = new Set();
  const tolerated = { loose: new Set(), tight: new Set() };
  let site = '';
  const offenders = [];
  for (const a of accesses) {
    const where = `${path.relative(ROOT, a.f.file)}:${a.f.line(a.pos)}`;
    const fn = (a.chain.find((x) => x.name !== ANON) || { name: '(module scope)' }).name;
    site = `${where} ${a.table}`;
    if (raced(a)) offenders.push(`${where} ${a.table} read in ${fn} inside a Promise.all that also runs its ensure`);
    else {
      const bad = uncovered(a.f, a.chain, a.pos, a.table, new Set());
      if (bad) offenders.push(`${where} ${a.table} accessed in ${fn}, reached with no ensure first at ${bad}`);
    }
  }
  return { tables, provisioned, accesses, offenders, unreached, tolerated, ensures: creators };
}

function listAppFiles(dir = APP) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP.has(e.name)) return [];
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return listAppFiles(p);
    return EXT.test(e.name) ? [p] : [];
  });
}

describe('lazy schema first: control pair on fixtures', () => {
  const run = (src) => analyze([{ file: '/fx/route.js', src }]).offenders;
  const ENSURE = 'async function ensureT(sql) { await sql`CREATE TABLE IF NOT EXISTS widgets (id int)`; }\n';
  it('read before ensure is flagged', () => {
    assert.equal(run(`${ENSURE}async function list(sql) { return sql\`SELECT * FROM widgets\`; }\nasync function route(sql) { return list(sql); }`).length, 1);
  });
  it('ensure then read is clean', () => {
    assert.deepEqual(run(`${ENSURE}async function list(sql) { await ensureT(sql); return sql\`SELECT * FROM widgets\`; }`), []);
  });
  it('ensure in the caller before the call is clean', () => {
    assert.deepEqual(run(`${ENSURE}async function list(sql) { return sql\`SELECT * FROM widgets\`; }\nasync function route(sql) { await ensureT(sql); return list(sql); }`), []);
  });
  it('Promise.all([ensure(), read()]) is flagged', () => {
    const offs = run(`${ENSURE}async function route(sql) { const [, rows] = await Promise.all([ensureT(sql), sql\`SELECT * FROM widgets\`]); return rows; }`);
    assert.equal(offs.length, 1);
    assert.match(offs[0], /Promise\.all/);
  });
  it('a handler that absorbs the failure into a degraded answer owes no ensure; one that 500s does', () => {
    const body = (catchBody) => `${ENSURE}async function route(sql) { try { return await sql\`SELECT * FROM widgets\`; } catch (e) { ${catchBody} } }`;
    assert.deepEqual(run(body('return { status: "not_checked" };')), []);
    assert.equal(run(body('return Response.json({ error: 1 }, { status: 500 });')).length, 1);
    assert.equal(run(body('throw e;')).length, 1);
  });
  it('an ensure that is called but not awaited does not count', () => {
    const offs = run(`${ENSURE}async function route(sql) { ensureT(sql); return sql\`SELECT * FROM widgets\`; }`);
    assert.equal(offs.length, 1);
    assert.deepEqual(run(`${ENSURE}async function route(sql) { const p = ensureT(sql); await p; return sql\`SELECT * FROM widgets\`; }`), []);
    assert.deepEqual(run(`${ENSURE}async function route(sql) { await ensureT(sql); return sql\`SELECT * FROM widgets\`; }`), []);
  });
  it('an ensure awaited only inside a branch does not count', () => {
    const read = 'return sql`SELECT * FROM widgets`;';
    assert.equal(run(`${ENSURE}async function route(sql, a) { if (a) { await ensureT(sql); } ${read} }`).length, 1);
    assert.equal(run(`${ENSURE}async function route(sql, a) { if (a) await ensureT(sql); ${read} }`).length, 1);
    assert.equal(run(`${ENSURE}async function route(sql, a) { a && await ensureT(sql); ${read} }`).length, 1);
    assert.deepEqual(run(`${ENSURE}async function route(sql, a) { if (a) { await ensureT(sql); ${read} } }`), []);
    assert.deepEqual(run(`${ENSURE}async function route(sql, a) { if (a) { log(); } await ensureT(sql); ${read} }`), []);
  });
  it('an ensure in a try whose catch leaves holds after the try; one whose catch carries on does not', () => {
    const body = (h) => `${ENSURE}async function route(sql) { try { await ensureT(sql); } catch (e) { ${h} } return sql\`SELECT * FROM widgets\`; }`;
    assert.deepEqual(run(body('return null;')), []);
    assert.deepEqual(run(body('throw e;')), []);
    assert.equal(run(body('log(e);')).length, 1);
  });
  it('the memo idiom, an awaited wrapper and a callback to an ensuring wrapper count; a bare flag check does not', () => {
    const read = 'return sql`SELECT * FROM widgets`;';
    assert.deepEqual(run(`${ENSURE}let ready = false; async function route(sql) { if (!ready) { await ensureT(sql); ready = true; } ${read} }`), []);
    assert.equal(run(`${ENSURE}async function route(sql, ready) { if (!ready) { await ensureT(sql); } ${read} }`).length, 1);
    assert.deepEqual(run(`${ENSURE}async function route(sql) { await withTimeout(ensureT(sql)); ${read} }`), []);
    assert.deepEqual(run(`${ENSURE}async function open(cb) { await ensureT(1); return cb(1); }\nasync function route() { return open((sql) => sql\`SELECT * FROM widgets\`); }`), []);
  });
  it('a catch tolerates a missing table only when it says not-checked or creates the table', () => {
    const body = (h) => `${ENSURE}async function route(sql) { try { return await sql\`SELECT * FROM widgets\`; } catch (e) { ${h} } }`;
    assert.equal(run(body('return [];')).length, 1);
    assert.equal(run(body('console.warn(e); return null;')).length, 1);
    assert.deepEqual(run(body('return { status: "not_checked" };')), []);
    assert.deepEqual(run(body('await ensureT(sql); return [];')), []);
  });
  it('a table the required db/init step provisions is not judged', () => {
    const init = { file: '/fx/api/db/init/route.ts', src: 'export async function POST(sql) { await sql`CREATE TABLE IF NOT EXISTS widgets (id int)`; }' };
    const reader = { file: '/fx/route.js', src: `${ENSURE}async function route(sql) { return sql\`SELECT * FROM widgets\`; }` };
    assert.deepEqual(analyze([init, reader]).offenders, []);
  });
  it('a read in a comment, a string, or another table is not an access', () => {
    assert.deepEqual(run(`${ENSURE}// SELECT * FROM widgets\nconst m = 'failed to read from widgets';\nasync function r(sql) { return sql\`SELECT 1 FROM gadgets\`; }`), []);
  });
});

describe('lazy schema first: website/app', () => {
  const files = listAppFiles().map((file) => ({ file, src: fs.readFileSync(file, 'utf8') }));
  const result = analyze(files);
  it('finds the lazily created tables and their accessors (positive control)', () => {
    console.log(`lazy tables: ${result.tables.size} (+${result.provisioned.size} provisioned by db/init, not judged), creator functions: ${result.ensures.length}, accessors: ${result.accesses.length}, unreached library functions (not judged): ${result.unreached.size}, tolerated by a not-checked catch: ${result.tolerated.tight.size} (the loose 7815 rule tolerated ${result.tolerated.loose.size})`);
    // feedback_events (batch 2) and admin_auth_attempts (batch 3b) left the inventory: the migration
    // runner owns them. A converted store's table must never come back as lazy.
    assert.ok(!result.tables.has('feedback_events'), 'a converted store\'s table must not be inventoried as lazy');
    assert.ok(!result.tables.has('admin_auth_attempts'), 'a converted store\'s table must not be inventoried as lazy');
    // Derived, not typed: every table the still-allow-listed app files create must be seen, either as
    // lazy or as provisioned by db/init. The set shrinks with each batch and is empty after stage 3b.
    const { DDL_ALLOW_LIST, statementsOf, schemaNames } = require('./helpers/ddl-extract');
    const lazyFiles = DDL_ALLOW_LIST.filter((f) => f.startsWith('website/app/') && !/(api\/db\/init\/|schema\.sql$|control\/migrate)/.test(f));
    const expected = schemaNames(lazyFiles.flatMap((f) => statementsOf(f).map((st) => st.sql))).tables;
    for (const t of expected) assert.ok(result.tables.has(t) || result.provisioned.has(t), `${t} must be inventoried`);
    assert.ok(result.accesses.length >= [...result.tables].length, 'inventory collapsed: a lazy table with no accessor seen');
  });
  it('the original defect is caught in real code: a lazy creator planted beside real reads is flagged (positive control)', () => {
    // After stage 3b no app store creates its own table, so the real-code control plants one: the real
    // secrets/store-pg.js reads admin_step_up_attempts with no ensure of a lazy creator before them, and the
    // analyzer must flag those reads once a lazy creator (an ensure* function) for that table is planted.
    const route = path.join(APP, 'lib/secrets/store-pg.js');
    const src = fs.readFileSync(route, 'utf8');
    assert.ok(/admin_step_up_attempts/.test(src), 'the real file must still read admin_step_up_attempts');
    const planted = 'async function ensurePlanted(sql) { await sql`CREATE TABLE IF NOT EXISTS admin_step_up_attempts (id int)`; }\n';
    const mutated = files.map((f) => (f.file === route ? { file: f.file, src: planted + src } : f));
    const offenders = analyze(mutated).offenders.filter((o) => o.includes('lib/secrets/store-pg.js'));
    assert.ok(offenders.length >= 1, 'an admin_step_up_attempts read with no ensure before it must be flagged');
    assert.deepEqual(analyze(files).offenders.filter((o) => o.includes('lib/secrets/store-pg.js')), [], 'control: the unplanted file is clean');
  });
  it('no access reads a lazily created table before its schema is ensured', () => {
    assert.deepEqual(result.offenders, [], `\n${result.offenders.join('\n')}`);
  });
});
