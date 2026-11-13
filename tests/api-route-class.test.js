'use strict';

/**
 * API-HARDEN, the class and not the instances (Forbidden 15 and 16, Doctrine 4).
 *
 *  1. No route handler may return an error's own text to the caller
 *     (`err.message`, `error.message`, `String(err)`) in a response body. Internal
 *     text carries connection strings, table names and stack detail. The caller
 *     gets a fixed code; the text goes to the log.
 *  2. A route that is reachable without a login and makes an outbound request to a
 *     caller-supplied URL must call a rate limiter, or every visitor is a free
 *     proxy and port scanner.
 *
 * Both walk every `website/app/api/** /route.ts` with a tokenizer (comments and
 * string contents blanked, template `${}` expressions kept), not a loose substring
 * search, so a comment or a user-visible sentence that mentions "err.message" is
 * not a finding and a leak spelled across lines is. Each rule has a positive and
 * a negative control run on synthetic source first: a scanner that reports silence
 * must show it can see.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const API = path.join(ROOT, 'website', 'app', 'api');

/** Blank comments and the contents of '...' / "..." / template text; keep code and `${}` expressions. */
function codeView(src) {
  let out = '';
  const stack = []; // 'tpl-expr' frames: brace depth inside a ${ }
  let i = 0;
  const keep = (c) => { out += c; };
  const blank = (c) => { out += c === '\n' ? '\n' : ' '; };
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    const inText = stack.length > 0 && stack[stack.length - 1].tpl === 'text';
    if (!inText && c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') { blank(src[i]); i++; } continue; }
    if (!inText && c === '/' && n === '*') {
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { blank(src[i]); i++; }
      blank('*'); blank('/'); i += 2; continue;
    }
    if (!inText && (c === '"' || c === "'")) {
      keep(c); i++;
      while (i < src.length && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\') { blank(src[i]); i++; } blank(src[i]); i++; }
      keep(c); i++; continue;
    }
    if (c === '`' || (stack.length && stack[stack.length - 1].tpl === 'text')) {
      // inside template text: entered by an opening backtick, or resumed after a ${ } expression
      const resumed = stack.length > 0 && stack[stack.length - 1].tpl === 'text';
      if (!resumed) { keep(c); i++; }
      let closed = false;
      while (i < src.length) {
        if (src[i] === '\\') { blank(src[i]); i++; blank(src[i]); i++; continue; }
        if (src[i] === '`') { keep('`'); i++; closed = true; break; }
        if (src[i] === '$' && src[i + 1] === '{') { keep('$'); keep('{'); i += 2; if (resumed) stack.pop(); stack.push({ tpl: 'expr', depth: 1 }); closed = 'expr'; break; }
        blank(src[i]); i++;
      }
      if (closed === true && resumed) stack.pop();
      continue;
    }
    if (stack.length && stack[stack.length - 1].tpl === 'expr') {
      const top = stack[stack.length - 1];
      if (c === '{') top.depth++;
      if (c === '}') {
        top.depth--;
        if (top.depth === 0) { stack.pop(); keep('}'); i++; stack.push({ tpl: 'text' }); continue; }
      }
    }
    keep(c); i++;
  }
  return out;
}

/** The balanced `( ... )` argument text of every call to a name matching `callRe` in code view `code`. */
function callArgs(code, callRe) {
  const found = [];
  const re = new RegExp(callRe.source, 'g');
  let m;
  while ((m = re.exec(code))) {
    let i = m.index + m[0].length; // just after "("
    let depth = 1;
    const start = i;
    while (i < code.length && depth > 0) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') depth--;
      i++;
    }
    found.push(code.slice(start, i - 1));
  }
  return found;
}

const ERR_ID = '(?:err|error|e|ex|exc|exception|caught)';
const LEAK_DIRECT = new RegExp(
  `\\b${ERR_ID}\\b\\s*\\??\\.message\\b` + // err.message, err?.message
  `|\\(\\s*${ERR_ID}\\s+as\\s+[\\w.]+\\s*\\)\\s*\\??\\.message\\b` + // (err as Error).message
  `|\\bString\\(\\s*${ERR_ID}\\s*\\)` + // String(err)
  `|\\b${ERR_ID}\\b\\s*\\.toString\\(\\)`,
);

/** Names bound from an error's text: `const msg = err instanceof Error ? err.message : ...`. */
function boundLeakNames(code) {
  const names = [];
  const re = /\b(?:const|let|var)\s+(\w+)\s*=\s*([^;\n]*(?:\n[^;\n]*){0,2});/g;
  let m;
  while ((m = re.exec(code))) if (LEAK_DIRECT.test(m[2])) names.push(m[1]);
  return names;
}

