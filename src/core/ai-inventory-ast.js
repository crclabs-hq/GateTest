'use strict';

/**
 * Multi-Language Offline AI/LLM Footprint Inventory, Weight/Prompt/Agent Scanner,
 * Human-Oversight Transparency Log, and Extended CycloneDX 1.6 AIBOM Builder.
 * 100% offline, symlink-safe, zero-TOCTOU, zero external deps beyond acorn.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseJsAst } = require('./cfg-taint-domain');
const { parseJsonText } = require('./json-text');
const { tokenizePython, splitLogicalLines } = require('./ast-python-lexer');
const { neutralizeJsx } = require('./jsx-neutralize');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation } = require('./ts-strip-sourcemap');
const { isExcludedDirAt } = require('./walk-excludes');
const { buildOversightTransparencyLog, buildExtendedAibom } = require('./ai-inventory-aibom');

const MAX_TEXT_BYTES = 512 * 1024;
const MAX_WEIGHT_HASH_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 2000;
const HASH_CHUNK = 64 * 1024;

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);
const TS_STRIP_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const PY_EXTS = new Set(['.py', '.pyw']);
const WEIGHT_EXTENSIONS = Object.freeze(['.gguf', '.safetensors', '.onnx', '.pt', '.pth', '.ckpt', '.tflite', '.mlmodel']);
const WEIGHT_EXT_SET = new Set(WEIGHT_EXTENSIONS);
const PROMPT_EXT_SET = new Set(['.prompt', '.jinja', '.jinja2']);
const AGENT_CONFIG_KINDS = Object.freeze({
  '.mcp.json': 'mcp-config', 'mcp.json': 'mcp-config', 'mcp-config.json': 'mcp-config',
  'mcp-lock.json': 'mcp-lock', 'agents.yaml': 'agent-config', 'agents.yml': 'agent-config',
});

const CATALOG_GROUPS = [
  ['ai-orchestration', ['langchain', '@langchain/core', '@langchain/community', 'llamaindex', 'llama-index', 'litellm', 'ai', 'crewai', 'autogen', 'dspy', 'haystack-ai', 'smolagents']],
  ['ml-runtime', ['transformers', 'torch', 'pytorch', 'tensorflow', 'keras', 'jax', 'onnxruntime', 'onnxruntime-node', 'onnxruntime-web', 'vllm', 'llama-cpp-python', 'node-llama-cpp', 'diffusers', 'accelerate', 'peft', 'sentence-transformers', 'scikit-learn', 'mlx', 'mlx-lm', 'ollama']],
  ['mcp-protocol', ['@modelcontextprotocol/sdk', 'mcp', 'fastmcp']],
  ['vector-store', ['@pinecone-database/pinecone', 'pinecone', 'chromadb', '@qdrant/js-client-rest', 'qdrant-client', 'weaviate-client', 'pgvector', 'faiss-cpu', 'faiss-gpu', 'pymilvus']],
  ['model-sdk', ['openai', '@anthropic-ai/sdk', 'anthropic', '@google/generative-ai', '@google/genai', 'google-generativeai', 'google-genai', '@aws-sdk/client-bedrock-runtime', '@mistralai/mistralai', 'mistralai', 'cohere', 'cohere-ai', 'groq', 'groq-sdk', 'replicate', 'together', 'huggingface_hub', '@huggingface/inference', '@huggingface/transformers']],
];
const AI_PACKAGE_CATALOG = Object.freeze(Object.fromEntries(CATALOG_GROUPS.flatMap(([c, ps]) => ps.map((p) => [p, c]))));
const PY_MODULE_ALIASES = Object.freeze({
  sklearn: 'scikit-learn', llama_index: 'llama-index', langchain_core: 'langchain',
  langchain_community: 'langchain', google_generativeai: 'google-generativeai',
  'google.generativeai': 'google-generativeai', 'google.genai': 'google-genai',
  qdrant_client: 'qdrant-client', weaviate: 'weaviate-client', faiss: 'faiss-cpu',
  sentence_transformers: 'sentence-transformers', mlx_lm: 'mlx-lm',
});

function remapAstLocations(root, sourceMap, hasBom) {
  if (!root || (!sourceMap && !hasBom)) return root;
  const visitedNodes = new WeakSet();
  const visitedLocs = new WeakSet();
  const mapPos = (pos) => {
    if (!pos || typeof pos !== 'object') return pos;
    const mapped = sourceMap ? resolveOriginalLocation(sourceMap, pos) : { line: pos.line, column: pos.column };
    return { line: mapped.line, column: hasBom && mapped.line === 1 ? mapped.column + 1 : mapped.column };
  };
  const visit = (node) => {
    if (!node || typeof node !== 'object' || visitedNodes.has(node)) return;
    visitedNodes.add(node);
    if (node.loc && typeof node.loc === 'object' && !visitedLocs.has(node.loc)) {
      visitedLocs.add(node.loc);
      node.loc.start = mapPos(node.loc.start);
      node.loc.end = mapPos(node.loc.end);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) if (item && typeof item === 'object' && typeof item.type === 'string') visit(item);
      } else if (val && typeof val === 'object' && typeof val.type === 'string') visit(val);
    }
  };
  visit(root);
  return root;
}

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const normalizeRelPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

function normalizeJsPackage(specifier) {
  const s = typeof specifier === 'string' ? specifier.trim() : '';
  if (!s || s.startsWith('.') || s.startsWith('/') || s.startsWith('node:')) return null;
  if (s.startsWith('@')) { const p = s.split('/'); return p.length >= 2 ? `${p[0]}/${p[1]}`.toLowerCase() : null; }
  return s.split('/')[0].toLowerCase();
}

function lookupCatalog(rawName, isPython = false) {
  const lower = String(rawName || '').trim().toLowerCase();
  if (!lower) return null;
  if (AI_PACKAGE_CATALOG[lower]) return { name: lower, category: AI_PACKAGE_CATALOG[lower] };
  if (isPython) {
    const aliased = PY_MODULE_ALIASES[lower];
    if (aliased && AI_PACKAGE_CATALOG[aliased]) return { name: aliased, category: AI_PACKAGE_CATALOG[aliased] };
    const hyphen = lower.replace(/_/g, '-');
    if (AI_PACKAGE_CATALOG[hyphen]) return { name: hyphen, category: AI_PACKAGE_CATALOG[hyphen] };
  }
  return null;
}

function walkEstreeImports(node, out, visited = new WeakSet()) {
  if (!node || typeof node !== 'object' || visited.has(node)) return;
  visited.add(node);
  const line = (node.loc && node.loc.start && node.loc.start.line) || 1;
  const isImp = node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration'
    || node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression';
  if (isImp && node.source && node.source.type === 'Literal' && typeof node.source.value === 'string') {
    out.push({ specifier: node.source.value, line });
  } else if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier'
    && node.callee.name === 'require' && Array.isArray(node.arguments) && node.arguments[0]
    && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string') {
    out.push({ specifier: node.arguments[0].value, line });
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range') continue;
    const val = node[key];
    if (Array.isArray(val)) { for (const item of val) if (item && typeof item.type === 'string') walkEstreeImports(item, out, visited); }
    else if (val && typeof val.type === 'string') walkEstreeImports(val, out, visited);
  }
}

function extractJsTsImports(code, relPath, notChecked) {
  const ext = path.extname(relPath).toLowerCase();
  const language = TS_EXTS.has(ext) ? 'typescript' : 'javascript';
  let parsed;
  let sourceMap = null;
  let wasTsStripped = false;
  if (JS_EXTS.has(ext)) {
    parsed = parseJsAst(code, relPath);
  } else if (ext === '.jsx') {
    parsed = parseJsAst(neutralizeJsx(code), 'synthetic.mjs');
  } else if (TS_STRIP_EXTS.has(ext)) {
    const prepared = ext === '.tsx' ? neutralizeJsx(code) : code;
    const stripped = stripTypeScriptWithSourceMap(prepared);
    if (!stripped.ok) {
      notChecked.push({ path: relPath, reason: `TS AST parse failed: ${stripped.reason}` });
      return [];
    }
    sourceMap = stripped.sourceMap;
    wasTsStripped = true;
    parsed = parseJsAst(stripped.code, 'synthetic.mjs');
  } else {
    parsed = parseJsAst(code, relPath);
  }
  const rawSpecs = [];
  if (parsed.status === 'ok' && parsed.dialect === 'estree' && parsed.ast) {
    const hasBom = wasTsStripped && typeof code === 'string' && code.startsWith('\uFEFF');
    if (sourceMap || hasBom) remapAstLocations(parsed.ast, sourceMap, hasBom);
    walkEstreeImports(parsed.ast, rawSpecs);
  } else {
    const label = TS_EXTS.has(ext) ? 'TS' : 'JS';
    notChecked.push({ path: relPath, reason: `${label} AST parse failed: ${parsed.error || parsed.status}` });
    return [];
  }
  const hits = [];
  for (const { specifier, line } of rawSpecs) {
    const m = lookupCatalog(normalizeJsPackage(specifier), false);
    if (m) hits.push({ name: m.name, specifier, category: m.category, ecosystem: 'npm', language, file: relPath, line, source: 'ast-import' });
  }
  return hits;
}

function readDottedIdent(toks, start) {
  const parts = [];
  let i = start;
  while (i < toks.length && toks[i].type === 'ident') {
    parts.push(toks[i].value);
    i += 1;
    if (i < toks.length && toks[i].value === '.') i += 1; else break;
  }
  return { dotted: parts.join('.'), next: i };
}

function extractPythonImports(code, relPath) {
  const hits = [];
  const pushMod = (dotted, line) => {
    const m = lookupCatalog(dotted, true) || lookupCatalog(dotted.split('.')[0], true);
    if (m) hits.push({ name: m.name, specifier: dotted, category: m.category, ecosystem: 'pypi', language: 'python', file: relPath, line, source: 'python-lexer-import' });
  };
  for (const l of splitLogicalLines(tokenizePython(code))) {
    const toks = l.tokens;
    if (toks.length < 2 || toks[0].type !== 'ident') continue;
    if (toks[0].value === 'from' && toks[1].value !== '.') {
      const { dotted, next } = readDottedIdent(toks, 1);
      if (dotted && toks[next] && toks[next].type === 'ident' && toks[next].value === 'import') pushMod(dotted, l.line);
    } else if (toks[0].value === 'import') {
      let i = 1;
      while (i < toks.length) {
        const { dotted, next } = readDottedIdent(toks, i);
        if (dotted) pushMod(dotted, l.line);
        i = next;
        if (i < toks.length && toks[i].type === 'ident' && toks[i].value === 'as') i += 2;
        if (i < toks.length && toks[i].value === ',') i += 1; else break;
      }
    }
  }
  return hits;
}

function parseManifestPackages(relPath, content, notChecked) {
  const base = path.posix.basename(relPath);
  const found = [];
  const pushPkg = (raw, ver, eco) => {
    const m = lookupCatalog(raw, eco === 'pypi');
    if (m) found.push({ name: m.name, version: ver || 'unspecified', category: m.category, ecosystem: eco, file: relPath, source: 'manifest' });
  };
  if (base === 'package.json') {
    try {
      const pkg = parseJsonText(content);
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}), ...(pkg.optionalDependencies || {}) };
      for (const [n, v] of Object.entries(deps)) pushPkg(n, String(v || '').replace(/^[\^~>=<\s]+/, ''), 'npm');
    } catch (err) { notChecked.push({ path: relPath, reason: `invalid package.json: ${err.message}` }); }
  } else if (base === 'requirements.txt' || /^requirements[-_].+\.txt$/i.test(base)) {
    for (const raw of String(content || '').split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim();
      if (!line || line.startsWith('-')) continue;
      const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?:\s*[=<>!~]+\s*([^\s,;]+))?/.exec(line);
      if (m) pushPkg(m[1], m[2] || 'unspecified', 'pypi');
    }
  } else if (base === 'pyproject.toml') {
    const stripped = String(content || '').replace(/#[^\n]*/g, '');
    for (const m of stripped.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?:\s*[=<>!~]+\s*([^"'\s,;]+))?["']/g)) {
      pushPkg(m[1], m[2] || 'unspecified', 'pypi');
    }
    let inPoetry = false;
    for (const raw of stripped.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith('[')) { inPoetry = /^\[tool\.poetry(?:\.group\.[^.\]]+)?\.dependencies\]$/.test(line); continue; }
      if (!inPoetry) continue;
      const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*["']([^"']+)["']/.exec(line);
      if (m && m[1].toLowerCase() !== 'python') pushPkg(m[1], m[2].replace(/^[\^~>=<\s]+/, ''), 'pypi');
    }
  }
  return found;
}

