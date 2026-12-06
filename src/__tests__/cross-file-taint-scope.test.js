'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, test, expect, beforeEach, afterEach } = require('bun:test');

const {
  RESOLVE_EXTS,
  readFileTextSafe,
  resolveRelativeFile,
  selectIncrementalTaintFiles,
} = require('../core/cross-file-taint-scope');

describe('cross-file-taint-scope', () => {
  let tmpDir;

  function writeSource(relPath, content) {
    const abs = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return abs;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-file-taint-scope-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('RESOLVE_EXTS', () => {
    test('lists supported JS/TS extensions in resolution precedence order', () => {
      expect(RESOLVE_EXTS).toEqual([
        '.ts',
        '.tsx',
        '.js',
        '.jsx',
        '.mjs',
        '.cjs',
        '.mts',
        '.cts',
      ]);
    });
  });

  describe('readFileTextSafe', () => {
    test('returns UTF-8 contents for an existing file', () => {
      const file = writeSource('sample.js', '// café\nconst x = 1;\n');
      expect(readFileTextSafe(file)).toBe('// café\nconst x = 1;\n');
    });

    test('returns empty string for an empty file', () => {
      const file = writeSource('empty.js', '');
      expect(readFileTextSafe(file)).toBe('');
    });

    test('returns null when file does not exist', () => {
      expect(readFileTextSafe(path.join(tmpDir, 'missing.js'))).toBeNull();
    });

    test('returns null when path is a directory', () => {
      expect(readFileTextSafe(tmpDir)).toBeNull();
    });
  });

  describe('resolveRelativeFile', () => {
    test('resolves exact relative specifier when file is in fileSet', () => {
      const target = path.join(tmpDir, 'util.js');
      const fileSet = new Set([target]);
      expect(resolveRelativeFile('./util.js', tmpDir, fileSet)).toBe(target);
    });

    test('resolves extensionless specifier across all RESOLVE_EXTS', () => {
      for (const ext of RESOLVE_EXTS) {
        const target = path.join(tmpDir, `mod${ext}`);
        const fileSet = new Set([target]);
        expect(resolveRelativeFile('./mod', tmpDir, fileSet)).toBe(target);
      }
    });

    test('follows RESOLVE_EXTS precedence when multiple extensions match', () => {
      const tsFile = path.join(tmpDir, 'shared.ts');
      const jsFile = path.join(tmpDir, 'shared.js');
      const fileSet = new Set([jsFile, tsFile]);
      expect(resolveRelativeFile('./shared', tmpDir, fileSet)).toBe(tsFile);
    });

    test('prefers direct extensioned file over directory index file', () => {
      const directFile = path.join(tmpDir, 'feature.js');
      const indexFile = path.join(tmpDir, 'feature', 'index.ts');
      const fileSet = new Set([indexFile, directFile]);
      expect(resolveRelativeFile('./feature', tmpDir, fileSet)).toBe(directFile);
    });

    test('resolves directory index files using RESOLVE_EXTS precedence', () => {
      const indexTs = path.join(tmpDir, 'pkg', 'index.ts');
      const indexJs = path.join(tmpDir, 'pkg', 'index.js');
      const fileSet = new Set([indexJs, indexTs]);
      expect(resolveRelativeFile('./pkg', tmpDir, fileSet)).toBe(indexTs);
    });

    test('resolves parent directory traversal specifiers', () => {
      const fromDir = path.join(tmpDir, 'src', 'routes');
      const helper = path.join(tmpDir, 'src', 'lib', 'helper.ts');
      const fileSet = new Set([helper]);
      expect(resolveRelativeFile('../lib/helper', fromDir, fileSet)).toBe(helper);
    });

    test('returns null when resolved target is not in fileSet', () => {
      const other = path.join(tmpDir, 'other.js');
      const fileSet = new Set([other]);
      expect(resolveRelativeFile('./missing', tmpDir, fileSet)).toBeNull();
    });
  });

  describe('selectIncrementalTaintFiles', () => {
    test('returns empty results when changedFilesAbs is empty', () => {
      const a = writeSource('a.js', "import './b';\n");
      const b = writeSource('b.js', 'export const b = 1;\n');
      const files = [a, b];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set());

      expect(result.changedInRun.size).toBe(0);
      expect(result.filesToAnalyse).toEqual([]);
    });

    test('returns empty results when no changed files are present in fileSet', () => {
      const a = writeSource('a.js', 'export const a = 1;\n');
      const outside = writeSource('README.md', '# docs\n');
      const files = [a];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set([outside]));

      expect(result.changedInRun.size).toBe(0);
      expect(result.filesToAnalyse).toEqual([]);
    });

    test('filters changedInRun to files contained in fileSet', () => {
      const a = writeSource('a.js', 'export const a = 1;\n');
      const outside = path.join(tmpDir, 'not-scanned.js');
      const files = [a];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set([a, outside]));

      expect(Array.from(result.changedInRun)).toEqual([a]);
      expect(result.filesToAnalyse).toEqual([a]);
    });

    test('includes direct 1-hop importees across ESM, re-export, side-effect, and CJS syntax', () => {
      const depEsmSingle = writeSource('dep-esm-single.ts', 'export const a = 1;\n');
      const depEsmDouble = writeSource('dep-esm-double.js', 'export const b = 2;\n');
      const depSideEffect = writeSource('dep-side.mjs', 'globalThis.loaded = true;\n');
      const depReexport = writeSource('dep-reexport.ts', 'export const c = 3;\n');
      const depCjsSingle = writeSource('dep-cjs-single.cjs', 'module.exports = 4;\n');
      const depCjsDouble = writeSource('dep-cjs-double.js', 'module.exports = 5;\n');
      const unrelated = writeSource('unrelated.js', 'export const u = 0;\n');
      const changed = writeSource(
        'entry.js',
        [
          "import fs from 'fs';",
          'import pkg from "@scope/pkg";',
          "import { a } from './dep-esm-single';",
          'import { b } from "./dep-esm-double";',
          "import './dep-side';",
          'export { c } from "./dep-reexport";',
          "const d = require('./dep-cjs-single');",
          'const e = require( "./dep-cjs-double" );',
          'console.log(fs, pkg, a, b, d, e);',
        ].join('\n')
      );

      const files = [
        depEsmSingle,
        depEsmDouble,
        depSideEffect,
        depReexport,
        depCjsSingle,
        depCjsDouble,
        unrelated,
        changed,
      ];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set([changed]));

      expect(Array.from(result.changedInRun)).toEqual([changed]);
      expect(result.filesToAnalyse).toEqual([
        depEsmSingle,
        depEsmDouble,
        depSideEffect,
        depReexport,
        depCjsSingle,
        depCjsDouble,
        changed,
      ]);
    });

    test('includes direct 1-hop importers and strictly excludes 2-hop transitive neighbors', () => {
      const hop2Importer = writeSource('hop2-importer.js', "import './hop1-importer';\n");
      const hop1ImporterEsm = writeSource('hop1-importer.js', "import { sink } from './changed';\n");
      const hop1ImporterCjs = writeSource('hop1-importer-cjs.js', 'const mod = require("./changed");\n');
      const hop1Reexporter = writeSource('hop1-reexporter.js', "export * from './changed';\n");
      const changed = writeSource(
        'changed.js',
        "import { helper } from './hop1-importee';\nexport const sink = helper;\n"
      );
      const hop1Importee = writeSource(
        'hop1-importee.js',
        "import { deep } from './hop2-importee';\nexport const helper = deep;\n"
      );
      const hop2Importee = writeSource('hop2-importee.js', 'export const deep = 42;\n');
      const unrelated = writeSource(
        'unrelated.js',
        "import { deep } from './hop2-importee';\nexport const z = deep;\n"
      );

      const files = [
        hop2Importer,
        hop1ImporterEsm,
        hop1ImporterCjs,
        hop1Reexporter,
        changed,
        hop1Importee,
        hop2Importee,
        unrelated,
      ];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set([changed]));

      expect(result.filesToAnalyse).toEqual([
        hop1ImporterEsm,
        hop1ImporterCjs,
        hop1Reexporter,
        changed,
        hop1Importee,
      ]);
    });

    test('preserves input order of files regardless of changedFilesAbs order', () => {
      const first = writeSource('01-first.js', "import './04-fourth';\n");
      const unrelated = writeSource('02-unrelated.js', 'export const u = 0;\n');
      const third = writeSource('03-third.js', 'export const x = 1;\n');
      const fourth = writeSource('04-fourth.js', "import './03-third';\n");
      const fifth = writeSource('05-fifth.js', "import './03-third';\n");

      const files = [first, unrelated, third, fourth, fifth];
      const result = selectIncrementalTaintFiles(
        files,
        new Set(files),
        new Set([fourth, third])
      );

      expect(result.filesToAnalyse).toEqual([first, third, fourth, fifth]);
    });

    test('resolves subdirectory index and parent relative imports', () => {
      const sharedIndex = writeSource('shared/index.ts', 'export const sanitize = (v) => v;\n');
      const route = writeSource(
        'routes/user.ts',
        "import { sanitize } from '../shared';\nexport const handler = sanitize;\n"
      );
      const app = writeSource(
        'app.ts',
        "import { handler } from './routes/user';\nexport default handler;\n"
      );
      const unused = writeSource('routes/other.ts', 'export const ok = true;\n');

      const files = [app, route, unused, sharedIndex];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set([route]));

      expect(result.filesToAnalyse).toEqual([app, route, sharedIndex]);
    });

    test('handles unreadable files, keyword-less files, and unresolved relative imports safely', () => {
      const missingOnDisk = path.join(tmpDir, 'ghost.js');
      const plainData = writeSource('data.js', 'const value = 123;\n');
      const empty = writeSource('empty.js', '');
      const changed = writeSource('changed.js', "import './does-not-exist';\nexport const v = 1;\n");

      const files = [missingOnDisk, plainData, empty, changed];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set([changed]));

      expect(result.filesToAnalyse).toEqual([changed]);
    });

    test('retains an unreadable changed file and still includes its direct importers', () => {
      const missingChanged = path.join(tmpDir, 'deleted.js');
      const importer = writeSource('importer.js', "import './deleted';\n");

      const files = [importer, missingChanged];
      const result = selectIncrementalTaintFiles(files, new Set(files), new Set([missingChanged]));

      expect(Array.from(result.changedInRun)).toEqual([missingChanged]);
      expect(result.filesToAnalyse).toEqual([importer, missingChanged]);
    });

    test('produces consistent results across repeated invocations', () => {
      const a = writeSource('a.js', "import './b';\n");
      const b = writeSource('b.js', "import './c';\n");
      const c = writeSource('c.js', 'export const c = 1;\n');
      const files = [a, b, c];
      const fileSet = new Set(files);

      const first = selectIncrementalTaintFiles(files, fileSet, new Set([a]));
      const second = selectIncrementalTaintFiles(files, fileSet, new Set([c]));
      const third = selectIncrementalTaintFiles(files, fileSet, new Set([a]));

      expect(first.filesToAnalyse).toEqual([a, b]);
      expect(second.filesToAnalyse).toEqual([b, c]);
      expect(third.filesToAnalyse).toEqual([a, b]);
    });
  });
});
