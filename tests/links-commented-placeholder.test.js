// links:dead-links is judged on the markup a page ships. A placeholder href
// written inside a JS/TS comment or a JSX comment is prose; the same href in
// real markup, or in a template literal that renders to markup, still fires.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const LinksModule = require('../src/modules/links');

async function dead(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-links-cmt-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    await new LinksModule().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root, getModuleConfig() { return {}; }, get() { return null; } });
    return checks.filter((c) => !c.p && c.n === 'links:dead-links').length;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('links:dead-links ignores comments in JS/TS', () => {
  it('QUIET: a line comment naming <a href="#">', async () => {
    const src = ['export function Nav() {', '  // was <a href="#"> before the route existed', '  return <a href="/docs">Docs</a>;', '}'].join('\n');
    assert.strictEqual(await dead({ 'src/Nav.tsx': src }), 0);
  });
  it('QUIET: a block comment and a JSX comment', async () => {
    const src = ['/* legacy: <a href="#">Docs</a> */', 'export const Nav = () => (', '  <nav>{/* <a href="#">todo</a> */}<a href="/docs">Docs</a></nav>', ');'].join('\n');
    assert.strictEqual(await dead({ 'src/Nav2.tsx': src }), 0);
  });
  it('FIRES: a real <a href="#"> in JSX markup', async () => {
    const src = ['export const Nav = () => (', '  <nav><a href="#">Docs</a></nav>', ');'].join('\n');
    assert.strictEqual(await dead({ 'src/Nav3.tsx': src }), 1);
  });
  it('FIRES: markup in a template literal (server-rendered HTML)', async () => {
    const src = ['export const page = () => `<nav><a href="#">Docs</a></nav>`;'].join('\n');
    assert.strictEqual(await dead({ 'src/page.tsx': src }), 1);
  });
  it('FIRES: a real placeholder in an .html file that also has an HTML comment', async () => {
    assert.strictEqual(await dead({ 'public/index.html': '<!-- note -->\n<a href="#">x</a>\n' }), 1);
  });
  it('FIRES: real markup after a comment that mentions the same href, on its own line', async () => {
    const src = ['// <a href="#"> is banned', 'export const Nav = () => <a href="#">x</a>;'].join('\n');
    assert.strictEqual(await dead({ 'src/Nav4.tsx': src }), 1);
  });
});