const isPromptTemplatePath = (rel) => PROMPT_EXT_SET.has(path.posix.extname(rel).toLowerCase())
  || rel.split('/').slice(0, -1).some((s) => s.toLowerCase() === 'prompts');

const isManifestFile = (base) => base === 'package.json' || base === 'pyproject.toml'
  || base === 'requirements.txt' || /^requirements[-_].+\.txt$/i.test(base);

function parseAgentConfig(relPath, content, bytes, sha256, notChecked) {
  const base = path.posix.basename(relPath);
  const lower = base.toLowerCase();
  const entry = { name: base, path: relPath, kind: AGENT_CONFIG_KINDS[lower], servers: [], bytes, sha256, category: 'agent-config' };
  if (lower.endsWith('.json') && typeof content === 'string') {
    try {
      const parsed = JSON.parse(content);
      const map = parsed && (parsed.mcpServers || parsed.servers || parsed.packages);
      if (map && typeof map === 'object' && !Array.isArray(map)) entry.servers = Object.keys(map).sort();
    } catch (err) { notChecked.push({ path: relPath, reason: `invalid agent config JSON: ${err.message}` }); }
  }
  return entry;
}

/** Inventory AI SDKs, local model weights, prompt templates, and agent configs from file records. */
function inventoryAiAssets(files, opts = {}) {
  const notChecked = Array.isArray(opts.notChecked) ? [...opts.notChecked] : [];
  const sdkImports = [];
  const manifestPackages = [];
  const modelWeights = [];
  const promptTemplates = [];
  const agentConfigs = [];
  const list = Array.isArray(files) ? files : (files && typeof files === 'object' ? Object.entries(files).map(([p, content]) => ({ path: p, content })) : []);

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const relPath = normalizeRelPath(item.path || item.filePath);
    if (!relPath) continue;
    const base = path.posix.basename(relPath);
    const ext = path.posix.extname(base.toLowerCase());
    const content = item.content !== undefined ? item.content : item.source;
    const bytes = typeof item.bytes === 'number' ? item.bytes
      : (typeof item.size === 'number' ? item.size : (Buffer.isBuffer(content) ? content.length : Buffer.byteLength(String(content || ''), 'utf8')));
    const hash = item.sha256 !== undefined ? item.sha256
      : (content !== undefined && content !== null ? sha256Hex(Buffer.isBuffer(content) ? content : String(content)) : null);

    if (WEIGHT_EXT_SET.has(ext)) modelWeights.push({ name: base, path: relPath, extension: ext, bytes, sha256: hash, category: 'model-weight' });
    else if (AGENT_CONFIG_KINDS[base.toLowerCase()]) agentConfigs.push(parseAgentConfig(relPath, typeof content === 'string' ? content : null, bytes, hash, notChecked));
    else if (isPromptTemplatePath(relPath)) promptTemplates.push({ name: base, path: relPath, extension: ext || '.txt', bytes, sha256: hash, category: 'prompt-template' });
    else if (typeof content === 'string') {
      if (isManifestFile(base)) manifestPackages.push(...parseManifestPackages(relPath, content, notChecked));
      else if (JS_EXTS.has(ext) || TS_EXTS.has(ext)) sdkImports.push(...extractJsTsImports(content, relPath, notChecked));
      else if (PY_EXTS.has(ext)) sdkImports.push(...extractPythonImports(content, relPath));
    }
  }

  const pkgMap = new Map();
  const upsert = (eco, name, cat, ver, src, loc) => {
    const key = `${eco}:${name}`;
    if (!pkgMap.has(key)) pkgMap.set(key, { name, ecosystem: eco, category: cat, version: ver || 'unspecified', sources: new Set(), locations: new Set() });
    const rec = pkgMap.get(key);
    if (rec.version === 'unspecified' && ver && ver !== 'unspecified') rec.version = ver;
    rec.sources.add(src);
    rec.locations.add(loc);
  };
  for (const p of manifestPackages) upsert(p.ecosystem, p.name, p.category, p.version, p.source, p.file);
  for (const i of sdkImports) upsert(i.ecosystem, i.name, i.category, 'unspecified', i.source, `${i.file}:${i.line}`);

  const packages = [...pkgMap.values()].map((p) => ({ ...p, sources: [...p.sources].sort(), locations: [...p.locations].sort().slice(0, 25) }))
    .sort((a, b) => `${a.ecosystem}:${a.name}`.localeCompare(`${b.ecosystem}:${b.name}`));
  modelWeights.sort((a, b) => a.path.localeCompare(b.path));
  promptTemplates.sort((a, b) => a.path.localeCompare(b.path));
  agentConfigs.sort((a, b) => a.path.localeCompare(b.path));

  const classes = [];
  if (sdkImports.some((i) => i.language === 'javascript' || i.language === 'typescript')) classes.push('js-ts-sdk-import');
  if (sdkImports.some((i) => i.language === 'python')) classes.push('python-sdk-import');
  if (manifestPackages.length > 0) classes.push('manifest-package');
  if (modelWeights.length > 0) classes.push('model-weight');
  if (promptTemplates.length > 0) classes.push('prompt-template');
  if (agentConfigs.length > 0) classes.push('agent-config');

  const totalAssets = packages.length + modelWeights.length + promptTemplates.length + agentConfigs.length;
  return {
    rootDir: opts.rootDir || null,
    sdkImports, manifestPackages, packages, modelWeights, promptTemplates, agentConfigs, notChecked,
    summary: {
      sdkImportCount: sdkImports.length, manifestPackageCount: manifestPackages.length,
      uniquePackageCount: packages.length, modelWeightCount: modelWeights.length,
      promptTemplateCount: promptTemplates.length, agentConfigCount: agentConfigs.length,
      totalAssets, assetClassesPresent: classes,
      languages: [...new Set(sdkImports.map((i) => i.language))].sort(),
      notCheckedCount: notChecked.length,
    },
  };
}

