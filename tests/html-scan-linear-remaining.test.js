'use strict';

// The remaining HTML regex scans of the form `<!--[\s\S]*?-->`, `<[^>]*>` and
// `<tag\b[^>]*>[\s\S]*?</tag>` (the shape tests/html-scan-linear.test.js fixed in
// scan-scope.js) are linear too: html-extract.js, page-content-assess.js,
// links.js, live-crawler-http-helpers.js / -engine.js, ai-loop.js, no-slop-ui.js.
//
// Every replaced expression is held here VERBATIM as the oracle ("old*"), and
// the production code must give the identical result on a hand list and on
// 20,000 seeded pseudo-random strings per site. Linearity is CPU time
// (process.cpuUsage) at 125 KB and 1 MB (8x) of the hostile shape in a child
// process, best of three, ratio under 20 (linear ~8, quadratic ~64), and 1 MB
// under 1 s.
const { spawnSync } = require('child_process');

const X = require('../src/core/html-extract');
const PCA = require('../src/core/page-content-assess');
const { pageTextOf } = require('../src/modules/links');
const { stripNonNavigableRegions } = require('../src/modules/live-crawler-http-helpers');
const { htmlMask } = require('../src/modules/no-slop-ui');

// ── oracles: the code as it was, verbatim ────────────────────────────────
const oldSvg = (html) => html.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '');
const OLD_INVISIBLE = /<!--[\s\S]*?-->|<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;
const oldVisibleText = (html) => oldSvg(String(html || '').replace(OLD_INVISIBLE, ' '))
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/\s+/g, ' ')
  .trim();
function oldTopHeadings(html) {
  const out = [];
  const re = /<h([12])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  const body = String(html || '').replace(OLD_INVISIBLE, ' ');
  let m;
  while ((m = re.exec(body)) !== null) {
    const text = oldVisibleText(m[2]);
    if (text) out.push(text);
  }
  return out;
}
function oldMatchTitleTag(html) {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(oldSvg(html));
  return m ? m[1] : undefined;
}
function oldMatchMeta(html) {
  const metaTagRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaTagRe.exec(html)) !== null) {
    const tag = m[0];
    const nameMatch = tag.match(/\bname\s*=\s*["']\s*description\s*["']/i);
    if (!nameMatch) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*["']([\s\S]*?)["']/i);
    if (!contentMatch) continue;
    return contentMatch[1];
  }
  return undefined;
}

// page-content-assess.js as it was
const DOMINANT_TEXT_MAX = 200;
const LOADING_TEXT_MAX = 120;
const LOADING_RE = /^\s*(loading|please wait|fetching|initiali[sz]ing|one moment|just a moment)\b/i;
const MOUNT_IDS = '(?:root|app|__next|___gatsby|__nuxt|svelte|q-app)';
const EMPTY_MOUNT_RE = new RegExp(`<(div|main|section)\\b[^>]*\\bid=["']${MOUNT_IDS}["'][^>]*>\\s*</\\1>`, 'i');
const ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function oldDecode(s) {
  return String(s).replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex, dec, name) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (dec) return String.fromCodePoint(parseInt(dec, 10));
    const key = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ENTITIES, key) ? ENTITIES[key] : m;
  });
}
const oldStripInert = (html) => String(html || '')
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
  .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ');
const oldVisible = (html) => oldDecode(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
function oldAttr(attrs, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
  return m ? oldDecode(m[1] !== undefined ? m[1] : m[2]) : null;
}
function oldFindIframes(html) {
  const out = [];
  const re = new RegExp(`<iframe\\b(${ATTRS})>[\\s\\S]*?</iframe\\s*>|<iframe\\b(${ATTRS})/>`, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1] !== undefined ? m[1] : m[2] || '';
    out.push({ raw: m[0], src: oldAttr(attrs, 'src'), srcdoc: oldAttr(attrs, 'srcdoc') });
  }
  return out;
}
function oldBodyOf(html) {
  const m = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(html);
  return m ? m[1] : html;
}
function oldMainTextOutsideIframes(inert) {
  const noFrames = inert.replace(new RegExp(`<iframe\\b${ATTRS}>[\\s\\S]*?</iframe\\s*>`, 'gi'), ' ');
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(noFrames);
  return oldVisible(main ? main[1] : oldBodyOf(noFrames));
}
function oldAssess(html) {
  const inert = oldStripInert(html);
  const iframes = oldFindIframes(inert);
  const hasScript = /<script\b/i.test(String(html || ''));
  const base = { inspected: true, kind: null, reason: null, iframes, dominantIframe: false };
  const shell = (reason) => ({ ...base, inspected: false, kind: 'client-rendered-shell', reason });
  if (iframes.length > 0 && oldMainTextOutsideIframes(inert).length < DOMINANT_TEXT_MAX) return { ...base, dominantIframe: true };
  if (EMPTY_MOUNT_RE.test(inert) && hasScript) return shell('mount');
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(inert);
  if (main && hasScript) {
    const t = oldVisible(main[1]);
    if (t.length === 0 || (t.length < LOADING_TEXT_MAX && LOADING_RE.test(t))) return shell(`loading ${t.slice(0, 40)}`);
  }
  if (!main && hasScript && iframes.length === 0 && oldVisible(oldBodyOf(inert)).length < 40) return shell('little');
  return base;
}
// the production verdict, with the free-text reasons collapsed so only the branch is compared
const reasonKey = (v) => (v.reason === null ? null : v.reason.startsWith('the page is an empty') ? 'mount'
  : v.reason.startsWith("the page's main content") ? `loading ${v.reason.match(/\("([\s\S]*)"\) filled/)[1]}` : 'little');
