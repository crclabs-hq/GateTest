'use strict';

/**
 * Render a website React component to static HTML in plain `node --test`: transpile .ts/.tsx on require (jsx
 * through react/jsx-runtime from website/node_modules), resolve `@/…` under website/, and answer next/link with a
 * plain anchor. For tests that must assert the TEXT a state shows, not the source that makes it.
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', '..', 'website');
const wreq = Module.createRequire(path.join(WEB, 'package.json'));
const ts = wreq('typescript');
const React = wreq('react');
const { renderToStaticMarkup } = wreq('react-dom/server');

function compile(file) {
  const out = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, resolveJsonModule: true },
    fileName: file,
  });
  return out.outputText;
}

const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  cache.set(file, m);
  m.require = (id) => {
    if (id === 'next/link') return { __esModule: true, default: ({ href, children, ...rest }) => React.createElement('a', { href, ...rest }, children) };
    if (/\.css$/.test(id)) return {};
    let target = null;
    if (id.startsWith('@/')) target = path.join(WEB, id.slice(2));
    else if (id.startsWith('.')) target = path.resolve(path.dirname(file), id);
    if (target) {
      for (const ext of ['.tsx', '.ts', '.js', '.json', '']) {
        const f = target + ext;
        if (fs.existsSync(f) && fs.statSync(f).isFile()) return /\.tsx?$/.test(f) ? load(f) : require(f);
      }
    }
    return wreq(id);
  };
  m._compile(compile(file), file);
  return m.exports;
}

/** Load a website component module by its path under website/ (e.g. 'app/scan/status/ScanStatusPanels.tsx'). */
function loadComponent(rel) { return load(path.join(WEB, rel)); }

module.exports = { loadComponent, render: (el) => renderToStaticMarkup(el), React };
