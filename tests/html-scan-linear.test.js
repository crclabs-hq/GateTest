// HTML comment / tag / element scans are linear in the file size.
//
// Root cause: `<!--[\s\S]*?-->`, `<[^>]+>`, `<(script|...)\b[\s\S]*?<\/\1>` and the
// comment strip in accessibility `_checkFormLabels` restarted a scan to END OF
// INPUT at every opener that had no closer. A file under the 1 MiB cap made of
// `<!--[if ` x100k (inside a full document) took 73-88 s, `<table` x40k 5-6 s: a
// hosted scan is capped at 240 s. They are now single forward passes
// (src/core/scan-scope.js: stripHtmlComments, stripTags, stripElements,
// replaceMarkupComments, stripTemplateTags, bodyInner).
//
// Measured on CPU time (process.cpuUsage): the ratio between an input and 8x
// that input (linear ~8, quadratic ~64), never wall-clock on a shared machine.
// The 1,000,000-byte growth and hang guard runs in a child process so a regression
// that hangs fails by timeout instead of hanging the suite.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SHAPES = ['<!--', '<!--[if ', '<!--[if mso ', '<table', '<link ', '<', '<a href="', '<script', '<style', '<body', '{/* ', '{%', '<%', '<!---->x<!--'];
// Shapes that are not one repeated unit: an opener repeated, then ONE closer, then a long run that every
// opener's rest-of-match would re-read (the residual quadratic found in review: `{/*` x n, `*/`, n spaces).
const rep = (u, b) => u.repeat(Math.ceil(b / u.length)).slice(0, b);
const FN_SHAPES = [
  { name: '{/* x n, */, spaces', fn: (b) => rep('{/*', b / 3) + '*/' + ' '.repeat(b / 2) },
  { name: '{ /* x n, */, spaces', fn: (b) => rep('{ /*', b / 2) + '*/' + ' '.repeat(b / 2) },
  { name: '{/* x n, */, spaces, x', fn: (b) => rep('{/*', b / 3) + '*/' + ' '.repeat(b / 2) + 'x' },
  { name: '{/* x n, */, tabs/newlines', fn: (b) => rep('{/*', b / 3) + '*/' + rep('\n\t ', b / 2) },
  { name: '{ x n then spaces', fn: (b) => rep('{ ', b / 2) + ' '.repeat(b / 2) },
  { name: '<script> x n, </script then spaces', fn: (b) => rep('<script>', b / 2) + '</script' + ' '.repeat(b / 2) },
  { name: '<script> x n, </script >', fn: (b) => rep('<script>', b / 2) + '</script >' },
  { name: '<body then spaces', fn: (b) => rep('<body', b / 2) + ' '.repeat(b / 2) },
];
const label = (u) => (typeof u === 'string' ? JSON.stringify(u) : u.name);
const wrap = (s) => `<!DOCTYPE html><html><head></head><body>${s}</body></html>`;
const build = (unit, bytes, wrapped) => {
  const body = typeof unit === 'string' ? rep(unit, bytes) : unit.fn(bytes);
  return wrapped ? wrap(body) : body;
};