const newAssess = (html) => { const v = PCA.assessPageContent(html); return { ...v, reason: reasonKey(v) }; };
const oldAssessKeyed = (html) => { const v = oldAssess(html); return { ...v, reason: v.reason }; };

const oldLinks = (content) => content
  .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/\{#[\s\S]*?#\}/g, ' ')
  .replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/g, ' ')
  .replace(/href\s*=\s*(?:"[^"]*"|'[^']*')/gi, ' ');

function oldIsResourceHint(linkTag) {
  const relMatch = linkTag.match(/\brel\s*=\s*["']([^"']+)["']/i);
  if (!relMatch) return false;
  const rels = relMatch[1].toLowerCase().split(/\s+/);
  if (rels.includes('preconnect') || rels.includes('dns-prefetch')) return true;
  if (rels.includes('preload') || rels.includes('modulepreload')) {
    const asMatch = linkTag.match(/\bas\s*=\s*["']([^"']+)["']/i);
    return !!asMatch && asMatch[1].toLowerCase() === 'font';
  }
  return false;
}
function oldNonNavigable(html) {
  let stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, '');
  stripped = stripped.replace(/<link\b[^>]*>/gi, (tag) => (oldIsResourceHint(tag) ? '' : tag));
  return stripped;
}
const blank = (s) => s.replace(/[^\n\r]/g, ' ');
const oldHtmlMask = (content) => content
  .replace(/<!--[\s\S]*?-->/g, blank)
  .replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2>)/gi, (all, open, tag, body, close) => open + blank(body) + close);
// the two inline `<[^>]*>` strippers (live-crawler-http-engine.js:192, ai-loop.js:117)
const oldEngineText = (body) => body.replace(/<[^>]*>/g, '').trim();
const oldAiLoopText = (body) => body.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const newEngineText = (body) => X.replaceSpans(body, [X.tagKind(0)]).trim();
const newAiLoopText = (body) => X.replaceSpans(body, [X.tagKind(0)]).replace(/\s+/g, ' ').trim();

