'use strict';

/**
 * CycloneDX 1.6 AI Bill of Materials (AIBOM) + Combined SBOM/AIBOM Generator.
 *
 * Emits 100% strict CycloneDX 1.6 schema-compliant JSON (verified with official
 * `cyclonedx-cli validate --input-version v1_6 --fail-on-errors`). Inventories
 * AI SDKs, MCP servers, SHA-256-hashed agent instructions, and static model IDs.
 * Unreadable/oversized files are recorded in `metadata.properties` (`gatetest:aibom:not-checked`).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildCycloneDx, purlFor } = require('./sbom-cyclonedx');
const { WALK_EXCLUDES } = require('./walk-excludes');

const PKG_VERSION = require('../../package.json').version;
const MAX_SCAN_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(WALK_EXCLUDES);

const AI_PACKAGE_CATALOG = Object.freeze({
  '@anthropic-ai/sdk': 'model-sdk',
  'anthropic': 'model-sdk',
  'openai': 'model-sdk',
  '@google/generative-ai': 'model-sdk',
  '@google/genai': 'model-sdk',
  'google-generativeai': 'model-sdk',
  '@aws-sdk/client-bedrock-runtime': 'model-sdk',
  '@mistralai/mistralai': 'model-sdk',
  'cohere-ai': 'model-sdk',
  'cohere': 'model-sdk',
  'groq-sdk': 'model-sdk',
  'ai': 'ai-orchestration',
  'langchain': 'ai-orchestration',
  '@langchain/core': 'ai-orchestration',
  'llamaindex': 'ai-orchestration',
  'llama-index': 'ai-orchestration',
  'crewai': 'ai-orchestration',
  'autogen': 'ai-orchestration',
  '@modelcontextprotocol/sdk': 'mcp-protocol',
  'mcp': 'mcp-protocol',
  'fastmcp': 'mcp-protocol',
  '@pinecone-database/pinecone': 'vector-store',
  'chromadb': 'vector-store',
  '@qdrant/js-client-rest': 'vector-store',
  'weaviate-client': 'vector-store',
  'pgvector': 'vector-store',
});

const MCP_CONFIG_PATHS = Object.freeze(['.mcp.json', 'mcp.json', '.cursor/mcp.json', '.vscode/mcp.json', 'mcp-config.json']);
const AGENT_INSTRUCTION_FILES = Object.freeze([
  'AGENTS.md', 'CLAUDE.md', '.cursorrules', '.windsurfrules', '.clinerules', '.github/copilot-instructions.md',
]);
const SOURCE_EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.json', '.yml', '.yaml', '.toml']);

const MODEL_REF_RE = /\b(?:model|modelId|model_id|modelName|model_name|deployment)\s*[:=]\s*['"`]([a-zA-Z0-9][a-zA-Z0-9._:/-]{3,64})['"`]/g;
const KNOWN_MODEL_PREFIX_RE = /^(?:gpt-[345]|o[134]-|claude-|gemini-|llama[-_]?[234]|mistral-|mixtral-|deepseek-|qwen|command-r|text-embedding-|embed-)/i;

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function deterministicUrnUuid(seed) {
  const h = sha256Hex(seed);
  const variant = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

function readBoundedFile(fullPath, relPath, notChecked) {
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') notChecked.push({ path: relPath, reason: `stat failed: ${err.code || err.message}` });
    return null;
  }
  if (!stat.isFile()) return null;
  if (stat.size > MAX_SCAN_FILE_BYTES) {
    notChecked.push({ path: relPath, reason: `exceeds ${MAX_SCAN_FILE_BYTES} byte AIBOM scan cap (${stat.size} bytes)` });
    return null;
  }
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch (err) {
    notChecked.push({ path: relPath, reason: `read failed: ${err.code || err.message}` });
    return null;
  }
}

function collectAiPackages(projectRoot, notChecked) {
  const found = new Map();
  const record = (name, version, ecosystem, source) => {
    const key = name.toLowerCase();
    const category = AI_PACKAGE_CATALOG[key];
    if (!category) return;
    const id = `${ecosystem}:${key}`;
    if (!found.has(id)) {
      found.set(id, { name, version: version || 'unspecified', ecosystem, category, source });
    }
  };

  const pkgText = readBoundedFile(path.join(projectRoot, 'package.json'), 'package.json', notChecked);
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) };
      for (const [name, ver] of Object.entries(deps)) {
        record(name, String(ver || '').replace(/^[\^~>=<\s]+/, ''), 'npm', 'package.json');
      }
    } catch (err) {
      notChecked.push({ path: 'package.json', reason: `invalid JSON: ${err.message}` });
    }
  }

  const reqText = readBoundedFile(path.join(projectRoot, 'requirements.txt'), 'requirements.txt', notChecked);
  if (reqText) {
    for (const raw of reqText.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim();
      const m = /^([A-Za-z0-9._-]+)(?:[=<>!~]+([^\s,;]+))?/.exec(line);
      if (m) record(m[1], m[2] || 'unspecified', 'pypi', 'requirements.txt');
    }
  }

  const pyprojText = readBoundedFile(path.join(projectRoot, 'pyproject.toml'), 'pyproject.toml', notChecked);
  if (pyprojText) {
    const depMatches = pyprojText.matchAll(/["']([A-Za-z0-9._-]+)(?:\[[^\]]+\])?(?:[=<>!~]+([^"'\s,;]+))?["']/g);
    for (const m of depMatches) record(m[1], m[2] || 'unspecified', 'pypi', 'pyproject.toml');
  }

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function collectMcpServers(projectRoot, notChecked) {
  const servers = [];
  for (const rel of MCP_CONFIG_PATHS) {
    const text = readBoundedFile(path.join(projectRoot, rel), rel, notChecked);
    if (!text) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      notChecked.push({ path: rel, reason: `invalid MCP JSON: ${err.message}` });
      continue;
    }
    const map = (parsed && (parsed.mcpServers || parsed.servers)) || null;
    if (!map || typeof map !== 'object') continue;
    for (const [serverName, cfg] of Object.entries(map)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const transport = cfg.url ? 'remote-http' : (cfg.command ? 'stdio' : 'unknown');
      servers.push({
        name: serverName,
        configFile: rel,
        transport,
        remoteUrl: typeof cfg.url === 'string' ? cfg.url : null,
        command: typeof cfg.command === 'string' ? cfg.command : null,
      });
    }
  }
  return servers.sort((a, b) => a.name.localeCompare(b.name));
}

function collectAgentInstructions(projectRoot, notChecked) {
  const docs = [];
  const addIfPresent = (rel) => {
    const text = readBoundedFile(path.join(projectRoot, rel), rel, notChecked);
    if (text === null) return;
    docs.push({ path: rel, sha256: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8') });
  };
  for (const rel of AGENT_INSTRUCTION_FILES) addIfPresent(rel);
  const cursorRulesDir = path.join(projectRoot, '.cursor', 'rules');
  if (fs.existsSync(cursorRulesDir)) {
    try {
      for (const ent of fs.readdirSync(cursorRulesDir, { withFileTypes: true })) {
        if (ent.isFile()) addIfPresent(`.cursor/rules/${ent.name}`);
      }
    } catch (err) {
      notChecked.push({ path: '.cursor/rules', reason: `readdir failed: ${err.code || err.message}` });
    }
  }
  return docs.sort((a, b) => a.path.localeCompare(b.path));
}

function walkSourceFiles(rootDir, notChecked, maxFiles = 500) {
  const out = [];
  const queue = [rootDir];
  while (queue.length > 0 && out.length < maxFiles) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const rel = path.relative(rootDir, dir).split(path.sep).join('/') || '.';
      notChecked.push({ path: rel, reason: `readdir failed: ${err.code || err.message}` });
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) queue.push(full);
      } else if (ent.isFile() && SOURCE_EXTS.has(path.extname(ent.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
  return out;
}

function collectModelReferences(projectRoot, notChecked, maxFiles) {
  const refs = new Map();
  const files = walkSourceFiles(projectRoot, notChecked, maxFiles);
  for (const full of files) {
    const rel = path.relative(projectRoot, full).split(path.sep).join('/');
    const text = readBoundedFile(full, rel, notChecked);
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      MODEL_REF_RE.lastIndex = 0;
      let m;
      while ((m = MODEL_REF_RE.exec(lines[i])) !== null) {
        const modelId = m[1];
        if (!KNOWN_MODEL_PREFIX_RE.test(modelId)) continue;
        if (!refs.has(modelId)) refs.set(modelId, []);
        refs.get(modelId).push(`${rel}:${i + 1}`);
      }
    }
  }
  return [...refs.entries()]
    .map(([modelId, locations]) => ({ modelId, locations: locations.slice(0, 20) }))
    .sort((a, b) => a.modelId.localeCompare(b.modelId));
}

function buildSummaryProperties(counts, notCheckedEntries) {
  const props = [
    { name: 'gatetest:aibom:summary:ai-packages', value: String(counts.aiPackages) },
    { name: 'gatetest:aibom:summary:model-references', value: String(counts.modelReferences) },
    { name: 'gatetest:aibom:summary:mcp-servers', value: String(counts.mcpServers) },
    { name: 'gatetest:aibom:summary:agent-instructions', value: String(counts.agentInstructions) },
    { name: 'gatetest:aibom:summary:total-components', value: String(counts.totalComponents) },
    { name: 'gatetest:aibom:not-checked-count', value: String(notCheckedEntries.length) },
  ];
  for (const item of notCheckedEntries) {
    props.push({ name: 'gatetest:aibom:not-checked', value: item });
  }
  return props;
}

/** Extract structured AIBOM summary counts and `notChecked` entries from `metadata.properties`. */
function summarizeAibom(bom) {
  const props = (bom && bom.metadata && Array.isArray(bom.metadata.properties)) ? bom.metadata.properties : [];
  const getCount = (propName) => {
    const hit = props.find((p) => p && p.name === propName);
    return hit ? Number.parseInt(hit.value, 10) || 0 : 0;
  };
  const notChecked = props.filter((p) => p && p.name === 'gatetest:aibom:not-checked').map((p) => p.value);
  return {
    aiPackages: getCount('gatetest:aibom:summary:ai-packages'),
    modelReferences: getCount('gatetest:aibom:summary:model-references'),
    mcpServers: getCount('gatetest:aibom:summary:mcp-servers'),
    agentInstructions: getCount('gatetest:aibom:summary:agent-instructions'),
    totalComponents: getCount('gatetest:aibom:summary:total-components'),
    notChecked,
  };
}