function openReadRegularFile(fullPath, relPath, maxBytes, notChecked, hashOnly) {
  let fd;
  try {
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) {
      notChecked.push({ path: relPath, reason: `exceeds ${maxBytes} byte cap (${st.size} bytes)` });
      return hashOnly ? { bytes: st.size, sha256: null } : null;
    }
    if (hashOnly) {
      const hash = crypto.createHash('sha256');
      const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 1), HASH_CHUNK));
      for (let off = 0; off < st.size;) {
        const n = fs.readSync(fd, buf, 0, buf.length, off);
        if (n <= 0) break;
        hash.update(buf.subarray(0, n));
        off += n;
      }
      return { bytes: st.size, sha256: hash.digest('hex') };
    }
    const content = fs.readFileSync(fd, 'utf8');
    return { bytes: st.size, content, sha256: sha256Hex(content) };
  } catch (err) {
    notChecked.push({ path: relPath, reason: `read failed: ${err.code || err.message}` });
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) { if (e) notChecked.push({ path: relPath, reason: `close failed: ${e.code || e.message}` }); }
    }
  }
}

function isRelevantFile(relPath) {
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base.toLowerCase());
  return WEIGHT_EXT_SET.has(ext) || Boolean(AGENT_CONFIG_KINDS[base.toLowerCase()])
    || isPromptTemplatePath(relPath) || JS_EXTS.has(ext) || TS_EXTS.has(ext) || PY_EXTS.has(ext) || isManifestFile(base);
}

