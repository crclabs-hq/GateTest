'use strict';
// Item 10: zodSchemaPresence judges named-export components; nothing applicable is NOT CHECKED.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const ZodSchemaPresence = require('../src/modules/zod-schema');

async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-zod-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', dependencies: { zod: '^3.0.0', react: '^18.0.0' } }));
    fs.mkdirSync(path.join(root, 'src'));
    for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(root, 'src', name), src);
    const out = { missing: [], notChecked: 0, passed: [] };
    await new ZodSchemaPresence().run({
      addCheck: (n, p, d = {}) => {
        if (d.notChecked) out.notChecked += 1;
        else if (p === false) out.missing.push(n);
        else out.passed.push(n);
      },
    }, { projectRoot: root });
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('zodSchemaPresence named exports and not-checked (item 10)', () => {
  it('flags named-export components that take props and carry no schema', async () => {
    const r = await scan({
      'Button.tsx': "export function Button({ label }: { label: string }) {\n  return <button>{label}</button>;\n}\n",
      'Card.tsx': "export const Card = ({ title }: { title: string }) => <div>{title}</div>;\n",
      'Row.tsx': "function Row(props: RowProps) {\n  return <tr />;\n}\nexport { Row };\n",
    });
    assert.deepStrictEqual(r.missing.map((n) => n.split(':').pop()).sort(), ['src/Button.tsx', 'src/Card.tsx', 'src/Row.tsx']);
    assert.strictEqual(r.notChecked, 0);
  });

  it('stays quiet when the component validates its props', async () => {
    const r = await scan({
      'Button.tsx': "import { z } from 'zod';\nconst S = z.object({ label: z.string() });\nexport function Button(props: unknown) {\n  const { label } = S.parse(props);\n  return <button>{label}</button>;\n}\n",
    });
    assert.deepStrictEqual(r.missing, []);
    assert.ok(r.passed.includes('zod-schema:all-validated'));
  });

  it('reports NOT CHECKED, not a pass, when no props-accepting component exists', async () => {
    const r = await scan({
      'Logo.tsx': 'export function Logo() {\n  return <svg />;\n}\n',
      'util.tsx': 'export const x = 1;\n',
    });
    assert.deepStrictEqual(r.missing, []);
    assert.strictEqual(r.notChecked, 1);
    assert.ok(!r.passed.includes('zod-schema:no-components'));
  });

  it('a plain helper in a .tsx is not a component, a typed or JSX-returning one is', async () => {
    const helper = await scan({
      'util.tsx': 'export function Helper(x: number) {\n  return x + 1;\n}\nexport function pick<T>(items: T[]) {\n  return items[0];\n}\n',
    });
    assert.deepStrictEqual(helper.missing, []);
    assert.strictEqual(helper.notChecked, 1);
    const typed = await scan({
      'Tag.tsx': 'export const Tag = (props: TagProps): JSX.Element => null as never;\n',
      'Item.tsx': 'export function Item({ id }: { id: string }) {\n  return (\n    <li>{id}</li>\n  );\n}\n',
    });
    assert.deepStrictEqual(typed.missing.map((n) => n.split(':').pop()).sort(), ['src/Item.tsx', 'src/Tag.tsx']);
  });

  // Review 34ddfe45, F3: a component built with React.createElement and no JSX was judged by main and missed here.
  it('judges a component that renders with React.createElement only', async () => {
    const r = await scan({
      'Card.tsx': "import React from 'react';\nexport default function Card({ title }) {\n  return React.createElement('h2', null, title);\n}\n",
      'Badge.tsx': "import { createElement } from 'react';\nexport function Badge(props: BadgeProps) {\n  return createElement('span', null, props.label);\n}\n",
      'Pill.tsx': "import React from 'react';\nexport const Pill = ({ text }: { text: string }) => React.createElement('i', null, text);\n",
    });
    assert.deepStrictEqual(r.missing.map((n) => n.split(':').pop()).sort(), ['src/Badge.tsx', 'src/Card.tsx', 'src/Pill.tsx']);
  });

  it("never judges fewer files than main's component shape: a default export taking destructured props", async () => {
    const r = await scan({ 'Layout.tsx': 'export default function Layout({ children }) {\n  return children;\n}\n' });
    assert.deepStrictEqual(r.missing.map((n) => n.split(':').pop()), ['src/Layout.tsx']);
  });
});
