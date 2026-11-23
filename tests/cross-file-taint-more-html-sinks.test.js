// crossFileTaint control pairs (2026-11-24): HTML-injection sinks the dom-inject
// rule missed (review of PR 10176). Each sink has a line that fires with a
// request-derived value and one that stays quiet with a constant or a
// sanitised value. jQuery method names count only in a file with jQuery evidence.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');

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
  it('a jQuery import with no call also counts as evidence', async () => {
    assert.deepStrictEqual(await sinks(prog('x.html(html);', "import jq from 'jquery';\n")), FIRES);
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