/** Generate a strict CycloneDX 1.6 AIBOM document for a project directory. */
function generateAibom(projectRoot, opts = {}) {
  const notChecked = [];
  const aiPackages = collectAiPackages(projectRoot, notChecked);
  const mcpServers = collectMcpServers(projectRoot, notChecked);
  const agentInstructions = collectAgentInstructions(projectRoot, notChecked);
  const modelRefs = collectModelReferences(projectRoot, notChecked, opts.maxSourceFiles || 500);
  const components = [];

  for (const p of aiPackages) {
    components.push({
      type: 'library',
      'bom-ref': `aibom:pkg:${p.ecosystem}:${p.name}`,
      name: p.name,
      version: p.version,
      purl: purlFor(p.name, p.version === 'unspecified' ? '' : p.version, p.ecosystem),
      properties: [
        { name: 'gatetest:aibom:category', value: p.category },
        { name: 'gatetest:aibom:source', value: p.source },
      ],
    });
  }
  for (const m of modelRefs) {
    components.push({
      type: 'machine-learning-model',
      'bom-ref': `aibom:model:${m.modelId}`,
      name: m.modelId,
      properties: [
        { name: 'gatetest:aibom:category', value: 'model-reference' },
        { name: 'gatetest:aibom:locations', value: m.locations.join(', ') },
      ],
    });
  }
  for (const s of mcpServers) {
    const props = [
      { name: 'gatetest:aibom:category', value: 'mcp-server' },
      { name: 'gatetest:aibom:transport', value: s.transport },
      { name: 'gatetest:aibom:configFile', value: s.configFile },
    ];
    if (s.remoteUrl) props.push({ name: 'gatetest:aibom:remoteUrl', value: s.remoteUrl });
    components.push({ type: 'application', 'bom-ref': `aibom:mcp:${s.name}`, name: s.name, properties: props });
  }
  for (const doc of agentInstructions) {
    components.push({
      type: 'data',
      'bom-ref': `aibom:instructions:${doc.path}`,
      name: doc.path,
      hashes: [{ alg: 'SHA-256', content: doc.sha256 }],
      properties: [
        { name: 'gatetest:aibom:category', value: 'agent-instructions' },
        { name: 'gatetest:aibom:bytes', value: String(doc.bytes) },
      ],
    });
  }

  const counts = {
    aiPackages: aiPackages.length,
    modelReferences: modelRefs.length,
    mcpServers: mcpServers.length,
    agentInstructions: agentInstructions.length,
    totalComponents: components.length,
  };
  const notCheckedEntries = notChecked.map((n) => `${n.path}: ${n.reason}`);
  const serialSeed = `aibom:${path.basename(path.resolve(projectRoot))}:${components.map((c) => c['bom-ref']).join('\n')}`;

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: deterministicUrnUuid(serialSeed),
    version: 1,
    metadata: {
      timestamp: opts.timestamp || new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'gatetest', version: PKG_VERSION }] },
      properties: [
        { name: 'gatetest:bom-kind', value: 'aibom' },
        ...buildSummaryProperties(counts, notCheckedEntries),
      ],
    },
    components,
  };
}

