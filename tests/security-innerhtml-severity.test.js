// GT-F.263 holdout 3 (go-gitea, mastodon, wagtail, wp-graphql, 2026-11-25): 49 innerHTML findings,
// none a demonstrated injection. The rule is a warning unless the right-hand side visibly carries
// attacker-controlled data. FIRES rows are the nearest real defect; QUIET rows are the real lines.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-sec-ih-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

async function sev(body) {
  for (const e of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, e), { recursive: true, force: true });
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src/a.js'), body);
  const checks = [];
  await new SecurityModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); }, addInfo() {} }, { projectRoot: tmp });
  return checks.filter((c) => !c.passed && c.name.startsWith('security:innerHTML')).map((c) => c.severity || 'error');
}

describe('security: innerHTML severity follows the source of the markup', () => {
  for (const [label, src] of [
    ['HTML from the app server (go-gitea repo-issue-content.ts:82)', 'commentDiffData.innerHTML = resp.diffHtml;'],
    ['a builder helper (go-gitea search.ts:22)', 'item.innerHTML = buildResultHTML(result);'],
    ['a multi-line static template (wagtail Panel/index.ts:108)', 'errorContainer.innerHTML = `\n  <svg class="icon"></svg>\n`;'],
    ['an own-outerHTML copy (wagtail FormsetController.ts:248)', 'newElement.innerHTML = element.outerHTML.replace(re, x);'],
    ['an html tag-template helper (go-gitea errors.ts:33)', 'el.innerHTML = html`<div class="ui ${msgType}"></div>`;'],
  ]) {
    it(`WARNING, not an error: ${label}`, async () => {
      assert.deepStrictEqual(await sev(`${src}\n`), ['warning']);
    });
  }
  it('FIRES as an error: the page address', async () => {
    assert.deepStrictEqual(await sev('el.innerHTML = location.hash;\n'), ['error']);
    assert.deepStrictEqual(await sev('el.innerHTML = "<p>" + document.referrer + "</p>";\n'), ['error']);
    assert.deepStrictEqual(await sev('el.innerHTML = document.URL;\n'), ['error']);
  });
  it('FIRES as an error: a URL search parameter, directly or through a variable', async () => {
    assert.deepStrictEqual(await sev('el.innerHTML = new URLSearchParams(location.search).get("q");\n'), ['error']);
    assert.deepStrictEqual(await sev('const q = new URL(href).searchParams.get("q");\nel.innerHTML = "<b>" + q + "</b>";\n'), ['error']);
  });
  it('FIRES as an error: postMessage data, but only in a file that listens for messages', async () => {
    assert.deepStrictEqual(await sev('window.addEventListener("message", (event) => {\n  el.innerHTML = event.data;\n});\n'), ['error']);
    assert.deepStrictEqual(await sev('function f(event) {\n  el.innerHTML = event.data;\n}\n'), ['warning']);
  });
  it('FIRES as an error: a request body echoed back', async () => {
    assert.deepStrictEqual(await sev('el.innerHTML = req.body.html;\n'), ['error']);
  });
  const FIRE = {
    'input.value': 'out.innerHTML = input.value;\n',
    'e.target.value in an input handler': 'input.addEventListener("input", (e) => { out.innerHTML = e.target.value; });\n',
    'localStorage': 'out.innerHTML = localStorage.getItem("x");\n',
    'sessionStorage': 'out.innerHTML = sessionStorage.getItem("x");\n',
    'useParams destructured': 'const { id } = useParams();\nout.innerHTML = id;\n',
    'useRouter().query': 'out.innerHTML = useRouter().query.q;\n',
    'useSearchParams().get': 'const sp = useSearchParams();\nout.innerHTML = sp.get("q");\n',
    'this.$route.query': 'out.innerHTML = this.$route.query.q;\n',
    'this.$route.params': 'out.innerHTML = this.$route.params.id;\n',
    'clipboardData': 'out.innerHTML = e.clipboardData.getData("text/html");\n',
    'dataTransfer': 'out.innerHTML = ev.dataTransfer.getData("text");\n',
    'fetched JSON': 'fetch(userUrl).then(r => r.json()).then(d => { el.innerHTML = d.html; });\n',
    'bare window.location': 'out.innerHTML = window.location;\n',
    'two hops': 'const a = location.hash;\nconst b = a.slice(1);\nout.innerHTML = b;\n',
    'destructured req.body': 'const { html } = req.body;\nout.innerHTML = html;\n',
    'wrapped sink, tainted call site far away': `function render(h) {\n  out.innerHTML = h;\n}\n${'// pad\n'.repeat(30)}render(location.hash);\n`,
    'wrapped sink, two-level wrapper': 'function a(h) { out.innerHTML = h; }\nfunction b(x) { a(x); }\nb(location.hash);\n',
    'message handler param under another name': 'window.addEventListener("message", (m) => { const d = m.data; out.innerHTML = d; });\n',
  };
  for (const [label, src] of Object.entries(FIRE)) {
    it(`FIRES as an error: ${label}`, async () => {
      assert.deepStrictEqual(await sev(src), ['error']);
    });
  }
  for (const [label, src] of Object.entries({
    'props.html': 'out.innerHTML = props.html;\n',
    'dataset': 'out.innerHTML = el.dataset.html;\n',
    'getAttribute': 'out.innerHTML = el.getAttribute("title");\n',
    'xhr.responseText': 'out.innerHTML = xhr.responseText;\n',
    'history.state': 'out.innerHTML = history.state.x;\n',
    'prompt()': 'out.innerHTML = prompt("x");\n',
    'wrapped sink, only untainted call sites': 'function render(h) { out.innerHTML = h; }\nrender(buildHtml());\n',
    'wrapped sink, no call site in the file': 'export function render(h) { out.innerHTML = h; }\n',
  })) {
    it(`QUIET (warning): ${label}`, async () => {
      assert.deepStrictEqual(await sev(src), ['warning']);
    });
  }
  it('QUIET: a variable that is not tainted stays a warning', async () => {
    assert.deepStrictEqual(await sev('const q = compute();\nel.innerHTML = "<b>" + q + "</b>";\n'), ['warning']);
  });
});
