// a11y:input-label — shapes from the Tallrig triage (2026-10-04: 60 findings,
// 51 real, 9 false) and the recall gaps it exposed. Each quiet shape sits
// beside the control that must still fire.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const AccessibilityModule = require('../src/modules/accessibility');

function fired(rel, content) {
  const checks = [];
  new AccessibilityModule()._checkFormLabels(rel, content, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
  return checks.filter((c) => !c.p && c.n.startsWith('a11y:input-label:'));
}

describe('a11y:input-label — <Field label> render prop', () => {
  it('quiet: <input {...control}> inside an open <Field label=…>', () => {
    assert.strictEqual(fired('src/routes/dns-import.tsx', [
      '<Field id="di-tok" label="Cloudflare API token" grow>',
      '  {(control) => (',
      '    <input {...control} type="password" autocomplete="off" />',
      '  )}',
      '</Field>',
    ].join('\n')).length, 0);
  });
  it('control: a spread with no labelled wrapper still fires', () => {
    assert.strictEqual(fired('src/routes/x.tsx', 'const X = (p) => <div><input {...p.rest} class="x" /></div>;').length, 1);
  });
  it('control: a spread inside a <Field> with no label= still fires', () => {
    assert.strictEqual(fired('src/routes/x.tsx', '<Field id="a">{(control) => (<input {...control} />)}</Field>').length, 1);
  });
  it('control: a closed <Field label> above does not label a later input', () => {
    assert.strictEqual(fired('src/routes/x.tsx', [
      '<Field label="A" id="a">{(c) => <input {...c} />}</Field>',
      '<div><input {...other} /></div>',
    ].join('\n')).length, 1);
  });
});

describe('a11y:input-label — code samples in template strings', () => {
  it('quiet: a top-level `const EXAMPLE = `…`;` code sample', () => {
    assert.strictEqual(fired('src/routes/docs/catalog.tsx', [
      'const INPUT_EXAMPLE = `import { Input } from "@ui";',
      '<input placeholder="your-project-name" />`;',
      'export default () => <pre>{INPUT_EXAMPLE}</pre>;',
    ].join('\n')).length, 0);
  });
  it('control: a JSX attribute template does not hide the input', () => {
    assert.strictEqual(fired('src/routes/x.tsx', 'export const F = () => <input class={`${a} ${b}`} placeholder="x" />;').length, 1);
  });
});

describe('a11y:input-label — <select> and <textarea> (recall)', () => {
  it('fires: an unlabelled <select> and <textarea>', () => {
    const hits = fired('src/routes/x.tsx', [
      'export const F = () => (<div>',
      '  <select class="vx-select" value={v()}><option>a</option></select>',
      '  <textarea name="body" placeholder="Describe"></textarea>',
      '</div>);',
    ].join('\n'));
    assert.strictEqual(hits.length, 2);
    assert.match(hits[0].message, /<select> missing accessible label/);
  });
  it('quiet: labelled by aria-label, a wrapping <label>, or a native title', () => {
    assert.strictEqual(fired('src/routes/x.tsx', [
      'export const F = () => (<div>',
      '  <select aria-label="Status filter"><option>a</option></select>',
      '  <label>Body <textarea name="body"></textarea></label>',
      '  <select name="merge_strategy" title="Choose how commits are combined"><option>m</option></select>',
      '</div>);',
    ].join('\n')).length, 0);
  });
});

describe('a11y:input-label — type is read from the element itself', () => {
  it('an input with no type next to a hidden input is judged, not skipped', () => {
    const hits = fired('src/routes/x.tsx', 'export const F = () => (<form><input class="sto-search" placeholder="Filter" /><input type="hidden" name="_csrf" /></form>);');
    assert.strictEqual(hits.length, 1);
    assert.match(hits[0].message, /type="text"/);
  });
});

describe('a11y:input-label — severity of the newly read elements', () => {
  it('<select>/<textarea> report as warnings; an unlabelled <input> stays an error', () => {
    const hits = fired('src/routes/x.tsx', 'export const F = () => (<div><select name="a"></select><input name="b" /></div>);');
    assert.deepStrictEqual(hits.map((h) => h.severity || 'error'), ['warning', 'error']);
  });
});

describe('a11y:input-label — template-engine placeholders', () => {
  it('quiet: a Thymeleaf th:replace placeholder (spring-petclinic owner form)', () => {
    assert.strictEqual(fired('templates/owners/form.html', '<form>\n  <input th:replace="~{fragments/inputField :: input (#{firstName}, \'firstName\', \'text\')}" />\n  <button type="submit">Add</button>\n</form>').length, 0);
  });
  it('control: a th:field input with no label still fires', () => {
    assert.strictEqual(fired('templates/owners/find.html', '<form>\n  <input th:field="*{lastName}" size="30" />\n  <button type="submit">Find</button>\n</form>').length, 1);
  });
});

describe('a11y:input-label — an id is a label only when something names it (Gluecron, 2026-10-04)', () => {
  it('fires (warning): a literal id nothing points at', () => {
    const hits = fired('src/routes/x.tsx', 'export const F = () => (<form><input id="q" placeholder="Search" /></form>);');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].severity, 'warning');
  });
  it('quiet: <label for>, htmlFor, aria-labelledby, or a computed id', () => {
    for (const src of [
      'export const F = () => (<form><label for="q">Search</label><input id="q" /></form>);',
      'export const F = () => (<form><label htmlFor="q">Search</label><input id="q" /></form>);',
      'export const F = () => (<form><h2 id="h">Search</h2><input id="q" aria-labelledby="h" /></form>);',
      'export const F = (p) => (<form><label for={p.id}>Search</label><input id={p.id} /></form>);',
    ]) assert.strictEqual(fired('src/routes/x.tsx', src).length, 0, src);
  });
});

describe('a11y:input-label — a JSX comment does not swallow the rest of the file', () => {
  it('an interface with a JSDoc block before an unlabelled input still fires', () => {
    const src = [
      'interface Props {',
      '  /** the user id */',
      '  id: string;',
      '}',
      'export const F = (p: Props) => (<form><input name="q" />{/* search */}</form>);',
    ].join('\n');
    assert.strictEqual(fired('src/routes/x.tsx', src).length, 1);
  });
  it('control: a real JSX comment around an input still hides it', () => {
    assert.strictEqual(fired('src/routes/x.tsx', 'export const F = () => (<form>{/* <input name="q" /> */}</form>);').length, 0);
  });
});
