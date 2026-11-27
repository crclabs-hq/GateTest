// links — FP shape 8 from the Gluecron scan (2026-10-03 triage): `href="#"` on
// an anchor a script drives is a hook, not a dead link.
//   billing.tsx:832      data-click-target=… (handled in client-js.ts)
//   issues.tsx:1653      class="js-live-link" (set by sse-client.ts)
//   claude-deploy.tsx:641 id="cldploy-detail-link" (set by getElementById)
// Control: a bare `<a href="#">Docs</a>` still fires.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const LinksModule = require('../src/modules/links');

async function deadLinks(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-links-wired-'));
  try {
    for (const [rel, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), c);
    }
    const checks = [];
    await new LinksModule().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root, getModuleConfig() { return {}; }, get() { return null; } });
    const dead = checks.find((c) => c.n === 'links:dead-links' && !c.p);
    return dead ? dead.details.map((d) => `${d.source}:${d.line}`) : [];
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('links — script-wired href="#" (Gluecron FP shape 8)', () => {
  it('NEGATIVE: data-*-target hook (billing.tsx:832)', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/routes/billing.tsx': 'export const B = () => <>Receipts are in the <a href="#" data-click-target="form[action=\'/billing/manage\'] button">Customer Portal</a>.</>;\n',
    }), []);
  });

  it('NEGATIVE: js-* class hook (issues.tsx:1653, pulls.tsx:5214)', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/routes/issues.tsx': 'export const I = () => (\n  <a class="js-live-link" href="#" style="color:inherit;text-decoration:underline">\n    reload to view\n  </a>\n);\n',
    }), []);
  });

  it('NEGATIVE: id looked up by getElementById in another file (claude-deploy.tsx:641)', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/routes/claude-deploy.tsx': [
        'export const D = () => (',
        '  <a',
        '    id="cldploy-detail-link"',
        '    href="#"',
        '    class="cldploy-btn cldploy-btn-primary"',
        '  >',
        '    Open loop dashboard',
        '  </a>',
        ');',
      ].join('\n'),
      'src/client/deploy.ts': "const elDetail = document.getElementById('cldploy-detail-link');\nelDetail.href = '/x';\n",
    }), []);
  });

  it('CONTROL: a bare <a href="#">Docs</a> still fires', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/views/agent-workspace.tsx': 'export const A = () => <nav><a href="#">Docs</a></nav>;\n',
    }), ['src/views/agent-workspace.tsx:1']);
  });

  it('CONTROL: an id nothing looks up, and a non-js class, still fire', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/views/a.tsx': 'export const A = () => <a id="orphan-link" class="btn primary" href="#">Go</a>;\n',
      'src/client/other.ts': "document.getElementById('something-else');\n",
    }), ['src/views/a.tsx:1']);
  });

  it('CONTROL: a hook on a DIFFERENT element does not excuse a bare neighbour', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/views/b.tsx': 'export const B = () => (<div>\n<a class="js-live-link" href="#">live</a>\n<a href="#">Docs</a>\n</div>);\n',
    }), ['src/views/b.tsx:3']);
  });

  it('NEGATIVE: inline click handler on the same tag (JSX onClick, Angular (click), Vue @click, Svelte on:click)', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/NavMenu.jsx': 'export const N = ({ handleLogout }) => <a href="#" onClick={handleLogout}>Log out</a>;\n',
      'src/nav-menu.component.html': '<a href="#" (click)="logout($event)">Log out</a>\n',
      'src/Nav.vue': '<template><a href="#" @click.prevent="logout">Log out</a></template>\n',
      'src/Nav.svelte': '<a href="#" on:click={logout}>Log out</a>\n',
    }), []);
  });

  it('CONTROL: empty inline onclick="" or click handler on a sibling still fires', async () => {
    assert.deepStrictEqual(await deadLinks({
      'src/Empty.html': '<a href="#" onclick="">Dead</a>\n',
      'src/Sibling.jsx': 'export const S = ({ f }) => <><a href="#" onClick={f}>ok</a>\n<a href="#">dead</a></>;\n',
    }), ['src/Empty.html:1', 'src/Sibling.jsx:2']);
  });
});
