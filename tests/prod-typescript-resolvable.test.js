'use strict';

/**
 * GT-F.51 — Production `typescript` resolvability on the paid fix path.
 *
 * `website/app/lib/cross-fix-syntax-gate.js` runs on the paid `/api/scan/fix`
 * route (plus `dependency-upgrade-patcher.js` and `refactor-executor.js`) and
 * loads `typescript` via `require('typescript')` to syntax-check `.ts`/`.tsx`/
 * `.mts`/`.cts`/`.jsx` fixes before opening a customer PR. Previously,
 * `typescript` lived only in `website/package.json` `devDependencies` (and was
 * marked `"dev": true` in `website/package-lock.json`), so a production install
 * (`npm ci --omit=dev` / `NODE_ENV=production`) omitted it and caused every
 * TypeScript fix on the paid path to skip syntax validation.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WEBSITE = path.join(ROOT, 'website');
const FIX_LIB_DIR = path.join(WEBSITE, 'app', 'lib');
const SYNTAX_GATE_PATH = path.join(FIX_LIB_DIR, 'cross-fix-syntax-gate.js');

const {
  checkTsSyntax,
  validateFixesSyntax,
  summariseSyntaxGate,
} = require(SYNTAX_GATE_PATH);

describe('GT-F.51: website production dependency contract for typescript', () => {
  const webPkg = JSON.parse(fs.readFileSync(path.join(WEBSITE, 'package.json'), 'utf8'));
  const webLock = JSON.parse(fs.readFileSync(path.join(WEBSITE, 'package-lock.json'), 'utf8'));
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const nextConfig = fs.readFileSync(path.join(WEBSITE, 'next.config.ts'), 'utf8');

  it('website/package.json declares typescript in production dependencies (not devDependencies)', () => {
    const prodSpec = webPkg.dependencies && webPkg.dependencies.typescript;
    assert.ok(
      prodSpec,
      'typescript must be in website/package.json "dependencies" so production installs resolve it on the paid fix path',
    );
    assert.match(
      prodSpec,
      /^\d+\.\d+\.\d+$/,
      `typescript should be pinned to an exact version in website/package.json, got ${prodSpec}`,
    );
    assert.equal(
      webPkg.devDependencies && webPkg.devDependencies.typescript,
      undefined,
      'typescript must not remain duplicated in website/package.json devDependencies',
    );
  });

  it('website/package-lock.json marks typescript as a production dependency (not dev: true)', () => {
    const prodSpec = webPkg.dependencies.typescript;
    const rootEntry = webLock.packages && webLock.packages[''];
    assert.ok(rootEntry, 'website/package-lock.json must contain root package entry ""');
    assert.equal(
      rootEntry.dependencies && rootEntry.dependencies.typescript,
      prodSpec,
      'website/package-lock.json packages[""].dependencies.typescript must match website/package.json',
    );
    assert.equal(
      rootEntry.devDependencies && rootEntry.devDependencies.typescript,
      undefined,
      'website/package-lock.json packages[""].devDependencies must not list typescript',
    );

    const installed = webLock.packages['node_modules/typescript'];
    assert.ok(installed, 'website/package-lock.json must include node_modules/typescript');
    assert.equal(
      installed.version,
      prodSpec,
      `lockfile resolves typescript@${installed.version}, but website/package.json pins ${prodSpec}`,
    );
    assert.notEqual(
      installed.dev,
      true,
      'node_modules/typescript must not have dev: true or npm ci --omit=dev will drop it in production',
    );
  });

  it('website/next.config.ts keeps typescript in serverExternalPackages', () => {
    const m = /serverExternalPackages\s*:\s*\[([^\]]*)\]/.exec(nextConfig);
    assert.ok(m, 'website/next.config.ts must declare serverExternalPackages');
    assert.match(
      m[1],
      /["']typescript["']/,
      'serverExternalPackages must include "typescript" so production/standalone builds keep require("typescript") external and traced',
    );
  });

  it('root package.json (@gatetest/cli) keeps typescript as an optional peer dependency', () => {
    assert.equal(
      rootPkg.dependencies && rootPkg.dependencies.typescript,
      undefined,
      '@gatetest/cli must not bundle typescript as a forced CLI runtime dependency',
    );
    assert.ok(
      rootPkg.peerDependencies && rootPkg.peerDependencies.typescript,
      '@gatetest/cli must keep typescript in peerDependencies',
    );
    assert.equal(
      rootPkg.peerDependenciesMeta &&
        rootPkg.peerDependenciesMeta.typescript &&
        rootPkg.peerDependenciesMeta.typescript.optional,
      true,
      '@gatetest/cli must keep typescript marked optional in peerDependenciesMeta',
    );
  });
});

describe('GT-F.51: runtime resolution and paid fix syntax-gate controls', () => {
  it('require.resolve("typescript") succeeds from the paid fix runtime path and loads compiler APIs', () => {
    const resolved = require.resolve('typescript', { paths: [FIX_LIB_DIR] });
    assert.ok(
      resolved.includes(path.join('node_modules', 'typescript')),
      `expected typescript resolved inside node_modules, got ${resolved}`,
    );
    // eslint-disable-next-line global-require
    const ts = require(resolved);
    assert.equal(typeof ts.createSourceFile, 'function', 'ts.createSourceFile must be a function');
    assert.equal(typeof ts.transpileModule, 'function', 'ts.transpileModule must be a function');

    const sf = ts.createSourceFile(
      'probe.ts',
      'export const greet = (name: string): string => `hi ${name}`;',
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    );
    assert.equal((sf.parseDiagnostics || []).length, 0);

    const transpiled = ts.transpileModule('export const n: number = 42;', {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      reportDiagnostics: true,
    });
    assert.equal((transpiled.diagnostics || []).length, 0);
    assert.match(transpiled.outputText, /exports\.n\s*=\s*42/);
  });

  it('positive control: valid TS and TSX fixes are genuinely parsed and verified (unverified is undefined)', () => {
    const tsRes = checkTsSyntax(
      'export interface User { id: string; }\nexport const getId = (u: User): string => u.id;\n',
      'src/user.ts',
    );
    assert.equal(tsRes.ok, true);
    assert.equal(
      tsRes.unverified,
      undefined,
      `checkTsSyntax must use the real TypeScript compiler, not pass unverified (${tsRes.reason})`,
    );

    const tsxRes = checkTsSyntax(
      'export function Badge({ label }: { label: string }) { return <span>{label}</span>; }\n',
      'src/Badge.tsx',
    );
    assert.equal(tsxRes.ok, true);
    assert.equal(
      tsxRes.unverified,
      undefined,
      `checkTsSyntax must parse TSX with the real compiler (${tsxRes.reason})`,
    );

    const gate = validateFixesSyntax({
      fixes: [
        { file: 'src/user.ts', fixed: 'export const ok: boolean = true;\n', original: '', issues: ['rule-1'] },
        { file: 'src/Badge.tsx', fixed: 'export const B = () => <div>ok</div>;\n', original: '', issues: ['rule-2'] },
      ],
    });
    assert.equal(gate.rejected.length, 0);
    assert.equal(gate.accepted.length, 2);
    for (const item of gate.accepted) {
      assert.equal(item.unverified, undefined, `${item.file} must be verified, not passed unchecked`);
    }
    assert.equal(summariseSyntaxGate(gate), 'syntax gate: 2 fixes validated, all clean');
  });

  it('negative control: syntactically broken TS and TSX fixes are rejected by the paid fix gate', () => {
    const badTs = checkTsSyntax('export const broken = (x: { : number) => x;\n', 'src/broken.ts');
    assert.equal(badTs.ok, false);
    assert.equal(badTs.unverified, undefined);
    assert.match(badTs.reason, /^syntax error:/);

    const badTsx = checkTsSyntax('export const Broken = () => <div><span></div>;\n', 'src/Broken.tsx');
    assert.equal(badTsx.ok, false);
    assert.equal(badTsx.unverified, undefined);
    assert.match(badTsx.reason, /^syntax error:/);

    const gate = validateFixesSyntax({
      fixes: [
        { file: 'src/good.ts', fixed: 'export const safe: number = 1;\n', original: '', issues: ['i'] },
        { file: 'src/bad.ts', fixed: 'export const x: = ;;;(\n', original: '', issues: ['i'] },
        { file: 'src/bad.tsx', fixed: 'export const C = () => <div<;\n', original: '', issues: ['i'] },
      ],
    });
    assert.equal(gate.accepted.length, 1);
    assert.equal(gate.accepted[0].file, 'src/good.ts');
    assert.equal(gate.accepted[0].unverified, undefined);
    assert.equal(gate.rejected.length, 2);
    assert.deepEqual(
      gate.rejected.map((r) => ({ file: r.file, language: r.language })),
      [
        { file: 'src/bad.ts', language: 'ts' },
        { file: 'src/bad.tsx', language: 'tsx' },
      ],
    );
    for (const r of gate.rejected) {
      assert.match(r.reason, /^syntax error:/);
    }
  });

  it('honesty control: if typescript is unresolvable in a stripped runtime, gate discloses unverified instead of faking clean', () => {
    const probe = `
      const Module = require('node:module');
      const orig = Module._resolveFilename;
      Module._resolveFilename = function (req, ...rest) {
        if (req === 'typescript') {
          const err = new Error("Cannot find module 'typescript'");
          err.code = 'MODULE_NOT_FOUND';
          throw err;
        }
        return orig.call(this, req, ...rest);
      };
      const gate = require(${JSON.stringify(SYNTAX_GATE_PATH)});
      const res = gate.validateFixesSyntax({
        fixes: [{ file: 'src/a.ts', fixed: 'export const a: number = 1;\\n', original: '', issues: [] }],
      });
      process.stdout.write(JSON.stringify({
        accepted: res.accepted,
        rejected: res.rejected,
        summary: gate.summariseSyntaxGate(res),
      }));
    `;
    const run = spawnSync(process.execPath, ['-e', probe], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.rejected.length, 0);
    assert.equal(parsed.accepted.length, 1);
    assert.equal(parsed.accepted[0].unverified, true);
    assert.match(parsed.accepted[0].unverifiedReason, /typescript unavailable/);
    assert.match(parsed.summary, /NONE verified/);
    assert.match(parsed.summary, /NOT syntax-checked/);
  });
});