/** Findings: `{ kind, text }` for every response body built from an error's own text. */
function findErrorTextLeaks(src) {
  const code = codeView(src);
  const bound = boundLeakNames(code);
  const bodies = [
    ...callArgs(code, /\bjson\s*\(/),
    ...callArgs(code, /\bJSON\.stringify\s*\(/),
    // Text laundered through a helper: `return problem(500, (err as Error).message)` builds the response
    // inside `problem`, so any call whose result is returned (or any `new Response(`) counts.
    ...callArgs(code, /\breturn\s+(?:await\s+)?[A-Za-z_$][\w$.]*\s*\(/),
    ...callArgs(code, /\bnew\s+(?:Next)?Response\s*\(/),
  ];
  const out = [];
  for (const arg of bodies) {
    if (LEAK_DIRECT.test(arg)) { out.push({ kind: 'direct', text: arg.trim().slice(0, 80) }); continue; }
    for (const name of bound) {
      if (new RegExp(`\\b${name}\\b`).test(arg)) { out.push({ kind: 'via-variable', text: `${name} in ${arg.trim().slice(0, 60)}` }); break; }
    }
  }
  return out;
}

const OUTBOUND = /\b(?:resolveAndValidateUrl|guardedFetch|detectStackForUrl|traceRedirects)\s*\(/;
const LIMITER = /\b(?:dbLimiter|createLimiter|createFreeSuiteGuard|freeSuiteGuard|checkRateLimit)\s*\(|\bfreeSuiteGuard\b/;
const AUTH = /\b(?:authenticateApiKey|requireAdmin\w*|verifySlack\w*|verifyAdmin\w*|verifySignature\w*|verify\w*Signature)\b/;

function routeFiles(dir = API) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...routeFiles(full));
    else if (entry.name === 'route.ts') out.push(full);
  }
  return out;
}
const rel = (f) => path.relative(API, f).split(path.sep).join('/');

describe('class 1: no route returns an error\'s own text', () => {
  it('positive control: every spelling of the leak is seen', () => {
    const bad = [
      'return NextResponse.json({ error: err.message }, { status: 500 });',
      'return NextResponse.json({ error: (err as Error).message });',
      'return NextResponse.json({ error: `failed: ${error?.message}` });',
      'return NextResponse.json({ error: String(e) });',
      'const msg = err instanceof Error ? err.message : "x";\nreturn NextResponse.json({ error: msg });',
      'return new Response(JSON.stringify({ detail: err.message }));',
      'return problem(500, (err as Error).message);',
      'const x = `a ${k}" b\'s ${j}`;\nreturn NextResponse.json({ e: err.message });',
      'return await fail(500, `broke: ${error.message}`, "CODE");',
      'return new Response(err.message, { status: 500 });',
      'const m = String(err);\nreturn problem(500, m);',
      'return NextResponse.json(\n  { error: err\n    .message },\n);',
      // a template with several expressions must not swallow the code after it
      'const id = `${a}_${b.toString("hex")}`;\nreturn NextResponse.json({ error: err.message });',
    ];
    for (const src of bad) assert.ok(findErrorTextLeaks(src).length > 0, src);
  });
  it('negative control: the same words in comments, strings and logs are not findings', () => {
    const good = [
      '// returns err.message to the caller? never\nreturn NextResponse.json({ error: "x" });',
      'return NextResponse.json({ error: "do not return err.message" });',
      'console.error("failed", err.message);\nreturn NextResponse.json({ error: "internal", code: "X" }, { status: 500 });',
      'const msg = err.message;\nconsole.error(msg);\nreturn NextResponse.json({ ok: true });',
      'return NextResponse.json({ error: body.message });',
      'console.error(err.message);\nreturn problem(500, "Internal error");',
      'return logAndFail(500, "x");',
    ];
    for (const src of good) assert.deepStrictEqual(findErrorTextLeaks(src), [], src);
  });

  // A leak this PR did not fix. The list is a ratchet: it may shrink, and a new entry needs a reason
  // here. OWNED = another open PR changes the file, so this one must not touch it. FOLLOW_UP = found
  // by this walk, outside the API-HARDEN file set, not yet fixed. Fix the file, then delete its line.
  const OWNED = {
    'account/notifications/route.ts': 'owned by PR for account notifications',
    'digest/route.ts': 'owned by PR gt-adr016-e03-service-keys',
    'releases/notify/route.ts': 'owned by PR gt-adr016-e03-service-keys',
    'fixes/route.ts': 'owned by PR gt-adr016-e03-service-keys',
    'scan/fix/route.ts': 'owned by PR fix/audit-paid-session-binding',
    'wp/scan/route.ts': 'owned by PR fix/wp-surface-honesty',
  };
  const FOLLOW_UP = [
    'admin/health', 'admin/hn-launch/draft', 'admin/hn-launch/poll',
    'admin/integrations/tallrig', 'admin/keys', 'admin/learning/cron', 'admin/learning/refresh',
    'admin/learning', 'admin/learning/trend', 'admin/metrics/fp-rate', 'admin/metrics/launch',
    'admin/platforms', 'admin/seo/submit', 'admin/stats', 'admin/triage/pipeline',
    'admin/triage', 'checkout', 'db/init', 'dissent', 'estate/sweep', 'heal/sentry-webhook',
    'integrations/ai-generators', 'medic/status', 'scan/server-fix', 'scan/worker/tick',
    'status', 'watches', 'watches/tick', 'web/scan',
  ].map((d) => `${d}/route.ts`);
  const ALLOW = new Set([...Object.keys(OWNED), ...FOLLOW_UP]);

  const files = routeFiles();
  const leaking = new Map();
  for (const f of files) {
    const found = findErrorTextLeaks(fs.readFileSync(f, 'utf8'));
    if (found.length) leaking.set(rel(f), found);
  }

  it(`the walk covers every route file (${files.length})`, () => {
    assert.ok(files.length > 100, `only ${files.length} route files found`);
  });
  it('no route outside the allow-list returns err.message / String(err) in a body', () => {
    const offenders = [];
    for (const [r, found] of leaking) {
      if (ALLOW.has(r)) continue;
      offenders.push(`${r}: ${found.map((x) => `${x.kind} ${x.text}`).join(' | ')}`);
    }
    assert.deepStrictEqual(offenders, [], `Return a fixed code and log the text:\n${offenders.join('\n')}`);
  });
  it('every allow-list entry names a route file that exists', () => {
    const present = new Set(files.map(rel));
    for (const k of ALLOW) assert.ok(present.has(k), `${k} is gone: remove it from the allow-list`);
  });
  it('the routes this PR hardened are not on the allow-list', () => {
    for (const r of ['events/push/route.ts', 'webhook/route.ts', 'memory/route.ts', 'noise/route.ts', 'noise/dismissals/route.ts', 'scan/recommend/route.ts', 'scan/server/route.ts', 'scan/nuclear/route.ts']) {
      assert.ok(!ALLOW.has(r), r);
      assert.ok(!leaking.has(r), `${r} leaks again`);
    }
  });
});

describe('class 2: a public route that fetches a caller-supplied URL calls a rate limiter', () => {
  it('positive control: the shape is seen (no limiter, no auth)', () => {
    const src = 'const v = await resolveAndValidateUrl(url);\nreturn NextResponse.json({});';
    assert.ok(OUTBOUND.test(codeView(src)) && !LIMITER.test(codeView(src)) && !AUTH.test(codeView(src)));
  });
  it('negative control: a limiter call, or a mention in a comment, is read correctly', () => {
    const withLimiter = 'const l = dbLimiter({ namespace: "x", preset: "webScan" });\nawait resolveAndValidateUrl(u);';
    assert.ok(LIMITER.test(codeView(withLimiter)));
    const comment = '// we call resolveAndValidateUrl( here? no\nreturn 1;';
    assert.ok(!OUTBOUND.test(codeView(comment)));
  });

  // Reached only by a signed request or a logged-in admin, so a per-IP limiter is not its gate.
  const AUTHENTICATED = {
    'admin/triage/pipeline/route.ts': 'admin session',
    'slack/events/route.ts': 'Slack signing secret',
  };
  const outbound = routeFiles().filter((f) => OUTBOUND.test(codeView(fs.readFileSync(f, 'utf8'))));

  it(`the walk finds the outbound routes (${outbound.length})`, () => {
    const names = outbound.map(rel);
    for (const must of ['scan/url/route.ts', 'scan/server/route.ts', 'scan/nuclear/route.ts', 'scan/recommend/route.ts']) {
      assert.ok(names.includes(must), `${must} not recognised as outbound`);
    }
  });
  it('every outbound route has a limiter, or is on the authenticated list and really authenticates', () => {
    const problems = [];
    for (const f of outbound) {
      const r = rel(f);
      const code = codeView(fs.readFileSync(f, 'utf8'));
      if (LIMITER.test(code)) continue;
      if (AUTHENTICATED[r]) {
        if (!AUTH.test(code) && !/\bsession\b|\bcookies\b/i.test(code)) problems.push(`${r}: on the authenticated list but shows no auth`);
        continue;
      }
      problems.push(`${r}: fetches a caller-supplied URL with no rate limiter`);
    }
    assert.deepStrictEqual(problems, []);
  });
  it('scan/recommend calls its limiter BEFORE it resolves or fetches', () => {
    const code = codeView(fs.readFileSync(path.join(API, 'scan/recommend/route.ts'), 'utf8'));
    const post = code.slice(code.indexOf('export async function POST'));
    assert.ok(post.indexOf('.guard(') > 0 && post.indexOf('.guard(') < post.indexOf('parseUrl('));
  });
});
