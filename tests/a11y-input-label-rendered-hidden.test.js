// a11y:input-label — a control hidden at render (display:none) is not in the
// accessibility tree, so its missing name cannot block (django admin
// auth/user/change_password.html:26, registration/password_reset_confirm.html:25:
// a password-manager username hint with `class="hidden"`, admin base.css:342
// `.hidden { display: none !important; }`). It stays on record as a warning:
// a script can un-hide it. Controls: visually-hidden classes that KEEP the
// control in the tree, a responsive "shown at md" class list, a lookalike
// token, an attribute VALUE that says hidden, and spring-petclinic
// findOwners.html:14 (a label with no `for`) keep blocking.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const AccessibilityModule = require('../src/modules/accessibility');

const REL = 'django/contrib/admin/templates/registration/page.html';

function judge(content, rel = REL) {
  const checks = [];
  new AccessibilityModule()._checkFormLabels(rel, content, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
  const fired = checks.filter((c) => !c.p && c.n.startsWith('a11y:input-label:'));
  return { blocking: fired.filter((c) => c.severity !== 'warning').length, warning: fired.filter((c) => c.severity === 'warning').length };
}

describe('a11y:input-label — hidden at render', () => {
  for (const [label, tag] of [
    ['class="hidden" (django admin change_password.html:26)', '<input type="text" name="username" value="{{ original.get_username }}" class="hidden">'],
    ['class="hidden" with no type (password_reset_confirm.html:25)', '<input class="hidden" autocomplete="username" value="{{ form.user.get_username }}">'],
    ['the boolean hidden attribute', '<input type="text" name="nickname" hidden>'],
    ['class="d-none" (Bootstrap)', '<input type="text" name="nickname" class="form-control d-none">'],
    ['inline style display:none', '<input type="text" name="nickname" style="margin: 0; display: none">'],
  ]) {
    it(`NEGATIVE: ${label} is a warning, not blocking`, () => {
      assert.deepStrictEqual(judge(`<form method="post">\n  ${tag}\n</form>`), { blocking: 0, warning: 1 });
    });
  }

  for (const [label, tag] of [
    ['class="sr-only" (visually hidden, still in the tree)', '<input type="text" name="q" class="sr-only">'],
    ['class="visually-hidden"', '<input type="text" name="q" class="visually-hidden">'],
    ['class="hidden md:block" (shown from md up)', '<input type="text" name="q" class="hidden md:block">'],
    ['class="d-none d-md-inline" (shown from md up)', '<input type="text" name="q" class="d-none d-md-inline">'],
    ['class="hidden-xs" (a different token)', '<input type="text" name="q" class="form-control hidden-xs">'],
    ['name="hidden" (a value, not the attribute)', '<input type="text" name="hidden" value="x">'],
  ]) {
    it(`POSITIVE: ${label} still blocks`, () => {
      assert.deepStrictEqual(judge(`<form method="post">\n  ${tag}\n</form>`), { blocking: 1, warning: 0 });
    });
  }

  it('POSITIVE: spring-petclinic findOwners.html:14 — a label with no `for` — still blocks', () => {
    const page = [
      '<form th:object="${owner}" th:action="@{/owners}" method="get" class="form-horizontal" id="search-owner-form">',
      '  <div class="form-group">',
      '    <label class="col-sm-2 control-label">Last name</label>',
      '    <div class="col-sm-10">',
      '      <input class="form-control" th:field="*{lastName}" size="30" maxlength="80" />',
      '    </div>',
      '  </div>',
      '</form>',
    ].join('\n');
    assert.deepStrictEqual(judge(page, 'src/main/resources/templates/owners/findOwners.html'), { blocking: 1, warning: 0 });
  });
});

describe('a11y:input-label — the opening tag is read in linear time', () => {
  // The tag is read by an attribute grammar (no private quote counter —
  // tests/string-guard-canonical.test.js). Every token ends at a boundary it
  // cannot share with the next, so a tag that never closes fails fast
  // instead of backtracking exponentially.
  for (const [label, tail] of [
    ['bare names', 'a '.repeat(1500)],
    ['run-together name=value pairs', 'a=b'.repeat(700)],
    ['unclosed template tags', '{% x %'.repeat(300)],
    ['a run of equals signs', '='.repeat(2000)],
  ]) {
    it(`${label} with no closing >`, () => {
      const started = process.hrtime.bigint();
      assert.strictEqual(new AccessibilityModule()._openingTag(`<input ${tail}`, 0), '');
      assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 250, 'took too long');
    });
  }
});