/** Recursively walk a directory (symlink-safe, WALK_EXCLUDES-respecting) and inventory AI assets. */
function inventoryAiDirectory(targetDir, opts = {}) {
  const rootDir = path.resolve(String(targetDir || '.'));
  const maxText = opts.maxTextBytes || MAX_TEXT_BYTES;
  const maxWeight = opts.maxWeightHashBytes || MAX_WEIGHT_HASH_BYTES;
  const maxFiles = opts.maxFiles || MAX_FILES;
  const notChecked = [];
  let rootStat;
  try { rootStat = fs.lstatSync(rootDir); }
  catch (err) { notChecked.push({ path: '.', reason: `stat failed: ${err.code || err.message}` }); return inventoryAiAssets([], { rootDir, notChecked }); }
  if (!rootStat.isDirectory()) { notChecked.push({ path: '.', reason: 'target path is not a directory' }); return inventoryAiAssets([], { rootDir, notChecked }); }

  const files = [];
  const queue = [{ dir: rootDir, ancestors: [] }];
  let scanned = 0;
  while (queue.length > 0 && scanned < maxFiles) {
    const { dir, ancestors } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { notChecked.push({ path: ancestors.join('/') || '.', reason: `readdir failed: ${err.code || err.message}` }); continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (scanned >= maxFiles) break;
      const full = path.join(dir, ent.name);
      const rel = ancestors.length > 0 ? `${ancestors.join('/')}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) { if (isRelevantFile(rel)) notChecked.push({ path: rel, reason: 'symlink skipped (fail-closed)' }); continue; }
      if (ent.isDirectory()) { if (!isExcludedDirAt(ancestors, ent.name)) queue.push({ dir: full, ancestors: [...ancestors, ent.name] }); continue; }
      if (!ent.isFile() || !isRelevantFile(rel)) continue;
      scanned += 1;
      const isWeight = WEIGHT_EXT_SET.has(path.posix.extname(ent.name).toLowerCase());
      const meta = openReadRegularFile(full, rel, isWeight ? maxWeight : maxText, notChecked, isWeight);
      if (meta) files.push(isWeight ? { path: rel, bytes: meta.bytes, sha256: meta.sha256 } : { path: rel, content: meta.content, bytes: meta.bytes, sha256: meta.sha256 });
    }
  }
  if (queue.length > 0 && scanned >= maxFiles) notChecked.push({ path: '.', reason: `file scan cap reached (${maxFiles} files)` });
  return inventoryAiAssets(files, { rootDir, notChecked });
}

module.exports = {
  inventoryAiAssets,
  inventoryAiDirectory,
  buildOversightTransparencyLog,
  buildExtendedAibom,
  AI_PACKAGE_CATALOG,
  WEIGHT_EXTENSIONS,
};
