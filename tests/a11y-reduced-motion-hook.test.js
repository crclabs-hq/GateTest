'use strict';

// a11y:reduced-motion-js and a reduced-motion HOOK (Tallrig, 2026-11-21): a
// React component whose rAF loop is guarded by framer-motion's
// useReducedMotion() (which reads the media query) fired the rule because the
// file has no literal `prefers-reduced-motion`. The hook counts as the guard
// only when it is (a) imported from a known package, or imported from the repo
// where the definition reads the media query, AND (b) its returned value is
// actually used. Never on a bare import, a comment, a string, a same-file
// function that merely carries the name, or a discarded call.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AccessibilityModule = require('../src/modules/accessibility');

function fired(content, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-a11y-hook-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const file = path.join(root, 'src/components/Loop.tsx');
    const checks = [];
    new AccessibilityModule()._checkReducedMotion('src/components/Loop.tsx', content,
      { addCheck(n, p) { checks.push({ n, p }); } }, { file, projectRoot: root });
    return checks.some((c) => !c.p && c.n.startsWith('a11y:reduced-motion-js:'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const LOOP = `
  function tick() { draw(); requestAnimationFrame(tick); }
  requestAnimationFrame(tick);
`;
const withHook = (imp, body) => `${imp}\nexport function Loop() {\n${body}\n${LOOP}\n}\n`;

const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');

describe('a11y:reduced-motion-js — a reduced-motion hook is the guard only when used as one', () => {
  it('quiet: framer-motion useReducedMotion, value tested', () => {
    assert.equal(fired(withHook(`import { useReducedMotion } from 'framer-motion';`,
      `const reduce = useReducedMotion(); if (reduce) return null;`)), false);
  });
  it('quiet: motion/react, aliased import, value used', () => {
    assert.equal(fired(withHook(`import { useReducedMotion as useRM } from "motion/react";`,
      `const r = useRM(); const speed = r ? 0 : 1; use(speed);`)), false);
  });
  it('quiet: react-spring and mantine (exports confirmed from the packages)', () => {
    assert.equal(fired(withHook(`import { useReducedMotion } from '@react-spring/web';`,
      `const r = useReducedMotion(); if (!r) start();`)), false);
    assert.equal(fired(withHook(`import { useReducedMotion } from '@mantine/hooks';`,
      `const r = useReducedMotion(); if (!r) start();`)), false);
  });
  it('quiet: call result consumed inline, and a namespace import', () => {
    assert.equal(fired(withHook(`import { useReducedMotion } from 'framer-motion';`, `if (useReducedMotion()) return null;`)), false);
    assert.equal(fired(withHook(`import * as fm from 'framer-motion';`, `const r = fm.useReducedMotion(); if (r) return null;`)), false);
  });
  it('quiet: repo hook whose definition reads the media query', () => {
    const def = `export function useReducedMotion() { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }`;
    assert.equal(fired(withHook(`import { useReducedMotion } from '../hooks/useReducedMotion';`,
      `const r = useReducedMotion(); if (r) return null;`), { 'src/hooks/useReducedMotion.ts': def }), false);
  });

  it('fires: imported but never used', () => {
    assert.equal(fired(withHook(`import { useReducedMotion } from 'framer-motion';`, ``)), true);
  });
  it('fires: called and the value discarded, or assigned and never referenced', () => {
    assert.equal(fired(withHook(`import { useReducedMotion } from 'framer-motion';`, `useReducedMotion();`)), true);
    assert.equal(fired(withHook(`import { useReducedMotion } from 'framer-motion';`, `const reduce = useReducedMotion();`)), true);
  });
  it('fires: a same-file function merely named useReducedMotion', () => {
    assert.equal(fired(`function useReducedMotion() { return false; }\nexport function Loop() { const r = useReducedMotion(); if (r) return null; ${LOOP} }`), true);
  });
  it('fires: repo hook whose body does not read the media query, or that cannot be found', () => {
    const imp = `import { useReducedMotion } from '../hooks/useReducedMotion';`;
    const body = `const r = useReducedMotion(); if (r) return null;`;
    assert.equal(fired(withHook(imp, body), { 'src/hooks/useReducedMotion.ts': `export function useReducedMotion() { return false; }` }), true);
    assert.equal(fired(withHook(imp, body), {}), true);
    assert.equal(fired(withHook(imp, body), { 'src/hooks/useReducedMotion.ts': `// prefers-reduced-motion\nexport const useReducedMotion = () => false;` }), true);
  });
  it('fires: unknown package, type-only import, comment or string mention', () => {
    assert.equal(fired(withHook(`import { useReducedMotion } from 'left-pad-motion';`, `const r = useReducedMotion(); if (r) return null;`)), true);
    assert.equal(fired(withHook(`import type { useReducedMotion } from 'framer-motion';`, `const r = 1; if (r) return null;`)), true);
    assert.equal(fired(withHook(`// import { useReducedMotion } from 'framer-motion'; const r = useReducedMotion(); if (r) {}`, ``)), true);
    assert.equal(fired(withHook(``, `const s = "import { useReducedMotion } from 'framer-motion'; const r = useReducedMotion(); if (r) {}";`)), true);
  });
  it('fires: a file with rAF loops and no guard at all', () => {
    assert.equal(fired(LOOP), true);
  });
  it('control: the literal media query (variable or inline) still exempts', () => {
    assert.equal(fired(`const m = window.matchMedia('(prefers-reduced-motion: reduce)'); if (!m.matches) { ${LOOP} }`), false);
    assert.equal(fired(`if (!matchMedia("(prefers-reduced-motion: reduce)").matches) { ${LOOP} }`), false);
  });

  it('named control (the reported shape): framer-motion hook, early return before the rAF loop, and a ternary', () => {
    const early = `import { useReducedMotion } from 'framer-motion';
      export function Spark() {
        const reduce = useReducedMotion();
        useEffect(() => {
          if (reduce) { setValue(target); return; }
          const tick = () => { step(); requestAnimationFrame(tick); };
          requestAnimationFrame(tick);
        }, [reduce]);
        return <span>{reduce ? target : value}</span>;
      }`;
    assert.equal(fired(early), false);
  });
  it('fires: <MotionConfig reducedMotion="user"> in another file does not guard a hand-written rAF loop', () => {
    assert.equal(fired(LOOP, { 'src/App.tsx': `import { MotionConfig } from 'framer-motion';\nexport const App = () => <MotionConfig reducedMotion="user"><Loop /></MotionConfig>;` }), true);
  });
  it('fires: the bare motion package root (the hook lives in motion/react) and a chakra hook import', () => {
    assert.equal(fired(withHook(`import { useReducedMotion } from 'motion';`, `const r = useReducedMotion(); if (r) return null;`)), true);
    assert.equal(fired(withHook(`import { usePrefersReducedMotion } from '@chakra-ui/react';`, `const r = usePrefersReducedMotion(); if (r) return null;`)), true);
  });
  it('fires: an import written inside JSX text, a repo hook that only logs the query string', () => {
    assert.equal(fired(`export const Doc = () => <pre>import {'{'} useReducedMotion {'}'} from 'framer-motion'; const r = useReducedMotion(); if (r) {}</pre>;\n${LOOP}`), true);
    const imp = `import { useReducedMotion } from '../hooks/useReducedMotion';`;
    const body = `const r = useReducedMotion(); if (r) return null;`;
    assert.equal(fired(withHook(imp, body), { 'src/hooks/useReducedMotion.ts': `export function useReducedMotion() { console.log('prefers-reduced-motion'); return false; }` }), true);
  });
  it('quiet: a repo hook that reads the query through useMediaQuery(', () => {
    const imp = `import { useReducedMotion } from '../hooks/useReducedMotion';`;
    assert.equal(fired(withHook(imp, `const r = useReducedMotion(); if (r) return null;`),
      { 'src/hooks/useReducedMotion.ts': `export const useReducedMotion = () => useMediaQuery('(prefers-reduced-motion: reduce)');` }), false);
  });
  it('a hostile file is judged in linear time: bare import lines and a padded file (growth, CPU clock)', async () => {
    const grew1 = await assertGrowsLinearly(assert, 'bare import lines', (n) => { const src = 'import x\n'.repeat(n) + LOOP; return () => fired(src); }, { sizes: [2000, 16000] });
    assert.ok(grew1.tLarge < HANG_GUARD_MS, `growth run ended in ${grew1.tLarge.toFixed(0)} ms of CPU (hang guard)`);
    const grew2 = await assertGrowsLinearly(assert, 'padded file', (n) => { const src = ('const a = 1; // pad\n'.repeat(n * 3)) + 'import x\n'.repeat(n) + LOOP; return () => fired(src); }, { sizes: [625, 5000] });
    assert.ok(grew2.tLarge < HANG_GUARD_MS, `growth run ended in ${grew2.tLarge.toFixed(0)} ms of CPU (hang guard)`);
  });
});
