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
// The 1,000,000-byte absolute guard runs in a child process so a regression
// that hangs fails by timeout instead of hanging the suite.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SHAPES = ['<!--', '<!--[if ', '<!--[if mso ', '<table', '<link ', '<', '<a href="', '<script', '<style', '<body', '{/* ', '{%', '<%', '<!---->x<!--'];
const wrap = (s) => `<!DOCTYPE html><html><head></head><body>${s}</body></html>`;
const build = (unit, bytes, wrapped) => {
  const body = unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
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

if (process.argv[2] === '--guard') {
  // child: 1,000,000 bytes of every shape, as .html and .tsx, bare and wrapped
  (async () => {
    const AccessibilityModule = require('../src/modules/accessibility');
    const worst = [];
    for (const unit of SHAPES) {
      for (const ext of ['html', 'tsx']) {
        for (const wrapped of [false, true]) {
          const ms = await cpuOf(AccessibilityModule, ext, build(unit, 1000000, wrapped));
          worst.push({ unit, ext, wrapped, ms });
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

const SMALL = 24 * 1024;
const BIG = SMALL * 8;
const FLOOR_MS = 25; // a small run under this is noise: the ratio is taken against the floor
const MAX_RATIO = 24; // linear ~8, quadratic ~64

describe('html scans are linear (CPU-time growth, 8x input)', () => {
  for (const unit of SHAPES) {
    for (const ext of ['html', 'tsx']) {
      for (const wrapped of [false, true]) {
        it(`${JSON.stringify(unit)} x N as .${ext}${wrapped ? ' inside a full document' : ''}`, async () => {
          let small = Infinity;
          let big = Infinity;
          for (let i = 0; i < 2; i++) {
            small = Math.min(small, await cpuOf(AccessibilityModule, ext, build(unit, SMALL, wrapped)));
            big = Math.min(big, await cpuOf(AccessibilityModule, ext, build(unit, BIG, wrapped)));
          }
          const ratio = big / Math.max(small, FLOOR_MS);
          assert.ok(ratio < MAX_RATIO, `${JSON.stringify(unit)} .${ext} wrapped=${wrapped}: ${small.toFixed(1)} ms -> ${big.toFixed(1)} ms for 8x input (ratio ${ratio.toFixed(1)}, linear is ~8)`);
        });
      }
    }
  }

  it('1,000,000 bytes of each shape runs through accessibility.run in under 1 s of CPU', () => {
    const r = spawnSync(process.execPath, [__filename, '--guard'], { encoding: 'utf8', timeout: 240000, maxBuffer: 1 << 24 });
    assert.strictEqual(r.status, 0, `guard child did not finish (status ${r.status}, signal ${r.signal})`);
    const rows = JSON.parse(r.stdout);
    assert.strictEqual(rows.length, SHAPES.length * 4);
    for (const row of rows) {
      assert.ok(row.ms < 1000, `${JSON.stringify(row.unit)} .${row.ext} wrapped=${row.wrapped}: ${row.ms.toFixed(0)} ms CPU for 1,000,000 bytes`);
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