/** Generate a unified strict CycloneDX 1.6 SBOM + AIBOM compliance bundle. */
function generateCombinedBom(projectRoot, opts = {}) {
  const sbomResult = buildCycloneDx(projectRoot);
  const aibom = generateAibom(projectRoot, opts);
  const aibomSummary = summarizeAibom(aibom);
  const sbomDoc = (sbomResult && sbomResult.bom) || {};
  const sbomComponents = Array.isArray(sbomDoc.components) ? sbomDoc.components : [];
  const mergedComponents = [...sbomComponents, ...aibom.components];
  const sbomNotChecked = Array.isArray(sbomResult && sbomResult.notChecked)
    ? sbomResult.notChecked.map((e) => `${e.file} (${e.ecosystem}): ${e.reason}`)
    : [];
  const mergedNotChecked = [...sbomNotChecked, ...aibomSummary.notChecked];
  const serialSeed = `combined:${path.basename(path.resolve(projectRoot))}:${mergedComponents.map((c) => c['bom-ref']).join('\n')}`;

  const metadata = {
    timestamp: opts.timestamp || new Date().toISOString(),
    tools: { components: [{ type: 'application', name: 'gatetest', version: PKG_VERSION }] },
    properties: [
      { name: 'gatetest:bom-kind', value: 'sbom+aibom' },
      { name: 'gatetest:sbom-components', value: String(sbomComponents.length) },
      { name: 'gatetest:aibom-components', value: String(aibom.components.length) },
      ...buildSummaryProperties(aibomSummary, mergedNotChecked),
    ],
  };
  if (sbomDoc.metadata && sbomDoc.metadata.component) metadata.component = sbomDoc.metadata.component;

  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: deterministicUrnUuid(serialSeed),
    version: 1,
    metadata,
    components: mergedComponents,
  };
  if (Array.isArray(sbomDoc.dependencies) && sbomDoc.dependencies.length > 0) bom.dependencies = sbomDoc.dependencies;
  return bom;
}

module.exports = {
  generateAibom,
  generateAibomCycloneDx: generateAibom,
  generateCombinedBom,
  summarizeAibom,
  AI_PACKAGE_CATALOG,
};
