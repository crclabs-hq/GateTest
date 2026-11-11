/**
 * Proxy-stream rules for the resourceLeak module (issue 21430, items 1 and 2).
 *
 *   resource-leak:proxy-buffers-upstream-body
 *     A function awaits an upstream fetch, reads the WHOLE body
 *     (arrayBuffer/text/json/blob/bytes) and answers with the upstream's
 *     status or headers: a reverse proxy. A text/event-stream answer then
 *     sends no header until the stream ends and the front door gives up.
 *     Quiet when, on that path, a content-type test excludes streams, a
 *     content-length check gates the read, or the read is on a clone() while
 *     the original body is what is returned.
 *
 *   resource-leak:fetch-timeout-covers-stream
 *     fetch(url, { signal: AbortSignal.timeout(n) }) (or a controller whose
 *     timer is never cleared) whose response body is handed onward as a
 *     stream: the signal stays armed for the body, so every stream is cut at
 *     n. Quiet when the body is read in place, or the timer is cleared.
 *
 * TypeScript has no parser in this repo (acorn reads JS only, no new
 * dependency), so both rules work on masked text (src/core/source-strip.js)
 * and function spans found by brace matching. A file whose braces do not
 * balance is returned in `notChecked`, never as a pass.
 * Suppress with `// gatetest-ok: <rule-name> <reason>` on the line or the
 * line before.
 */

const { maskSource } = require('../core/source-strip');

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'else', 'return', 'typeof', 'new']);
const READS = 'arrayBuffer|text|json|blob|bytes';
const ID = '[A-Za-z_$][\\w$]*';
const FETCHISH = new RegExp(`(?:^|[^\\w$])(${ID}(?:\\s*\\.\\s*${ID})*)\\s*\\(`, 'y');

function matchClose(t, open) {
  const o = t[open];
  const c = o === '(' ? ')' : o === '{' ? '}' : ']';
  let d = 0;
  for (let i = open; i < t.length; i += 1) {
    if (t[i] === o) d += 1;
    else if (t[i] === c && (d -= 1) === 0) return i;
  }
  return -1;
}

function isFunctionPrefix(prefix) {
  const p = prefix.trim();
  if (/=>$/.test(p)) return true;
  const ann = /\)\s*:\s*[^(){};]+$/.exec(p);
  const end = ann ? ann.index : (p.endsWith(')') ? p.length - 1 : -1);
  if (end < 0) return false;
  let d = 0;
  let open = -1;
  for (let i = end; i >= 0; i -= 1) {
    if (p[i] === ')') d += 1;
    else if (p[i] === '(' && (d -= 1) === 0) { open = i; break; }
  }
  if (open < 0) return true;
  const before = p.slice(0, open).replace(/<[^<>]*>\s*$/, '').trimEnd();
  const m = new RegExp(`(${ID})$`).exec(before);
  return !!m && !KEYWORDS.has(m[1]);
}

function functionSpans(m) {
  const spans = [];
  const stack = [];
  let last = -1;
  for (let i = 0; i < m.length; i += 1) {
    const ch = m[i];
    if (ch === ';' || ch === '}' || ch === '{') {
      if (ch === '}') {
        const top = stack.pop();
        if (top === undefined) return null;
        if (top.fn) spans.push([top.open, i]);
      } else if (ch === '{') {
        const prefix = m.slice(Math.max(last + 1, i - 600), i);
        stack.push({ open: i, fn: isFunctionPrefix(prefix) });
      }
      last = i;
    }
  }
  return stack.length ? null : spans;
}

function ownText(m, span, spans) {
  let out = m.slice(span[0] + 1, span[1]);
  const base = span[0] + 1;
  for (const s of spans) {
    if (s[0] > span[0] && s[1] < span[1]) {
      out = out.slice(0, s[0] - base) + out.slice(s[0] - base, s[1] - base).replace(/[^\n]/g, ' ') + out.slice(s[1] - base);
    }
  }
  return { text: out, base };
}

function calleeIsFetch(name) {
  const tail = name.split('.').pop();
  return tail.split(/(?=[A-Z])|[_$]/).some((t) => /^(?:fetch|upstream)$/i.test(t));
}

function responseVars(t) {
  const out = [];
  const re = new RegExp(`\\b(?:(?:const|let|var)\\s+)?(${ID})\\s*(?::[^=;]+)?=\\s*await\\s+`, 'g');
  let m;
  while ((m = re.exec(t))) {
    FETCHISH.lastIndex = m.index + m[0].length - 1;
    const c = FETCHISH.exec(t);
    if (c && calleeIsFetch(c[1])) out.push({ name: m[1], at: m.index, callOpen: FETCHISH.lastIndex - 1 });
  }
  return out;
}
function lineOf(src, idx) { return src.slice(0, idx).split('\n').length; }