async function cpuOf(AccessibilityModule, ext, content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'html-linear-'));
  try {
    fs.writeFileSync(path.join(root, `page.${ext}`), content);
    const result = { addCheck() {}, addError() {}, addWarning() {}, addInfo() {}, addNotChecked() {}, addSkip() {} };
    const c0 = process.cpuUsage();
    await new AccessibilityModule().run(result, { projectRoot: root });
    const c = process.cpuUsage(c0);
    return (c.user + c.system) / 1e3;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const ALL = [...SHAPES, ...FN_SHAPES];

if (process.argv[2] === '--guard') {
  // child: 1,000,000 bytes of every shape, as .html and .tsx, bare and wrapped
  (async () => {
    const AccessibilityModule = require('../src/modules/accessibility');
    const worst = [];
    for (const unit of ALL) {
      for (const ext of ['html', 'tsx']) {
        for (const wrapped of [false, true]) {
          // Best of two at each size (the minimum is the least disturbed), 1/8 of the bytes against all of them.
          let msSmall = Infinity;
          let ms = Infinity;
          for (let i = 0; i < 2; i++) {
            msSmall = Math.min(msSmall, await cpuOf(AccessibilityModule, ext, build(unit, 125000, wrapped)));
            ms = Math.min(ms, await cpuOf(AccessibilityModule, ext, build(unit, 1000000, wrapped)));
          }
          worst.push({ unit: label(unit), ext, wrapped, msSmall, ms });
        }
      }
    }
    process.stdout.write(JSON.stringify(worst));
  })();
  return;
}

const { describe, it } = require('node:test');
const assert = require('node:assert');
const AccessibilityModule = require('../src/modules/accessibility');
const S = require('../src/core/scan-scope');
const { HANG_GUARD_MS } = require('./helpers/growth-guard');

const SMALL = 24 * 1024;
const BIG = SMALL * 8;
const FLOOR_MS = 25; // a small run under this is noise: the ratio is taken against the floor
const MAX_RATIO = 24; // linear ~8, quadratic ~64

describe('html scans are linear (CPU-time growth, 8x input)', () => {
  for (const unit of ALL) {
    for (const ext of ['html', 'tsx']) {
      for (const wrapped of [false, true]) {
        it(`${label(unit)} x N as .${ext}${wrapped ? ' inside a full document' : ''}`, async () => {
          let small = Infinity;
          let big = Infinity;
          for (let i = 0; i < 2; i++) {
            small = Math.min(small, await cpuOf(AccessibilityModule, ext, build(unit, SMALL, wrapped)));
            big = Math.min(big, await cpuOf(AccessibilityModule, ext, build(unit, BIG, wrapped)));
          }
          const ratio = big / Math.max(small, FLOOR_MS);
          assert.ok(ratio < MAX_RATIO, `${label(unit)} .${ext} wrapped=${wrapped}: ${small.toFixed(1)} ms -> ${big.toFixed(1)} ms for 8x input (ratio ${ratio.toFixed(1)}, linear is ~8)`);
        });
      }
    }
  }

  it('1,000,000 bytes of each shape runs through accessibility.run in linear time (8x growth, hang guard)', () => {
    const r = spawnSync(process.execPath, [__filename, '--guard'], { encoding: 'utf8', timeout: 240000, maxBuffer: 1 << 24 });
    assert.strictEqual(r.status, 0, `guard child did not finish (status ${r.status}, signal ${r.signal})`);
    const rows = JSON.parse(r.stdout);
    assert.strictEqual(rows.length, ALL.length * 4);
    for (const row of rows) {
      // Growth at 8x (125,000 -> 1,000,000 bytes) plus a hang guard; never an absolute ceiling on a loaded runner.
      const ratio = row.ms / Math.max(row.msSmall, FLOOR_MS);
      assert.ok(ratio < MAX_RATIO, `${row.unit} .${row.ext} wrapped=${row.wrapped}: ${row.msSmall.toFixed(1)} ms -> ${row.ms.toFixed(1)} ms for 8x input (ratio ${ratio.toFixed(1)}, linear is ~8)`);
      assert.ok(row.ms < HANG_GUARD_MS, `${row.unit} .${row.ext} wrapped=${row.wrapped}: ${row.ms.toFixed(0)} ms CPU for 1,000,000 bytes (hang guard ${HANG_GUARD_MS} ms)`);
    }
  });
});

describe('scan-scope markup helpers: same result as the regexes they replaced', () => {
  const html = (t) => S.stripHtmlComments(t);
  const same = (re, t, fn) => assert.strictEqual(fn(t), t.replace(re, ''), JSON.stringify(t));

  it('terminated comments are removed, text around them is kept', () => {
    assert.strictEqual(html('a<!-- x -->b<!--y-->c'), 'abc');
    assert.strictEqual(html('<!---->x'), 'x');
    assert.strictEqual(html(''), '');
    assert.strictEqual(html(null), '');
  });
  it('nested-looking comment ends at the first closer', () => {
    assert.strictEqual(html('<!-- <!-- -->tail -->'), 'tail -->');
  });
  it('`<!-->` and `--!>` are not terminated comments (as the regex)', () => {
    assert.strictEqual(html('<!-->x'), '<!-->x');
    assert.strictEqual(html('<!-- x --!> y'), '<!-- x --!> y');
  });
  it('conditional comments are comments', () => {
    assert.strictEqual(html('<!--[if mso]><v:x/><![endif]-->k'), 'k');
  });
  it('UNTERMINATED opener stays as text; an earlier terminated comment is still removed', () => {
    assert.strictEqual(html('<!-- never closed'), '<!-- never closed');
    assert.strictEqual(html('<!-- a --><!-- never'), '<!-- never');
  });
  it('comment markers inside script / style text are plain comments to the scanner (the regex did the same)', () => {
    same(/<!--[\s\S]*?-->/g, '<script>var s = "<!-- not code -->";</script>', html);
    same(/<!--[\s\S]*?-->/g, '<style>/* <!-- */ a{}</style> --> z', html);
  });
  it('CRLF inside a comment is spanned', () => {
    assert.strictEqual(html('a<!--\r\nx\r\n-->b'), 'ab');
  });
  it('fill callback receives the comment and replaces it', () => {
    assert.strictEqual(S.stripHtmlComments('a<!--xy-->b', (m) => ' '.repeat(m.length)), 'a         b');
  });

  it('tags: `>` ends a tag even inside an attribute value (as the regex); `<>` is no tag', () => {
    same(/<[^>]+>/g, '<a title="a>b">t</a>', (t) => S.stripTags(t));
    same(/<[^>]+>/g, 'x<>y<b>z', (t) => S.stripTags(t));
    same(/<[^>]+>/g, '<<a>q', (t) => S.stripTags(t));
    same(/<[^>]+>/g, 'a < b and c > d <p\nclass=x>', (t) => S.stripTags(t));
    assert.strictEqual(S.stripTags('a<b'), 'a<b');
    assert.strictEqual(S.stripTags(''), '');
  });

  it('elements: lazy to the first closer, case-insensitive, unterminated stays', () => {
    const re = /<(script|noscript|template|style)\b[\s\S]*?<\/\1\s*>/gi;
    for (const t of ['a<script>x</script>b<STYLE>y</style >c', '<script>1</script><script>2', '<script>x</SCRIPT>', '<scripts>x</scripts>', '<template><template>x</template></template>', '<style a="</style>">q</style>']) {
      same(re, t, (x) => S.stripElements(x, ['script', 'noscript', 'template', 'style']));
    }
    assert.strictEqual(S.stripElements('<script>a</script>x', ['script'], undefined, false), 'x');
  });

  it('template tags and JSX / HTML comments: leftmost span wins (alternation semantics)', () => {
    same(/\{%[\s\S]*?%\}|\{#[\s\S]*?#\}|<%[\s\S]*?%>/g, 'a{% if %}b{# c #}d<% e %>f{% open', (t) => S.stripTemplateTags(t));
    same(/\{%[\s\S]*?%\}|\{#[\s\S]*?#\}|<%[\s\S]*?%>/g, '{% <% %} %>', (t) => S.stripTemplateTags(t));
    const re = /<!--[\s\S]*?-->|\{\s*\/\*(?:(?!\*\/)[\s\S])*\*\/\s*\}/g;
    for (const t of ['a{/* x */}b<!-- y -->c', '{ /* x */ }', '{/* x */ y}', '{/* <!-- */} <!-- x -->', 'x{/* open', '{/* a */ {/* b */}', '{\n/*\n*/\n}']) {
      assert.strictEqual(S.replaceMarkupComments(t, () => ''), t.replace(re, ''), JSON.stringify(t));
    }
  });

  it('bodyInner: first <body> to first </body>; null when either is missing', () => {
    assert.strictEqual(S.bodyInner('<html><BODY class=a>hi</body></html>'), 'hi');
    assert.strictEqual(S.bodyInner('<body>x'), null);
    assert.strictEqual(S.bodyInner('<body'), null);
    assert.strictEqual(S.bodyInner('x'), null);
  });

  it('isSpaShell / isScriptCarrier keep their answers (control pair)', () => {
    assert.strictEqual(S.isSpaShell('<html><body><div id="root"></div><script>1</script></body></html>'), true);
    assert.strictEqual(S.isSpaShell('<html><body><div id="root"></div><p>This page has real copy that is long enough to count.</p></body></html>'), false);
    assert.strictEqual(S.isScriptCarrier('<html><head></head><body><script>close()</script><!-- c --></body></html>'), true);
    assert.strictEqual(S.isScriptCarrier('<html><head></head><body><p>x</p></body></html>'), false);
    assert.strictEqual(S.isScriptCarrier('<html><head></head><body>{% block content %}{% endblock %}</body></html>'), false);
  });
});

describe('scan-scope helpers called directly are linear (CPU-time growth, 8x input)', () => {
  const S2 = require('../src/core/scan-scope');
  const calls = {
    stripHtmlComments: (t) => S2.stripHtmlComments(t),
    stripTags: (t) => S2.stripTags(t),
    stripElements: (t) => S2.stripElements(t, ['script', 'noscript', 'template', 'style']),
    stripElementsExact: (t) => S2.stripElements(t, ['script'], undefined, false, true),
    replaceMarkupComments: (t) => S2.replaceMarkupComments(t, (m) => m),
    stripTemplateTags: (t) => S2.stripTemplateTags(t),
    bodyInner: (t) => S2.bodyInner(t),
    isSpaShell: (t) => S2.isSpaShell(wrap(t)),
    isScriptCarrier: (t) => S2.isScriptCarrier(wrap(t)),
  };
  const cpu = (fn, t) => { const c0 = process.cpuUsage(); fn(t); const c = process.cpuUsage(c0); return (c.user + c.system) / 1e3; };
  for (const [name, fn] of Object.entries(calls)) {
    it(`${name}: every shape grows linearly`, () => {
      for (const unit of ALL) {
        let small = Infinity;
        let big = Infinity;
        for (let i = 0; i < 2; i++) {
          small = Math.min(small, cpu(fn, build(unit, SMALL, false)));
          big = Math.min(big, cpu(fn, build(unit, BIG, false)));
        }
        const ratio = big / Math.max(small, FLOOR_MS);
        assert.ok(ratio < MAX_RATIO, `${name} on ${label(unit)}: ${small.toFixed(1)} ms -> ${big.toFixed(1)} ms for 8x input (ratio ${ratio.toFixed(1)})`);
      }
      const hang = cpu(fn, build(ALL[1], 1000000, false));
      assert.ok(hang < HANG_GUARD_MS, `${name}: ${hang.toFixed(0)} ms CPU for 1,000,000 bytes (hang guard ${HANG_GUARD_MS} ms)`);
    });
  }
});

// Differential: the old regexes, copied verbatim, are the oracle (isSpaShell / isScriptCarrier as they were on the base).
const OLD = {
  isSpaShell(content) {
    const html = String(content || '');
    const m = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (!m) return false;
    const body = m[1]
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '');
    const hasMount = /<app-root\b|<(?:div|main)[^>]*\bid=["'](?:root|app|__next|__nuxt|svelte|q-app)["']/i.test(body);
    const text = body.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    return hasMount && text.length < 40;
  },
  isScriptCarrier(content) {
    const html = String(content || '');
    if (!/<html[\s>]/i.test(html) || !/<head[\s>]/i.test(html)) return false;
    const m = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (!m) return false;
    const body = m[1]
      .replace(/<(script|noscript|template|style)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '');
    if (/\{\{|\{%-?\s*(?:block|include|extends|embed|macro|call)\b|<%[-=]/.test(body)) return false;
    const rest = body
      .replace(/\{%[\s\S]*?%\}|\{#[\s\S]*?#\}|<%[\s\S]*?%>/g, '');
    return !/<[a-zA-Z]/.test(rest) && rest.trim() === '';
  },
};

describe('spaced closers: each converted site reproduces its OWN old regex', () => {
  const page = (inner) => `<html><head></head><body>${inner}</body></html>`;
  const mount = '<div id="root"></div>';
  it('isSpaShell keeps the EXACT closer: `</SCRIPT >` does not close a script (old regex)', () => {
    for (const t of [page(`${mount}<script>a</SCRIPT >`), page(`${mount}<script>a</script >b</script>`), page(`${mount}<noscript>x</noscript >y</noscript>`), page(`${mount}<script>a</script>`)]) {
      assert.strictEqual(S.isSpaShell(t), OLD.isSpaShell(t), t);
    }
    assert.strictEqual(S.isSpaShell(page(`${mount}<script>a</script >b</script>`)), OLD.isSpaShell(page(`${mount}<script>a</script >b</script>`)));
  });
  it('isScriptCarrier keeps the TOLERANT closer: `</script >` closes a script (old regex)', () => {
    for (const t of [page('<script>a</script >'), page('<script>a</SCRIPT\n>'), page('<style>a</style ><p>x</p>'), page('<template>a</template >')]) {
      assert.strictEqual(S.isScriptCarrier(t), OLD.isScriptCarrier(t), t);
    }
    assert.strictEqual(S.isScriptCarrier(page('<script>a</script >')), true);
  });
  it('stripElements: exactCloser is opt-in, default is whitespace-tolerant (API unchanged)', () => {
    assert.strictEqual(S.stripElements('<script>a</script >b', ['script']), 'b');
    assert.strictEqual(S.stripElements('<script>a</script >b', ['script'], undefined, undefined, true), '<script>a</script >b');
    assert.strictEqual(S.stripElements('<script>a</script>b', ['script'], undefined, false, true), 'b');
  });
});

describe('seeded differential fuzz: 20,000 inputs per site against the old regexes', () => {
  const AL = ['<', '>', '!', '-', '/', '=', '"', ' ', '\n', '\r', 'a', 'body', 'script', 'BODY', 'Script', '<!--', '-->', '<body>', '</body>', '</body >', '<script>', '</script>', '</script >', '</SCRIPT >', '<noscript>', '</noscript>', '</noscript >', '<style>', '</style >', '<template>', '</template >',
    '{%', '%}', '{#', '#}', '<%', '%>', '{/*', '*/}', '{ /* ', ' */ }', '<div id="root">', '</div>', '<html>', '<head>', '</head>', '<app-root>', 'x'];
  let seed = 20261123;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const inputs = [];
  for (let i = 0; i < 20000; i++) {
    const n = Math.floor(rnd() * (i % 2 ? 14 : 40));
    let t = i % 4 === 0 ? '<html><head></head><body>' : '';
    for (let j = 0; j < n; j++) t += AL[Math.floor(rnd() * AL.length)];
    if (i % 4 === 0) t += rnd() < 0.8 ? '</body></html>' : '';
    inputs.push(t);
  }
  const SITES = {
    isSpaShell: [(t) => S.isSpaShell(t), OLD.isSpaShell],
    isScriptCarrier: [(t) => S.isScriptCarrier(t), OLD.isScriptCarrier],
    stripHtmlComments: [(t) => S.stripHtmlComments(t), (t) => t.replace(/<!--[\s\S]*?-->/g, '')],
    stripTags: [(t) => S.stripTags(t), (t) => t.replace(/<[^>]+>/g, '')],
    replaceMarkupComments: [(t) => S.replaceMarkupComments(t, (m) => m.replace(/[^\n]/g, ' ')), (t) => t.replace(/<!--[\s\S]*?-->|\{\s*\/\*(?:(?!\*\/)[\s\S])*\*\/\s*\}/g, (m) => m.replace(/[^\n]/g, ' '))],
    stripTemplateTags: [(t) => S.stripTemplateTags(t), (t) => t.replace(/\{%[\s\S]*?%\}|\{#[\s\S]*?#\}|<%[\s\S]*?%>/g, '')],
    bodyInner: [(t) => S.bodyInner(t), (t) => { const m = t.match(/<body[^>]*>([\s\S]*?)<\/body>/i); return m ? m[1] : null; }],
    'stripElements (4 names, tolerant)': [(t) => S.stripElements(t, ['script', 'noscript', 'template', 'style']), (t) => t.replace(/<(script|noscript|template|style)\b[\s\S]*?<\/\1\s*>/gi, '')],
    'stripElements (script, exact, no boundary)': [(t) => S.stripElements(t, ['script'], undefined, false, true), (t) => t.replace(/<script[\s\S]*?<\/script>/gi, '')],
    'stripElements (noscript, exact, no boundary)': [(t) => S.stripElements(t, ['noscript'], undefined, false, true), (t) => t.replace(/<noscript[\s\S]*?<\/noscript>/gi, '')],
  };
  for (const [name, [now, old]] of Object.entries(SITES)) {
    it(name, () => {
      let diffs = 0;
      let first = null;
      for (const t of inputs) {
        if (now(t) !== old(t)) { diffs++; first = first || t; }
      }
      assert.strictEqual(diffs, 0, `${name}: ${diffs} of ${inputs.length} inputs differ; first: ${JSON.stringify(first)}`);
    });
  }
});
