// A route folder named `build` is source, not build output; an import used only in JSX is used;
// an unused import carries its line. Nyilo 2026-11-23 (`@gatetest/cli@1.63.0 --suite full`).
// Fixtures are synthetic, modelled on the shapes reported; none is the customer's code.
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const DeadCodeModule = require('../src/modules/dead-code');
const CodeQualityModule = require('../src/modules/code-quality');
const { buildImportGraph } = require('../src/core/import-graph');
const { isSourceNamedDir, isExcludedDirAt } = require('../src/core/walk-excludes');
const { getScanIgnoreMatcher, clearScanIgnoreMatcherCache } = require('../src/core/gitignore');

function write(root, rel, body) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

async function orphans(root) {
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  await new DeadCodeModule().run(result, { projectRoot: root });
  return result.checks.filter((c) => c.name.startsWith('dead-code:orphan-file:')).map((c) => c.file).sort();
}

const TSCONFIG = '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n';
const LIB = 'export function redactEvent(e: unknown) { return e; }\nexport const LIMIT = 4;\n';

describe('a source folder named like build output is read', () => {
  it('Nyilo shape: a lib file imported only from src/app/api/v2/build/.../route.ts is not an orphan', async () => {
    const root = makeTempDir('gt-nyilo-build-');
    write(root, 'tsconfig.json', TSCONFIG);
    write(root, 'src/lib/engine/redact.ts', LIB);
    write(root, 'src/app/api/v2/build/engine/stream/route.ts',
      'import { redactEvent } from "@/lib/engine/redact";\nexport async function POST() { return redactEvent({}); }\n');
    assert.deepStrictEqual(await orphans(root), []);
  });

  it('CONTROL (must fire): the same tree with no importer reports the file as an orphan', async () => {
    const root = makeTempDir('gt-nyilo-orphan-');
    write(root, 'tsconfig.json', TSCONFIG);
    write(root, 'src/lib/engine/redact.ts', LIB);
    write(root, 'src/app/api/v2/build/engine/stream/route.ts', 'export async function POST() { return 1; }\n');
    assert.deepStrictEqual(await orphans(root), ['src/lib/engine/redact.ts']);
  });

  it('CONTROL (must stay excluded): a top-level build/ is output, its importer does not count', async () => {
    const root = makeTempDir('gt-nyilo-out-');
    write(root, 'src/lib/util.ts', LIB);
    write(root, 'build/bundle.js', 'import { redactEvent } from "../src/lib/util";\nexport const x = redactEvent;\n');
    const files = buildImportGraph({ projectRoot: root }).files.map((f) => path.relative(root, f).replace(/\\/g, '/'));
    assert.ok(!files.includes('build/bundle.js'), files.join(','));
    assert.ok(files.includes('src/lib/util.ts'));
  });

  it('CONTROL: an Android-style app/build output stays excluded, a Next app/api/build route is read', () => {
    assert.strictEqual(isSourceNamedDir(['app'], 'build'), false);
    assert.strictEqual(isExcludedDirAt(['app'], 'build'), true);
    assert.strictEqual(isSourceNamedDir(['app', 'api'], 'build'), true);
    assert.strictEqual(isSourceNamedDir(['src', 'app'], 'build'), true);
    assert.strictEqual(isSourceNamedDir([], 'build'), false);
    assert.strictEqual(isSourceNamedDir(['src'], 'node_modules'), false);
    assert.strictEqual(isSourceNamedDir(['src'], 'dist'), false);
  });

  it('the scan ignore matcher keeps src/.../build/route.ts and still drops build/ at the root', () => {
    const root = makeTempDir('gt-nyilo-ign-');
    clearScanIgnoreMatcherCache();
    const m = getScanIgnoreMatcher(root);
    assert.strictEqual(m('src/app/api/v2/build/engine/stream/route.ts', false), false);
    assert.strictEqual(m('build/bundle.js', false), true);
    assert.strictEqual(m('app/build/generated/R.java', false), true);
  });
});

describe('unused-import: JSX usage counts, and the finding has a line', () => {
  function unused(rel, content) {
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    new CodeQualityModule()._checkUnusedImports(rel, content, content.split('\n'), result);
    return result.checks.filter((c) => c.name.startsWith('quality:unused-import:'));
  }

  it('Nyilo shapes: <Link>, {when(x)}, <Cell/>, <TypedPrompt /> are uses', () => {
    const src = [
      'import Link from "next/link";',
      'import { when, day } from "@/lib/time";',
      'import { Cell } from "./Cell";',
      'import { TypedPrompt } from "./TypedPrompt";',
      'export default function Page({ e }: { e: { at: string } }) {',
      '  return (<div><Link href="/a">a</Link>{when(e.at)} {day(e.at)}<Cell/><TypedPrompt /></div>);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(unused('src/app/admin/page.tsx', src), []);
  });

  it('CONTROL (must fire, with a line): an import used nowhere, not even in JSX', () => {
    const src = [
      'import Link from "next/link";',
      'import {',
      '  when,',
      '  day,',
      '} from "@/lib/time";',
      'export default function Page() { return <div>{day(1)}</div>; }',
    ].join('\n');
    const hits = unused('src/app/admin/page.tsx', src);
    assert.deepStrictEqual(hits.map((c) => c.name.split(':').pop()).sort(), ['Link', 'when']);
    const line = (n) => hits.find((c) => c.name.endsWith(`:${n}`)).line;
    assert.strictEqual(line('Link'), 1);
    assert.strictEqual(line('when'), 3);
  });
});