const RESP = '(?:Next)?Response';
const TYPE_LIT = /["'`/]\s*(?:application|text|image|audio|video|font|multipart)\\?\/[a-z0-9]/i;
const rx = (src, f = '') => new RegExp(src, f);

function declared(raw, re) {
  const out = new Set();
  let m;
  while ((m = re.exec(raw))) out.add(m[1]);
  return out;
}

function guarded(own, raw, fetchAt, at) {
  const ct = declared(raw, rx(`(?:const|let|var)\\s+(${ID})\\s*=[^;]*content-type`, 'gi'));
  const len = declared(raw, rx(`(?:const|let|var)\\s+(${ID})\\s*=[^;]*content-length`, 'gi'));
  const mentions = (c, set) => [...set].some((v) => rx(`(?<![\\w$.])${v.replace(/\$/g, '\\$')}(?![\\w$])`).test(c));
  const evidence = (c) => (/content-?length/i.test(c) || mentions(c, len))
    || ((/content-?type/i.test(c) || mentions(c, ct) || /event-stream/.test(c)) && (/event-stream/.test(c) || TYPE_LIT.test(c)));
  const stmt = raw.slice(Math.max(own.lastIndexOf(';', at), own.lastIndexOf('{', at), own.lastIndexOf('}', at)) + 1, at);
  if (evidence(stmt)) return true;
  const re = /\bif\s*\(/g;
  let m;
  while ((m = re.exec(own)) && m.index < at) {
    if (m.index < fetchAt) continue;
    const open = m.index + m[0].length - 1;
    const close = matchClose(own, open);
    if (close < 0 || !evidence(raw.slice(open + 1, close))) continue;
    let s = close + 1;
    while (/\s/.test(own[s] || '')) s += 1;
    const e = own[s] === '{' ? matchClose(own, s) : own.indexOf(';', s);
    if (at > s && at < e) return true;
    if (at > e && /\b(?:return|throw)\b/.test(own.slice(s, e))) return true;
  }
  return false;
}

function responseCalls(own) {
  const out = [];
  const re = rx(`\\bnew\\s+${RESP}\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(own))) {
    const open = m.index + m[0].length - 1;
    out.push(own.slice(open + 1, matchClose(own, open)));
  }
  return out;
}

const JSON_REENCODE = /\.json\s*\(|JSON\s*\.\s*stringify\s*\(/;

/** Does `seg` answer with upstream status/headers/response `v`? `kind` is the read; `bufs` its values. */
function forwardIn(seg, v, kind, bufs, onlyBuffered) {
  const field = rx(`\\b${v}\\.(?:status|statusText|headers)\\b(?!\\s*\\.\\s*(?:get|has)\\b)`);
  const copy = rx(`(?:new\\s+Headers\\s*\\(\\s*|of\\s+|\\.\\.\\.|Object\\.fromEntries\\s*\\(\\s*)${v}\\.headers\\b|${v}\\.headers\\.(?:forEach|entries)`).test(seg);
  const hasBuf = (a) => /\bawait\s/.test(a) || [...bufs].some((b) => rx(`(?<![\\w$.])${b}(?![\\w$])`).test(a));
  for (const a of responseCalls(seg)) {
    if (onlyBuffered && !hasBuf(a)) continue;
    if (kind === 'json' && JSON_REENCODE.test(a)) continue;
    if (field.test(a) || (copy && /\bheaders\b/.test(a))) return true;
  }
  if (onlyBuffered) return false;
  if (rx(`\\breturn\\s+(?:await\\s+)?${v}\\s*[;)}\\n]`).test(seg)) return true;
  const ex = rx(`\\.(?:status|writeHead|setHeader|header|set)\\s*\\(\\s*${v}\\.(?:status|statusCode|headers)\\b[^;]*`, 'g');
  let m;
  while ((m = ex.exec(seg))) {
    if (hasBuf(m[0]) && !(kind === 'json' && JSON_REENCODE.test(m[0].replace(/^\.\w+\s*\(/, '')))) return true;
  }
  return false;
}

function enclosingBlock(own, at) {
  let d = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    if (own[i] === '}') d += 1;
    else if (own[i] === '{' && (d -= 1) < 0) return [i, matchClose(own, i)];
  }
  return [-1, own.length];
}

/** Does a path from the read at `at` answer with the upstream? Stops at the first exit. */
function forwardedAfter(own, at, v, kind, bufs, onlyBuffered) {
  let [open, close] = enclosingBlock(own, at);
  at = Math.max(own.lastIndexOf(';', at), own.lastIndexOf('{', at), own.lastIndexOf('}', at)) + 1;
  for (;;) {
    const seg = own.slice(at, close < 0 ? own.length : close);
    if (forwardIn(seg, v, kind, bufs, onlyBuffered)) return true;
    if (/\b(?:return|throw)\b/.test(seg) || open < 0 || close < 0) return false;
    [open, close] = enclosingBlock(own, open);
  }
}

function bufferingFindings(own, raw, vars) {
  const hits = [];
  for (const { name: v, at } of vars) {
    const clones = declared(own, rx(`(?:const|let|var)\\s+(${ID})\\s*=\\s*${v}\\.clone\\s*\\(\\s*\\)`, 'g'));
    const read = rx(`\\bawait\\s+(${v}|${[...clones].join('|') || '\\0'})\\.(${READS})\\s*\\(`, 'g');
    let m;
    while ((m = read.exec(own))) {
      if (m.index < at || guarded(own, raw, at, m.index)) continue;
      const bufs = declared(own, rx(`(?:const|let|var)\\s+(${ID})\\s*=\\s*await\\s+${m[1]}\\.(?:${READS})`, 'g'));
      if (!forwardedAfter(own, m.index, v, m[2], bufs, m[1] !== v)) continue;
      hits.push(m.index);
      break;
    }
  }
  return hits;
}

/** Expression text of `signal` in a fetch options object, or ''. */
function signalExpr(args) {
  const m = /\bsignal\b\s*(:|(?=[,}]))/.exec(args);
  if (!m) return '';
  if (!m[1]) return 'signal';
  let d = 0;
  for (let i = m.index + m[0].length; i < args.length; i += 1) {
    if ('([{'.includes(args[i])) d += 1;
    else if (')]}'.includes(args[i]) && (d -= 1) < 0) return args.slice(m.index + m[0].length, i);
    else if (args[i] === ',' && d === 0) return args.slice(m.index + m[0].length, i);
  }
  return args.slice(m.index + m[0].length);
}

function timerUncleared(own, full, ctl) {
  const re = rx(`(?:(?:const|let|var)\\s+(${ID})\\s*=\\s*)?setTimeout\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(own))) {
    const open = m.index + m[0].length - 1;
    if (!rx(`\\b${ctl}\\.abort\\b`).test(own.slice(open, matchClose(own, open)))) continue;
    return !m[1] || !rx(`clearTimeout\\s*\\(\\s*${m[1]}\\b`).test(full);
  }
  return false;
}

function streamedOnward(own, r) {
  return rx(`\\bnew\\s+${RESP}\\s*\\(\\s*${r}\\.body\\b|\\b${r}\\.body\\??\\.pipeTo\\s*\\(|\\breturn\\s+(?:await\\s+)?${r}\\.body\\??\\.pipeThrough\\s*\\(|Readable\\.fromWeb\\s*\\(\\s*${r}\\.body|\\.(?:send|write)\\s*\\(\\s*${r}\\.body\\b`).test(own)
    || (rx(`\\b${r}\\.body\\??\\.getReader\\s*\\(`).test(own) && /\b(?:while|for)\b/.test(own) && /\b(?:write|enqueue|send)\s*\(/.test(own));
}

function timeoutFindings(own, full, vars) {
  const hits = [];
  for (const { name: r, callOpen } of vars) {
    const expr = signalExpr(own.slice(callOpen + 1, matchClose(own, callOpen))).trim();
    if (!expr || !streamedOnward(own, r)) continue;
    const timeoutish = (t) => /AbortSignal\s*\.\s*timeout\s*\(/.test(t);
    const id = /^([A-Za-z_$][\w$]*)(?:\.signal)?$/.exec(expr);
    let bad = timeoutish(expr);
    if (!bad && id) {
      const asg = rx(`\\b${id[1].replace(/\$/g, '\\$')}\\s*=\\s*([^;]+);`).exec(own);
      bad = !!asg && timeoutish(asg[1]);
      if (!bad && asg && /new\s+AbortController\b/.test(asg[1])) bad = timerUncleared(own, full, id[1]);
    }
    if (bad) hits.push(callOpen);
  }
  return hits;
}

/** @returns {{ findings: {rule:string,line:number,message:string}[], notChecked: boolean }} */
function scanProxyStream(content, rel) {
  if (!/\bfetch\w*\s*\(|\bupstream\b/i.test(content) || !/AbortSignal|AbortController|\.(?:arrayBuffer|text|json|blob|bytes)\s*\(/.test(content)) {
    return { findings: [], notChecked: false };
  }
  const masked = maskSource(content, rel);
  const spans = masked.length === content.length ? functionSpans(masked) : null;
  if (!spans) return { findings: [], notChecked: true };
  const rawLines = content.split(/\r?\n/);
  const findings = [];
  for (const span of spans) {
    const { text: own, base } = ownText(masked, span, spans);
    const raw = content.slice(base, base + own.length);
    const full = masked.slice(base, span[1]);
    const vars = responseVars(own);
    if (!vars.length) continue;
    const add = (rule, at, message) => {
      const line = lineOf(content, base + at);
      const ok = (l) => new RegExp(`gatetest-ok:\\s*${rule}\\b`).test(rawLines[l - 1] || '');
      if (!ok(line) && !ok(line - 1)) findings.push({ rule, line, message });
    };
    for (const at of bufferingFindings(own, raw, vars)) {
      add('proxy-buffers-upstream-body', at, 'The upstream body is read to its end and the answer then reuses the upstream status or headers, so a text/event-stream response sends no header until the stream ends. Stream it, or hold the body only for a type and size you have checked first.');
    }
    for (const at of timeoutFindings(own, full, vars)) {
      add('fetch-timeout-covers-stream', at, 'The abort timer set on this fetch stays armed while the response body is streamed onward, so every stream is cut when it fires. Time the wait for headers only (clear the timer once they arrive).');
    }
  }
  return { findings, notChecked: false };
}

module.exports = { scanProxyStream };
