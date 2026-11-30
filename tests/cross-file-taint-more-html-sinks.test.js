// crossFileTaint control pairs (2026-11-24): HTML-injection sinks the dom-inject
// rule missed (review of PR 10176). Each sink has a line that fires with a
// request-derived value and one that stays quiet with a constant or a
// sanitised value. jQuery method names count only in a file with jQuery evidence.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

async function sinks(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-htmlsinks-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app.js'), src);
    const checks = [];
    await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const prog = (body, head = '') => `${head}function handler(req, el) {\n  const html = req.query.html;\n  ${body}\n}\n`;
const FIRES = ['taint:sink:dom-inject'];
const JQ = "const $ = require('jquery');\n";

const PAIRS = [
  ['setHTMLUnsafe', 'el.setHTMLUnsafe(html);', 'el.setHTMLUnsafe("<b>hi</b>");', 'el.setHTMLUnsafe(DOMPurify.sanitize(html));'],
  ['parseHTMLUnsafe', 'Document.parseHTMLUnsafe(html);', 'Document.parseHTMLUnsafe("<b>hi</b>");', 'Document.parseHTMLUnsafe(DOMPurify.sanitize(html));'],
  ['createContextualFragment', 'range.createContextualFragment(html);', 'range.createContextualFragment("<b>hi</b>");', 'range.createContextualFragment(DOMPurify.sanitize(html));'],
  ['DOMParser text/html', 'new DOMParser().parseFromString(html, "text/html");', 'new DOMParser().parseFromString("<b>hi</b>", "text/html");', 'new DOMParser().parseFromString(DOMPurify.sanitize(html), "text/html");'],
  ['srcdoc property', 'iframe.srcdoc = html;', 'iframe.srcdoc = "<b>hi</b>";', 'iframe.srcdoc = DOMPurify.sanitize(html);'],
  ['setAttribute srcdoc', 'iframe.setAttribute("srcdoc", html);', 'iframe.setAttribute("srcdoc", "<b>hi</b>");', 'iframe.setAttribute("srcdoc", DOMPurify.sanitize(html));'],
  ['writeln', 'document.writeln(html);', 'document.writeln("<b>hi</b>");', 'document.writeln(DOMPurify.sanitize(html));'],
  ['computed innerHTML', 'el["innerHTML"] = html;', 'el["innerHTML"] = "<b>hi</b>";', 'el["innerHTML"] = DOMPurify.sanitize(html);'],
  ['concatenated inner+HTML', 'el["inner" + "HTML"] = html;', 'el["inner" + "HTML"] = "<b>hi</b>";', 'el["inner" + "HTML"] = DOMPurify.sanitize(html);'],
];
const JQ_PAIRS = ['html', 'append', 'prepend', 'before', 'after', 'replaceWith'].map((m) => [
  `jQuery .${m}`, `$(el).${m}(html);`, `$(el).${m}("<b>hi</b>");`, `$(el).${m}(DOMPurify.sanitize(html));`,
]);

describe('crossFileTaint — further HTML sinks, control pairs', () => {
  for (const [name, bad, constant, clean] of PAIRS) {
    it(`${name}: tainted fires, constant and sanitised stay quiet`, async () => {
      assert.deepStrictEqual(await sinks(prog(bad)), FIRES, 'tainted');
      assert.deepStrictEqual(await sinks(prog(constant)), [], 'constant');
      assert.deepStrictEqual(await sinks(prog(clean)), [], 'sanitised');
    });
  }
  for (const [name, bad, constant, clean] of JQ_PAIRS) {
    it(`${name}: tainted fires with jQuery in the file, constant and sanitised stay quiet`, async () => {
      assert.deepStrictEqual(await sinks(prog(bad, JQ)), FIRES, 'tainted');
      assert.deepStrictEqual(await sinks(prog(constant, JQ)), [], 'constant');
      assert.deepStrictEqual(await sinks(prog(clean, JQ)), [], 'sanitised');
    });
  }
});

describe('crossFileTaint — the near misses stay quiet', () => {
  it('jQuery method names without jQuery evidence in the file', async () => {
    assert.deepStrictEqual(await sinks(prog('form.append(html); list.after(html); node.html(html);')), []);
  });
  it('jQuery getter with no argument', async () => {
    assert.deepStrictEqual(await sinks(prog('const t = $(el).html(); use(t);', JQ)), []);
  });
  it('other mime types, other attributes, other computed members', async () => {
    assert.deepStrictEqual(await sinks(prog('new DOMParser().parseFromString(html, "text/xml");')), []);
    assert.deepStrictEqual(await sinks(prog('el.setAttribute("class", html);')), []);
    assert.deepStrictEqual(await sinks(prog('el["title"] = html;')), []);
  });
  it('a jQuery import with no call counts as evidence, for a receiver assigned from $(', async () => {
    assert.deepStrictEqual(await sinks(prog('const box = $("#a"); box.html(html);', "import jq from 'jquery';\n")), FIRES);
    assert.deepStrictEqual(await sinks(prog('x.html(html);', "import jq from 'jquery';\n")), []);
  });
  it('review of 10185: ordinary .append/.after receivers in a jQuery file stay quiet', async () => {
    const lines = [
      'const fd = new FormData(); fd.append("k", html);',
      'const u = new URLSearchParams(); u.append("k", html);',
      'const h = new Headers(); h.append("k", html);',
      'document.body.append(document.createTextNode(html));',
      'document.body.append(html);',
      'moment(html).before(x);',
      'd.after(html);',
    ];
    for (const l of lines) assert.deepStrictEqual(await sinks(prog(l, JQ)), [], l);
  });
  it('review of 10185: a jQuery receiver with the value wrapped in a call stays quiet', async () => {
    assert.deepStrictEqual(await sinks(prog('$("#a").append($("<p>").text(html));', JQ)), []);
    assert.deepStrictEqual(await sinks(prog('$("#a").append(escapeHtml(html));', JQ)), []);
    assert.deepStrictEqual(await sinks(prog('$("#a").append(document.createTextNode(html));', JQ)), []);
  });
  it('review of 10185: a chained jQuery receiver and a template argument still fire', async () => {
    assert.deepStrictEqual(await sinks(prog('$("#a").find("p").append(`<b>${html}</b>`);', JQ)), FIRES);
    assert.deepStrictEqual(await sinks(prog('$("#a").after("<b>" + html);', JQ)), FIRES);
  });
  it('review of 10185 round 2: a chain through a method that ends jQuery-ness stays quiet', async () => {
    const lines = [
      '$("#a").get(0).append(html);',
      '$("#a").data("x").append(html);',
      '$("#a").val().after(html);',
      '$("#a").attr("x").before(html);',
      '$("#a").prop("x").before(html);',
      '$("#a").text().after(html);',
      '$("#a").html().after(html);',
      '$("#a")[0].append(html);',
    ];
    for (const l of lines) assert.deepStrictEqual(await sinks(prog(l, JQ)), [], l);
  });
  it('review of 10185 round 2: a variable bound to a DOM node or reassigned is not a jQuery object', async () => {
    const lines = [
      'const x = $("#a").get(0); x.append(html);',
      'const x = $("#a")[0]; x.append(html);',
      'const x = $("#a").data("k"); x.append(html);',
      'let w = $("#a"); w = new FormData(); w.append("k", html);',
    ];
    for (const l of lines) assert.deepStrictEqual(await sinks(prog(l, JQ)), [], l);
  });
  it('review of 10185 round 2: allowlisted chains and variables bound to them fire', async () => {
    assert.deepStrictEqual(await sinks(prog('$("#a").children().prepend(html);', JQ)), FIRES);
    assert.deepStrictEqual(await sinks(prog('$("#a").find("p").html(html);', JQ)), FIRES);
    assert.deepStrictEqual(await sinks(prog('$("#a").attr("x", "y").addClass("z").append(html);', JQ)), FIRES);
    assert.deepStrictEqual(await sinks(prog('const box = $("#a").find("p"); box.append(html);', JQ)), FIRES);
  });
  it('review of 10185 round 2: a cheerio subpath import is cheerio', async () => {
    assert.deepStrictEqual(await sinks(prog('$("p").html(html);', "const $ = require('cheerio/slim');\n")), []);
  });
  it('review of 10185 round 3: css is a setter only with two arguments or one object literal', async () => {
    assert.deepStrictEqual(await sinks(prog('$("#a").css("x").append(html);', JQ)), [], 'css getter');
    assert.deepStrictEqual(await sinks(prog('$("#a").css("x", "y").append(html);', JQ)), FIRES, 'css two args');
    assert.deepStrictEqual(await sinks(prog('$("#a").css({ color: "red" }).append(html);', JQ)), FIRES, 'css object');
  });
  it('review of 10185 round 3: map, clone, appendTo and prependTo return jQuery', async () => {
    for (const l of ['$("#a").map(fn).append(html);', '$("#a").clone().html(html);', '$("#a").appendTo(box).prepend(html);', '$("#a").prependTo(box).before(html);']) {
      assert.deepStrictEqual(await sinks(prog(l, JQ)), FIRES, l);
    }
  });
  it('review of 10185: cheerio files are not jQuery files', async () => {
    const head = "const cheerio = require('cheerio');\n";
    assert.deepStrictEqual(await sinks(prog('const $ = cheerio.load(page); $("p").html(html);', head)), []);
    assert.deepStrictEqual(await sinks(prog('const $ = cheerio.load(page); $("ul").append(html);', head)), []);
  });
  it('review of 10185: the mime type is read from the call, not from a comment', async () => {
    assert.deepStrictEqual(await sinks(prog('new DOMParser().parseFromString(html, "text/xml"); // not text/html')), []);
    assert.deepStrictEqual(await sinks(prog('el.setAttribute("class", html); // srcdoc')), []);
    assert.deepStrictEqual(await sinks(prog('new DOMParser().parseFromString(html, "text/html"); // note')), FIRES);
  });
});

describe('crossFileTaint — a further sink beside a constant __html keeps the whole line', () => {
  const dsi = '<div dangerouslySetInnerHTML={{ __html: READY }} />';
  it('every further sink on the same line as a constant __html still fires', async () => {
    const lines = ['el.setHTMLUnsafe(html);', 'el.srcdoc = html;', 'range.createContextualFragment(html);', 'document.writeln(html);', '$(el).html(html);', 'new DOMParser().parseFromString(html, "text/html");', 'el.setAttribute("srcdoc", html);'];
    for (const l of lines) {
      const src = `const $ = require('jquery');\nfunction P(req, el) {\n  const html = req.query.html;\n  const READY = '.a{}';\n  return (<div ref={(e) => { ${l} }}>${dsi}</div>);\n}\n`;
      assert.deepStrictEqual(await sinks(src), FIRES, l);
    }
  });
  it('control: a non-jQuery `.html(` / `.append(` beside a constant __html stays quiet', async () => {
    for (const l of ['el.html(html);', 'el.append(html);']) {
      const src = `function P(req, el) {\n  const html = req.query.html;\n  const READY = '.a{}';\n  return (<div ref={(e) => { ${l} }}>${dsi}</div>);\n}\n`;
      assert.deepStrictEqual(await sinks(src), [], l);
    }
  });
});

describe('crossFileTaint — the sink scan of one long line is linear (doctrine 14)', () => {
  // The thunk is called many times (the timer repeats it), so the input directory
  // must outlive every call: remove it after the suite, never inside the thunk (a
  // first version removed it in the thunk and timed an empty run: it passed the old code).
  const roots = [];
  after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
  const makeWork = (unit) => (n) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-htmlsinks-lin-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app.js'), prog(unit.repeat(n), JQ));
    return () => new CrossFileTaint().run({ addCheck() {} }, { projectRoot: root });
  };
  const SIZES = { sizes: [1000, 8000] };
  it('jQuery sinks repeated on one line', async () => {
    await assertNotSuperlinear(assert, 'jquery html x n', makeWork('$("#a").html(html);'), SIZES);
  });
  it('chains and assignments repeated on one line', async () => {
    await assertNotSuperlinear(assert, 'jquery chain x n', makeWork('x = $("#a").find("p").css("a", "b").append(html);'), SIZES);
  });
  it('unbalanced calls repeated on one line', async () => {
    await assertNotSuperlinear(assert, 'unbalanced x n', makeWork('$("#a").html(html, '), SIZES);
  });
});
