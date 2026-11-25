// a11y:input-label — a control whose id is handed to a wrapper component that
// renders the `<label htmlFor>` is labelled by that wrapper (Nyilo FactsForm,
// 2026-11-23: `<FieldShell id="whatYouDo" label=…><textarea id="whatYouDo"/>`,
// FieldShell renders `<label htmlFor={id}>`). The verdict needs the wrapper's
// definition, read from this file or a relative import. Controls: a wrapper
// that does not render the label, a wrapper given a DIFFERENT id, a wrapper
// whose definition is not in the repo (a warning, "not verified"), and a bare
// control with no label at all still fire.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const AccessibilityModule = require('../src/modules/accessibility');
const { makeTempDir } = require('./helpers/tmp-dir');

async function judge(files) {
  const tmp = makeTempDir('gt-a11y-wrap-');
  for (const [rel, c] of Object.entries(files)) {
    const f = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, c);
  }
  const checks = [];
  const r = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
  await new AccessibilityModule().run(r, { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } });
  const fired = checks.filter((c) => !c.passed && c.name.startsWith('a11y:input-label:'));
  return { blocking: fired.filter((c) => c.severity !== 'warning').length, warning: fired.filter((c) => c.severity === 'warning').length, notVerified: fired.filter((c) => /not verified/.test(c.message)).length };
}

const SHELL = (body) => `function FieldShell({ id, label, children }) {\n  return (<div>${body}{children}</div>);\n}\n`;
const FORM = (tag, shellProps = 'id="whatYouDo" label="What?"') =>
  `export function F() {\n  return (<form><FieldShell ${shellProps}>\n    ${tag}\n  </FieldShell></form>);\n}\n`;

describe('a11y:input-label — a wrapper that renders the label for the control id', () => {
  it('NEGATIVE: same-file wrapper renders <label htmlFor={id}> for the textarea id', async () => {
    const src = SHELL('<label htmlFor={id}>{label}</label>') + FORM('<textarea id="whatYouDo" name="w" />');
    assert.deepStrictEqual(await judge({ 'src/F.tsx': src }), { blocking: 0, warning: 0, notVerified: 0 });
  });

  it('NEGATIVE: wrapper imported from a relative file, and an <input>, are judged the same way', async () => {
    const shell = 'export function FieldShell({ id, label, children }) {\n  return <div><label htmlFor={id}>{label}</label>{children}</div>;\n}\n';
    const form = "import { FieldShell } from './Shell';\n" + FORM('<input id="whatYouDo" name="w" />');
    assert.deepStrictEqual(await judge({ 'src/Shell.tsx': shell, 'src/F.tsx': form }), { blocking: 0, warning: 0, notVerified: 0 });
  });

  it('POSITIVE: the wrapper renders no <label> (a bare div) — the control is still unlabelled', async () => {
    const src = SHELL('') + FORM('<input id="whatYouDo" name="w" />');
    assert.deepStrictEqual(await judge({ 'src/F.tsx': src }), { blocking: 0, warning: 1, notVerified: 0 });
  });

  it('POSITIVE: the wrapper labels a DIFFERENT id than the control carries', async () => {
    const src = SHELL('<label htmlFor={id}>{label}</label>') + FORM('<input id="other" name="w" />');
    assert.deepStrictEqual(await judge({ 'src/F.tsx': src }), { blocking: 0, warning: 1, notVerified: 0 });
  });

  it('POSITIVE: the wrapper renders htmlFor for a prop other than the one carrying the id', async () => {
    const src = SHELL('<label htmlFor={target}>{label}</label>') + FORM('<input id="whatYouDo" name="w" />');
    assert.deepStrictEqual(await judge({ 'src/F.tsx': src }), { blocking: 0, warning: 1, notVerified: 0 });
  });

  it('POSITIVE: no wrapper and no label at all (no id) blocks', async () => {
    assert.deepStrictEqual(await judge({ 'src/F.tsx': 'export const F = () => <form><input name="q" /></form>;\n' }), { blocking: 1, warning: 0, notVerified: 0 });
  });

  it('NOT CHECKED: the wrapper carries the id and a label but is defined outside the repo — a warning, never silent', async () => {
    const form = "import { FieldShell } from '@acme/ui';\n" + FORM('<input id="whatYouDo" name="w" />');
    assert.deepStrictEqual(await judge({ 'src/F.tsx': form }), { blocking: 0, warning: 1, notVerified: 1 });
  });

  // Review of #10154: a label that is commented out or conditional is not verified.
  it('NOT CHECKED: a label behind `&&` or a ternary in the wrapper is conditional — a warning, not a pass', async () => {
    for (const body of ['{label && <label htmlFor={id}>{label}</label>}', '{hint ? <label htmlFor={id}>{label}</label> : null}', '{hint ? null : (<label htmlFor={id}>{label}</label>)}']) {
      const src = SHELL(body) + FORM('<input id="whatYouDo" name="w" />');
      assert.deepStrictEqual(await judge({ 'src/F.tsx': src }), { blocking: 0, warning: 1, notVerified: 1 }, body);
    }
  });
  it('POSITIVE: a commented-out label in the wrapper does not label anything', async () => {
    for (const body of ['{/* <label htmlFor={id}>{label}</label> */}', '{/* old */}\n  // <label htmlFor={id}>{label}</label>']) {
      const src = SHELL(body) + FORM('<input id="whatYouDo" name="w" />');
      assert.deepStrictEqual(await judge({ 'src/F.tsx': src }), { blocking: 0, warning: 1, notVerified: 0 }, body);
    }
  });
  it('NEGATIVE: an unconditional label still passes beside a comment', async () => {
    const src = SHELL('{/* the label */}<label htmlFor={id}>{label}</label>') + FORM('<input id="whatYouDo" name="w" />');
    assert.deepStrictEqual(await judge({ 'src/F.tsx': src }), { blocking: 0, warning: 0, notVerified: 0 });
  });
});
