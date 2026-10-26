// a11y:input-label — an <input> whose ATTRIBUTE SET is spliced in by the
// template engine is a parametrised partial: its id / aria-* arrive with the
// splice, from whoever renders it, and that caller owns the <label for>
// (django forms/templates/django/forms/widgets/input.html:1 and four twins:
// `<input type="{{ widget.type }}" name="{{ widget.name }}"{% include
// "django/forms/widgets/attrs.html" %}>`, labelled by the field template's
// `<label for="{{ field.id_for_label }}">`). Reported as a warning, like a
// fragment. Controls: template values INSIDE quoted attributes, a conditional
// boolean attribute, Angular bindings, a JSX spread (deliberately not
// trusted, #842) and the real unlabelled checkbox of cleanarchitecture
// todo.component.html:39 keep blocking.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const AccessibilityModule = require('../src/modules/accessibility');

function judge(rel, content) {
  const checks = [];
  new AccessibilityModule()._checkFormLabels(rel, content, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
  const fired = checks.filter((c) => !c.p && c.n.startsWith('a11y:input-label:'));
  return { blocking: fired.filter((c) => c.severity !== 'warning').length, warning: fired.filter((c) => c.severity === 'warning').length };
}

const WIDGET = 'django/forms/templates/django/forms/widgets/input.html';

describe('a11y:input-label — an attribute set spliced in by the template engine', () => {
  for (const [label, tag] of [
    ['{% include "…attrs.html" %} (django widgets/input.html:1)', '<input type="{{ widget.type }}" name="{{ widget.name }}"{% if widget.value != None %} value="{{ widget.value|stringformat:\'s\' }}"{% endif %}{% include "django/forms/widgets/attrs.html" %}>'],
    ['{% include %} after a clear checkbox (clearable_file_input.html:5)', '{{ widget.input_text }}:{% endif %}\n<input type="{{ widget.type }}" name="{{ widget.name }}"{% include "django/forms/widgets/attrs.html" %}>'],
    ['a {% for %} over the attrs dict', '<input type="text"{% for name, value in widget.attrs.items %} {{ name }}="{{ value }}"{% endfor %}>'],
    ['a bare {{ attrs|xmlattr }} (Jinja)', '<input type="text" {{ attrs|xmlattr }}>'],
  ]) {
    it(`NEGATIVE: ${label} is a warning, not blocking`, () => {
      assert.deepStrictEqual(judge(WIDGET, tag), { blocking: 0, warning: 1 });
    });
  }

  for (const [label, tag] of [
    ['template values inside quoted attributes only', '<input type="text" name="{{ field.html_name }}" value="{{ field.value }}">'],
    ['a conditional boolean attribute', '<input type="text" name="q"{% if required %} required{% endif %}>'],
    ['Angular two-way binding (cleanarchitecture todo.component.html:39)', '<input type="checkbox" [(ngModel)]="item.done" (change)="updateItem(item)" />'],
  ]) {
    it(`POSITIVE: ${label} still blocks`, () => {
      assert.deepStrictEqual(judge(WIDGET, tag), { blocking: 1, warning: 0 });
    });
  }

  it('POSITIVE: a JSX spread is not a splice the rule trusts (react-hook-form spreads name/onChange, never a label)', () => {
    assert.deepStrictEqual(judge('src/pages/signup.tsx', "export const F = () => <form><input {...register('email')} /></form>;"), { blocking: 1, warning: 0 });
  });
});

describe('a11y:input-label — review 913ef1e3 (non-blocking note: Jinja expressions)', () => {
  it('POSITIVE: a conditional Jinja expression writes one attribute, it does not splice the set', () => {
    assert.deepStrictEqual(judge('templates/page.html', '<input type="checkbox" name="agree" {{ \'checked\' if agreed }}>'), { blocking: 1, warning: 0 });
  });

  it('control: a dotted attrs expression with a filter is still a splice', () => {
    assert.deepStrictEqual(judge(WIDGET, '<input type="text" {{ widget.attrs|xmlattr }}>'), { blocking: 0, warning: 1 });
  });
});