// ── sites: [name, new, old, extra tokens, hostile units] ────────────────
const SITES = {
  'html-extract.extractVisibleText': [X.extractVisibleText, oldVisibleText, ['script', 'style', 'template', 'noscript', 'svg', '<!--', '-->'], ['<!--', '<script>', '<script ', '<svg>', '<template>', '<noscript', '<style>', '<']],
  'html-extract.extractTopHeadings': [X.extractTopHeadings, oldTopHeadings, ['h1', 'h2', 'script', '<!--', '-->'], ['<h1>', '<h2 ', '<h1', '<!--']],
  'html-extract.matchTitleTag': [X.matchTitleTag, oldMatchTitleTag, ['title', 'svg', '<!--'], ['<title>', '<title ', '<svg>', '<svg ']],
  'html-extract.matchMetaDescriptionTag': [X.matchMetaDescriptionTag, oldMatchMeta, ['meta', 'name="description"', 'content=', 'content="x"'], ['<meta ', '<meta name="description" ', '<meta']],
  'page-content-assess.assessPageContent': [newAssess, oldAssessKeyed, ['script', 'style', 'noscript', 'svg', 'main', 'body', 'iframe', 'div', 'id="root"', 'Loading', '<!--', '-->', 'src="x"', '<iframe', '<iframe ', '</iframe>', '/>', 'srcdoc="<p>x>"', "src='a'", '<div id="root">', '</div>', '<main>', '</main>', '<script>', '</script>', '<body>', '</body>'], ['<script>', '<script ', '<!--', '<noscript', '<svg>', '<main>', '<main ', '<body>', '<body ', '<', '<div ', '<div id="root" ', '<iframe ', '<iframe src="x" ', '<iframe>']],
  'page-content-assess.bodyOf': [PCA.bodyOf, oldBodyOf, ['body', '<!--'], ['<body>', '<body ', '</body>']],
  'links.pageTextOf': [pageTextOf, oldLinks, ['script', 'style', '{#', '#}', '{%', '%}', ' comment ', ' endcomment ', '-%}', '{%-', 'href="x"', '<!--', '-->'], ['<script>', '<style ', '<!--', '{#', '{% comment %}', '{%- comment -%}']],
  'live-crawler-http-helpers.stripNonNavigableRegions': [stripNonNavigableRegions, oldNonNavigable, ['script', 'style', 'template', 'link', 'rel="preconnect"', 'rel="preload" as="font"', 'href="x"', '<!--', '-->'], ['<!--', '<script>', '<style>', '<template>', '<link ', '<link']],
  'live-crawler-http-engine (textContent)': [newEngineText, oldEngineText, ['p', 'div'], ['<', '<a ', '<>']],
  'ai-loop (textContent)': [newAiLoopText, oldAiLoopText, ['p', 'div'], ['<', '<a ', '<>']],
  'no-slop-ui.htmlMask': [htmlMask, oldHtmlMask, ['script', 'style', '<!--', '-->'], ['<!--', '<script>', '<style>', '<script ']],
};

// ── measurement child ────────────────────────────────────────────────────
const SMALL = Number(process.env.LIN_SMALL) || 125000;
const BIG = SMALL * 8;
const wrap = (s) => `<!DOCTYPE html><html><head></head><body>${s}</body></html>`;
const build = (unit, bytes, wrapped) => {
  const body = unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
  return wrapped ? wrap(body) : body;
};
const cpuMs = (fn, input) => {
  const c0 = process.cpuUsage();
  fn(input);
  const c = process.cpuUsage(c0);
  return (c.user + c.system) / 1e3;
};

if (process.argv[2] === '--measure') {
  const [, , , key, which] = process.argv;
  const [fn, oldFn, , units] = SITES[key];
  const f = which === 'old' ? oldFn : fn;
  const rows = [];
  for (const unit of units) {
    for (const wrapped of [false, true]) {
      let small = Infinity;
      let big = Infinity;
      for (let i = 0; i < 3; i++) {
        small = Math.min(small, cpuMs(f, build(unit, SMALL, wrapped)));
        big = Math.min(big, cpuMs(f, build(unit, BIG, wrapped)));
      }
      rows.push({ unit, wrapped, small, big });
    }
  }
  process.stdout.write(JSON.stringify(rows));
  return;
}

const { describe, it } = require('node:test');
const assert = require('node:assert');

// ── seeded generator ─────────────────────────────────────────────────────
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const BASE = ['<', '>', '!', '-', '/', '=', '"', "'", ' ', '\n', 'a', 'b', '</', '\r\n', '\u{1F600}', '<!--', '-->', '<>'];
function randomInput(rand, extra) {
  const alphabet = BASE.concat(extra, extra.map((t) => t.toUpperCase()));
  const n = 1 + Math.floor(rand() * 48);
  let s = '';
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
  return s;
}
const run = (f, s) => { try { return { v: f(s) }; } catch (e) { return { err: e.constructor.name }; } };

