// a11y:landmark-main — a document whose <body> holds no static content (only
// a <script>) has no landmarks in the file to audit: whatever it shows is
// rendered at runtime, as with an SPA shell (django admin
// templates/admin/popup_response.html:4-10: a page that runs
// popup_response.js and closes itself). Controls: django
// views/templates/csrf_403.html (h1 + paragraphs, no <main>), a body that is
// only `{{ content }}`, a layout whose body is only `{% block %}`s (content
// arrives from child templates), an {% include %} and a script beside one
// visible element keep firing — and the same carrier still gets its <html lang> finding (that one is real: the
// translated <title> is announced in the wrong language).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const AccessibilityModule = require('../src/modules/accessibility');

function landmark(rel, content) {
  const checks = [];
  new AccessibilityModule()._checkLandmarks(rel, content, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
  return checks.filter((c) => !c.p).map((c) => c.n);
}

const doc = (body, head = "<head><title>{% translate 'Popup closing…' %}</title></head>") => `{% load i18n static %}<!DOCTYPE html>\n<html>\n  ${head}\n  <body>\n${body}\n  </body>\n</html>\n`;

const POPUP = doc([
  '    <script id="django-admin-popup-response-constants"',
  '            src="{% static "admin/js/popup_response.js" %}"',
  '            data-popup-response="{{ popup_response_data }}"',
  '            {% csp_nonce_attr %}>',
  '    </script>',
].join('\n'));

describe('a11y:landmark-main — a script carrier has no content to structure', () => {
  it('NEGATIVE: django admin/popup_response.html (body is one <script>) gets no landmark finding', () => {
    assert.strictEqual(require('../src/core/scan-scope').isScriptCarrier(POPUP), true);
    assert.deepStrictEqual(landmark('admin/popup_response.html', POPUP), []);
  });

  it('NEGATIVE: a body of scripts, noscript and template control tags only', () => {
    const page = doc('{% if debug %}<script src="x.js"></script>{% endif %}\n<noscript>Enable JavaScript</noscript>\n<!-- nothing else -->');
    assert.deepStrictEqual(landmark('popup.html', page), []);
  });

  for (const [label, body] of [
    ['django csrf_403.html (h1 + paragraphs)', '<div id="summary">\n  <h1>{{ title }} <span>(403)</span></h1>\n  <p>{{ main }}</p>\n</div>'],
    ['a body that is only {{ content }} (template output is text)', '{{ content }}'],
    ['a layout whose body is only {% block %}s (content comes from child templates)', '{% block content %}{% endblock %}'],
    ['a body with an {% include %}', '{% include "body.html" %}'],
    ['a <script> beside one visible element', '<script src="a.js"></script>\n<p>Closing…</p>'],
  ]) {
    it(`POSITIVE: ${label} still fires`, () => {
      const page = doc(body);
      assert.deepStrictEqual(landmark('views/templates/page.html', page), ['a11y:landmark-main:views/templates/page.html']);
    });
  }

  it('POSITIVE: the carrier keeps its <html lang> finding (only content-structure checks are skipped)', () => {
    const checks = [];
    new AccessibilityModule()._checkLanguageAttribute('admin/popup_response.html', POPUP, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
    assert.deepStrictEqual(checks.filter((c) => !c.p).map((c) => c.n), ['a11y:html-lang:admin/popup_response.html']);
  });
});

describe('a11y:landmark-main — review 913ef1e3 (finding 6)', () => {
  it('POSITIVE: an Express/EJS layout whose body is unescaped output (<%- include %><%- body %>) still fires', () => {
    const layout = '<!doctype html><html lang="en"><head><title>x</title><meta name="viewport" content="width=device-width"></head><body><%- include(\'header\') %><%- body %></body></html>';
    assert.deepStrictEqual(landmark('views/layout.html', layout), ['a11y:landmark-main:views/layout.html']);
  });
});
