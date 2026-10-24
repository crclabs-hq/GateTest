// a11y:contrast-static — a compiled stylesheet repeats its source's defect.
// spring-petclinic src/main/scss/header.scss:57 `.navbar li:hover > a {
// color: #eeeeee; background-color: #6db33f; }` (2.22:1, REAL) is compiled
// by libsass (pom.xml:352-358) into src/main/resources/static/resources/css/
// petclinic.css:9493, which ends `/*# sourceMappingURL=… */`. One defect,
// reported twice. A pair in a stylesheet carrying the compiler's mark that a
// source stylesheet in the repo also declares (same selector, same colours)
// is reported once, on the source. Controls: the source keeps firing; a
// compiled pair with no source in the repo (Bootstrap from a webjar) keeps
// firing; a hand-written .css (no compiler mark) with the same pair keeps
// firing beside the .scss.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AccessibilityModule = require('../src/modules/accessibility');

function contrast(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-a11y-css-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new AccessibilityModule()._checkColorContrast(root, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
    return checks.filter((c) => !c.p && (c.severity || 'error') === 'error').map((c) => `${c.file}:${c.line}`).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const SCSS = '.navbar .navbar-text {\n  margin-top: 0;\n}\n.navbar li:hover > a {\n  color: #eeeeee;\n  background-color: #6db33f;\n}\n';
const COMPILED = (extra = '') => `/*! Bootstrap */\n${extra}.navbar .navbar-text {\n  margin-top: 0; }\n\n.navbar li:hover > a {\n  color: #eeeeee;\n  background-color: #6db33f; }\n\n/*# sourceMappingURL=../../../../../../target/petclinic.css.map */\n`;
const SRC = 'src/main/scss/header.scss';
const OUT = 'src/main/resources/static/resources/css/petclinic.css';

describe('a11y:contrast-static — a compiled stylesheet is reported on its source', () => {
  it('NEGATIVE: the compiled copy of a source pair is not reported again (spring-petclinic petclinic.css:9493)', () => {
    assert.deepStrictEqual(contrast({ [SRC]: SCSS, [OUT]: COMPILED() }), [`${SRC}:4`]);
  });

  it('POSITIVE: a compiled pair with no source in the repo (a webjar\'s Bootstrap) still fires', () => {
    const vendor = '.btn-light {\n  color: #f8f9fa;\n  background-color: #e2e6ea; }\n';
    // Located at line 1: the rule's selector capture starts at the comment before it.
    const fired = contrast({ [SRC]: SCSS, [OUT]: COMPILED(vendor) });
    assert.ok(fired.includes(`${OUT}:1`), fired.join());
    assert.ok(fired.includes(`${SRC}:4`), fired.join());
  });

  it('POSITIVE: a hand-written .css (no compiler mark) with the same pair still fires beside the .scss', () => {
    const handWritten = COMPILED().replace(/\/\*# sourceMappingURL=[^*]*\*\/\n/, '');
    assert.deepStrictEqual(contrast({ [SRC]: SCSS, [OUT]: handWritten }), [`${OUT}:5`, `${SRC}:4`]);
  });

  it('POSITIVE: the compiled file alone (source not in the repo) still fires', () => {
    assert.deepStrictEqual(contrast({ [OUT]: COMPILED() }), [`${OUT}:5`]);
  });
});
