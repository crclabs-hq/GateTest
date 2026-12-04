// a11y:img-alt — JSX uppercase component <Img> vs intrinsic HTML <img> (issue #30958).
//
// In JSX/TSX/JS/TS, lowercase <img> is the intrinsic DOM element (must still
// fire when missing alt), whereas uppercase <Img> / <IMG> is a custom component
// reference that may handle alt internally and must not trigger a blocking FP.
// In HTML and non-JSX templates (.html, .htm, .php, .vue, .svelte, .astro, live
// fetched pages), tag names are case-insensitive so <IMG> still fires.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const AccessibilityModule = require('../src/modules/accessibility');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function checkDirect(relPath, content) {
  const result = makeResult();
  new AccessibilityModule()._checkImages(relPath, content, result);
  return result.checks.filter((c) => !c.passed && c.name.startsWith('a11y:img-alt:'));
}

describe('a11y:img-alt — JSX uppercase <Img> component vs intrinsic <img> (issue #30958)', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-a11y-jsx-img-'); });
  afterEach(() => { removeTempDir(tmp); });

  const write = (rel, content) => {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };

  const runModule = async () => {
    const result = makeResult();
    await new AccessibilityModule().run(result, {
      projectRoot: tmp,
      getModuleConfig() { return {}; },
      get() { return null; },
    });
    return result.checks.filter((c) => !c.passed && c.name.startsWith('a11y:img-alt:'));
  };

  it('FIRES control 1: lowercase <img src="/a.png" /> without alt still blocks in .tsx and .jsx', async () => {
    write('app/page.tsx', 'export default function Page() { return <main><img src="/a.png" /></main>; }\n');
    write('app/card.jsx', 'export function Card() { return <div><img src="/a.png" /></div>; }\n');
    const findings = await runModule();
    assert.strictEqual(findings.length, 2, JSON.stringify(findings));
    assert.deepStrictEqual(
      findings.map((f) => f.name).sort(),
      ['a11y:img-alt:app/card.jsx', 'a11y:img-alt:app/page.tsx'],
    );
    assert.ok(findings.every((f) => f.severity === undefined), 'blocking error severity preserved');
  });

  it('FIRES control 2: uppercase <IMG src="/a.png"> without alt still blocks in .html and live pages', async () => {
    write('index.html', '<!doctype html><html lang="en"><head><title>t</title></head><body><main><IMG src="/a.png"></main></body></html>\n');
    const findings = await runModule();
    assert.strictEqual(findings.length, 1, JSON.stringify(findings));
    assert.strictEqual(findings[0].name, 'a11y:img-alt:index.html');
    assert.strictEqual(findings[0].severity, undefined);

    for (const rel of ['page.htm', 'view.php', 'Card.vue', 'Card.svelte', 'Hero.astro', 'https://example.com/about']) {
      const direct = checkDirect(rel, '<IMG src="/a.png">');
      assert.strictEqual(direct.length, 1, `expected <IMG> to fire on ${rel}`);
    }
  });

  it('QUIET control 1: uppercase custom JSX component <Img src="/a.png" /> stays quiet in .tsx, .jsx, .ts, .js', async () => {
    write('app/hero.tsx', [
      "import { Img } from '@/ui/Img';",
      'export default function Hero() {',
      '  return <main><Img src="/a.png" className="w-full" /><IMG src="/b.png" /></main>;',
      '}',
    ].join('\n'));
    write('app/banner.jsx', [
      "import Img from './Img';",
      'export function Banner() { return <section><Img src="/a.png" /></section>; }',
    ].join('\n'));
    const findings = await runModule();
    assert.deepStrictEqual(findings, []);

    for (const rel of ['src/view.ts', 'src/view.js', 'docs/page.mdx']) {
      assert.deepStrictEqual(checkDirect(rel, '<Img src="/a.png" />'), [], `expected <Img> quiet on ${rel}`);
    }
  });

  it('QUIET control 2: lowercase <img src="/a.png" alt="Logo" /> stays quiet in .tsx, .jsx, and .html', async () => {
    write('app/logo.tsx', 'export const Logo = () => <img src="/a.png" alt="Logo" />;\n');
    write('app/icon.jsx', 'export const Icon = () => <img src="/a.png" alt="" />;\n');
    write('index.html', '<html lang="en"><head><title>t</title></head><body><main><IMG src="/a.png" ALT="Logo"></main></body></html>\n');
    const findings = await runModule();
    assert.deepStrictEqual(findings, []);
  });

  it('mixed file: fires only on intrinsic <img> line and ignores sibling <Img> component', async () => {
    write('app/mixed.tsx', [
      'export default function Mixed() {',
      '  return (',
      '    <div>',
      '      <Img src="/component.png" />',
      '      <img src="/intrinsic.png" />',
      '    </div>',
      '  );',
      '}',
    ].join('\n'));
    const findings = await runModule();
    assert.strictEqual(findings.length, 1, JSON.stringify(findings));
    assert.strictEqual(findings[0].file, 'app/mixed.tsx');
    assert.strictEqual(findings[0].line, 5);
  });
});