const HAND = [
  '', 'plain', '<p>hi</p>', '<!-- c -->x', '<!-- never', '<!-- a --><!-- never', '<!-->x', '<!-- x --!> y', '<!-- <!-- -->tail -->',
  '<!---->x', 'a<!--\r\nx\r\n-->b', '<script>1</script>x', '<script>1</script><script>2', '<SCRIPT>x</script>', '<script x="</script>">a</script>b',
  '<script x=">">a</script>', '<scripts>x</scripts>', '<style>a{}</style > y', '<template><template>x</template></template>', '<noscript>n</noscript>',
  '<svg><title>t</title></svg><title> T </title>', '<title>a</title><title>b</title>', '<title', '<title>x', '<title lang="en">a>b</title>',
  '<meta name="description" content="d">', '<meta content="x" name=description>', '<meta', '<meta >', '<meta name="description">', '<>', '<<a>q', 'a < b > c', '<a title="a>b">t</a>',
  '<h1>A</h1><h2 id=x>B <b>c</b></h2><h1>', '<h1>x</h2>', '<H1>Up</H1>', '<main>m</main>', '<main>Loading...</main><script>1</script>', '<main></main><script>1</script>',
  '<div id="root"></div><script>1</script>', '<iframe src="x"></iframe>', '<iframe srcdoc="<p>a>b</p>"></iframe>', '<html><body class="x">B</body></html>',
  '<body>a</body>b</body>', '<body', '<body>x', 'x</body>', '</body><body>y', '<body></body>',
  '{# c #}x{# open', '{% comment %}a{% endcomment %}b', '{%- comment -%}a{%- endcomment -%}b', '{% comment %} never', '{#}', '{# }#}',
  '<link rel="preconnect" href="x"><link rel="stylesheet" href="y"><link rel="preload" as="font" href="z"><link', 'a\r\n<!--\r\n-->b\r\n',
  '\u{1F600}<!--\u{1F600}-->\u{1F600}<b>\u{1F600}</b>', '<template', '<style', '<svg', '<noscript', '<script',
];

describe('html scans: output identical to the regexes they replaced', () => {
  for (const [key, [fn, oldFn, extra]] of Object.entries(SITES)) {
    it(`${key}: hand list (${HAND.length}) and 20,000 seeded random strings`, () => {
      const diffs = [];
      for (const s of HAND) {
        const a = run(fn, s);
        const b = run(oldFn, s);
        if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push(JSON.stringify(s));
      }
      const rand = mulberry32(0x51A7 + key.length);
      for (let i = 0; i < 20000; i++) {
        const s = randomInput(rand, extra);
        const a = run(fn, s);
        const b = run(oldFn, s);
        if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push(JSON.stringify(s));
      }
      assert.deepStrictEqual(diffs.slice(0, 5), [], `${diffs.length} differences`);
    });
  }

  it('the random strings reach the iframe, empty-mount and loading branches (the differential is not vacuous)', () => {
    const rand = mulberry32(0x51A7 + 'page-content-assess.assessPageContent'.length);
    const extra = SITES['page-content-assess.assessPageContent'][2];
    const seen = { iframes: 0, dominant: 0, shell: 0, selfClosing: 0 };
    for (let i = 0; i < 20000; i++) {
      const v = PCA.assessPageContent(randomInput(rand, extra));
      if (v.iframes.length) seen.iframes++;
      if (v.dominantIframe) seen.dominant++;
      if (v.kind) seen.shell++;
      if (v.iframes.some((f) => /\/>$/.test(f.raw))) seen.selfClosing++;
    }
    for (const [k, n] of Object.entries(seen)) assert.ok(n >= 50, `${k}: only ${n} of 20000 strings reached it`);
  });

  it('control pair: terminated markup is removed, an unterminated opener stays as text', () => {
    assert.strictEqual(X.extractVisibleText('<p>a</p><!-- c --><script>1</script>b'), 'a b');
    assert.strictEqual(X.extractVisibleText('x<!-- never closed'), 'x<!-- never closed');
    assert.strictEqual(stripNonNavigableRegions('a<script>never closed'), 'a<script>never closed');
    assert.strictEqual(stripNonNavigableRegions('a<script>1</script>b'), 'ab');
    assert.strictEqual(X.matchTitleTag('<svg><title>i</title></svg><title>T</title>'), 'T');
    assert.strictEqual(X.matchTitleTag('<title>never'), undefined);
  });
});

describe('html scans are linear (CPU-time growth, 8x input, best of three, child process)', () => {
  for (const key of Object.keys(SITES)) {
    it(key, () => {
      const r = spawnSync(process.execPath, [__filename, '--measure', key, 'new'], { encoding: 'utf8', timeout: 240000, maxBuffer: 1 << 24 });
      assert.strictEqual(r.status, 0, `child did not finish (status ${r.status}, signal ${r.signal}): ${String(r.stderr).slice(0, 300)}`);
      for (const row of JSON.parse(r.stdout)) {
        const ratio = row.big / Math.max(row.small, 25);
        const label = `${JSON.stringify(row.unit)} wrapped=${row.wrapped}`;
        assert.ok(ratio < 20, `${label}: ${row.small.toFixed(1)} ms -> ${row.big.toFixed(1)} ms for 8x input (ratio ${ratio.toFixed(1)})`);
        assert.ok(row.big < 1000, `${label}: ${row.big.toFixed(0)} ms CPU for ${BIG} bytes`);
      }
    });
  }
});
