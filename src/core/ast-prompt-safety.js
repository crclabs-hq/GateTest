'use strict';

/**
 * AST-backed Prompt / LLM Safety analyzer for JS/TS/JSX/TSX.
 *
 * Uses the shared `ParseIndex` (Acorn for JS, TypeScript compiler API adapted via
 * `ts-estree-adapter` for TS/JSX/TSX, with Node's built-in `stripTypeScriptTypes`
 * fallback when the optional `typescript` peer is absent) to prove AI-safety
 * properties that line-based regex scanners miss or misclassify:
 *
 *   1. Computed & destructured client-bundled env reads:
 *        `const { NEXT_PUBLIC_OPENAI_API_KEY } = process.env`
 *        `process.env['NEXT_PUBLIC_OPENAI_API_KEY']`
 *        `import.meta.env['VITE_ANTHROPIC_SECRET']`
 *   2. Indirect options-object LLM calls & spread resolution:
 *        `const params = { model: 'gpt-4o', messages }; openai.chat.completions.create(params)`
 *      and false-positive elimination when a local spread supplies the output cap:
 *        `const defaults = { max_tokens: 512 }; openai.chat.completions.create({ ...defaults, model, messages })`
 *   3. Constant-propagated extreme temperature (`const TEMP = 2.0; { temperature: TEMP }`)
 *   4. Multi-line template literal & string-concatenation prompt injection with
 *      delimiter awareness (`<user_input>${userInput}</user_input>` stays quiet).
 */

const path = require('path');
const { tsToEstree } = require('./ts-estree-adapter');

const JS_TS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TS_STRIPPABLE_EXTS = new Set(['.ts', '.mts', '.cts']);

const PUBLIC_ENV_PREFIX = /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|PUBLIC_)/;
const KEYISH_SUFFIX = /(?:API_KEY|APIKEY|SECRET|TOKEN|PRIVATE_KEY)$/;

const PROMPT_SHAPE = /(?:^|[:,\s])(?:you are|summari[sz]e|translate|rewrite|answer|analy[sz]e|classify|extract|generate|write a|act as|please|respond with|respond as)/i;

const USER_INPUT_HINTS = [
  'user_input', 'userInput', 'user_message', 'userMessage',
  'user_query', 'userQuery', 'question', 'userQuestion',
  'message', 'prompt',
  'req.body', 'request.body', 'req.query', 'request.query',
  'req.params', 'request.params',
];

const CAP_KEYS_BY_KIND = {
  openai: new Set(['max_tokens', 'max_completion_tokens']),
  anthropic: new Set(['max_tokens']),
  gemini: new Set(['maxOutputTokens', 'max_output_tokens']),
  'ai-sdk': new Set(['maxTokens', 'maxOutputTokens']),
  'generic-sdk': new Set(['maxTokens', 'maxOutputTokens', 'max_tokens', 'max_output_tokens']),
  langchain: new Set(['maxTokens', 'max_tokens', 'maxOutputTokens']),
};

const AI_SDK_FUNCS = new Set(['generateText', 'streamText', 'generateObject', 'streamObject']);
const GENERIC_SDK_METHODS = new Set(['generateObject', 'generateText', 'complete']);
const LANGCHAIN_CLASSES = new Set([
  'ChatOpenAI', 'ChatAnthropic', 'ChatBedrock', 'ChatGoogleGenerativeAI',
  'ChatVertexAI', 'ChatOllama', 'ChatGroq', 'ChatMistral',
]);

let _acorn;
function loadAcorn() {
  if (_acorn !== undefined) return _acorn;
  try { _acorn = require('acorn'); } catch { _acorn = null; }
  return _acorn;
}

let _ts;
function loadTypeScript() {
  if (_ts !== undefined) return _ts;
  try { _ts = require('typescript'); } catch { _ts = null; }
  return _ts;
}

let _stripTs;
function loadStripTypeScriptTypes() {
  if (_stripTs !== undefined) return _stripTs;
  try {
    const mod = require('module');
    _stripTs = typeof mod.stripTypeScriptTypes === 'function' ? mod.stripTypeScriptTypes : null;
  } catch {
    _stripTs = null;
  }
  return _stripTs;
}

function parseToEstree(filePath, content, parseIndex) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return null;

  if (parseIndex && typeof parseIndex.parse === 'function') {
    const parsed = parseIndex.parse(filePath, content);
    if (parsed && parsed.ok && parsed.ast) {
      if (parsed.parser === 'acorn') return parsed.ast;
      if (parsed.parser === 'typescript') {
        const ts = loadTypeScript();
        if (ts) return tsToEstree(parsed.ast, parsed.ast, ts);
      }
    }
  }

  // Fallback for `.ts/.mts/.cts` when optional `typescript` peer is absent:
  // Node 22+ built-in `stripTypeScriptTypes` preserves exact line numbers.
  const acorn = loadAcorn();
  if (!acorn) return null;
  let source = content;
  if (TS_STRIPPABLE_EXTS.has(ext)) {
    const strip = loadStripTypeScriptTypes();
    if (!strip) return null;
    try {
      source = strip(content, { mode: 'strip' });
    } catch {
      return null;
    }
  } else if (ext === '.tsx' || ext === '.jsx') {
    return null;
  }

  const opts = {
    ecmaVersion: 'latest',
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
  };
  try { return acorn.parse(source, { ...opts, sourceType: 'module' }); } catch { /* retry script */ }
  try { return acorn.parse(source, { ...opts, sourceType: 'script' }); } catch { return null; }
}

function lineOfNode(node) {
  return (node && node.loc && node.loc.start && node.loc.start.line) || 1;
}

function keyNameOf(node, computed = false) {
  if (!node) return null;
  if (!computed && node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return null;
}

function isProcessEnv(node) {
  return Boolean(
    node && node.type === 'MemberExpression' && !node.computed
    && node.object && node.object.type === 'Identifier' && node.object.name === 'process'
    && node.property && node.property.type === 'Identifier' && node.property.name === 'env'
  );
}

function isImportMetaEnv(node) {
  return Boolean(
    node && node.type === 'MemberExpression' && !node.computed
    && node.object && node.object.type === 'MetaProperty'
    && node.object.meta && node.object.meta.name === 'import'
    && node.object.property && node.object.property.name === 'meta'
    && node.property && node.property.type === 'Identifier' && node.property.name === 'env'
  );
}

function isEnvRoot(node) {
  return isProcessEnv(node) || isImportMetaEnv(node);
}

function isPublicSecretEnvName(name) {
  return typeof name === 'string' && PUBLIC_ENV_PREFIX.test(name) && KEYISH_SUFFIX.test(name);
}

function exprToPath(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') {
    const obj = exprToPath(node.object);
    if (!obj) return null;
    const prop = keyNameOf(node.property, node.computed);
    if (!prop) return null;
    return `${obj}.${prop}`;
  }
  return null;
}

function looksUserControlled(exprPath) {
  if (!exprPath) return false;
  const v = exprPath.replace(/\s+/g, '');
  return USER_INPUT_HINTS.some((h) => v === h || v.endsWith(`.${h}`) || v.includes(h));
}

function isDelimited(before, after) {
  const b = String(before || '').trimEnd();
  const a = String(after || '').trimStart();
  const xmlOpen = /<([a-z][a-z0-9_-]{1,30})>\s*$/i.exec(b);
  if (xmlOpen) {
    const tag = xmlOpen[1];
    if (new RegExp(`^<\\/${tag}>`, 'i').test(a)) return true;
  }
  if (/"""\s*$/.test(b) && /^"""/.test(a)) return true;
  if (/'''\s*$/.test(b) && /^'''/.test(a)) return true;
  if (/```\w*\s*$/.test(b) && /^```/.test(a)) return true;
  return false;
}

function evalNumber(node, numBindings) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number' && Number.isFinite(node.value)) {
    return node.value;
  }
  if (node.type === 'UnaryExpression' && (node.operator === '+' || node.operator === '-')) {
    const inner = evalNumber(node.argument, numBindings);
    if (inner === null) return null;
    return node.operator === '-' ? -inner : inner;
  }
  if (node.type === 'Identifier' && numBindings.has(node.name)) {
    return numBindings.get(node.name);
  }
  return null;
}

function collectObjectInfo(objExpr) {
  const keys = new Set();
  const spreads = [];
  let hasUnknownSpread = false;

  for (const prop of objExpr.properties || []) {
    if (!prop) continue;
    if (prop.type === 'SpreadElement') {
      if (prop.argument && prop.argument.type === 'Identifier') {
        spreads.push(prop.argument.name);
      } else {
        hasUnknownSpread = true;
      }
      continue;
    }
    if (prop.type === 'Property') {
      const k = keyNameOf(prop.key, prop.computed);
      if (k) {
        keys.add(k);
        // Gemini nested generationConfig: { maxOutputTokens }
        if (k === 'generationConfig' && prop.value && prop.value.type === 'ObjectExpression') {
          for (const nested of prop.value.properties || []) {
            if (nested && nested.type === 'Property') {
              const nk = keyNameOf(nested.key, nested.computed);
              if (nk) keys.add(nk);
            }
          }
        }
      }
    }
  }
  return { keys, spreads, hasUnknownSpread };
}

function resolveObjectKeys(info, objectBindings, visited = new Set()) {
  const merged = new Set(info.keys);
  let hasUnknownSpread = info.hasUnknownSpread;

  for (const spreadName of info.spreads) {
    if (visited.has(spreadName)) continue;
    visited.add(spreadName);
    const target = objectBindings.get(spreadName);
    if (!target) {
      hasUnknownSpread = true;
      continue;
    }
    const sub = resolveObjectKeys(target, objectBindings, visited);
    for (const k of sub.keys) merged.add(k);
    if (sub.hasUnknownSpread) hasUnknownSpread = true;
  }
  return { keys: merged, hasUnknownSpread };
}

function hasCapKey(kind, keys) {
  const allowed = CAP_KEYS_BY_KIND[kind];
  if (!allowed) return false;
  for (const k of keys) {
    if (allowed.has(k)) return true;
  }
  return false;
}

function classifyLlmCall(node) {
  if (node.type === 'NewExpression') {
    const name = node.callee && node.callee.type === 'Identifier' ? node.callee.name : null;
    if (name && LANGCHAIN_CLASSES.has(name)) {
      return { kind: 'langchain', clientIdent: null };
    }
    return null;
  }

  if (node.type !== 'CallExpression') return null;
  const callee = node.callee;
  if (!callee) return null;

  if (callee.type === 'Identifier' && AI_SDK_FUNCS.has(callee.name)) {
    return { kind: 'ai-sdk', clientIdent: null };
  }

  const chain = exprToPath(callee);
  if (!chain) return null;
  const parts = chain.split('.');
  const last = parts[parts.length - 1];

  // openai.chat.completions.create(...)
  if (parts.length >= 4 && parts.slice(-3).join('.') === 'chat.completions.create') {
    return { kind: 'openai', clientIdent: parts[0] };
  }
  // anthropic.messages.create(...)
  if (parts.length >= 3 && parts.slice(-2).join('.') === 'messages.create') {
    return { kind: 'anthropic', clientIdent: parts[0] };
  }
  // model.generateContent(...) / generateContentStream(...)
  if (last === 'generateContent' || last === 'generateContentStream') {
    return { kind: 'gemini', clientIdent: null };
  }
  // client.generateObject(...) / client.generateText(...) / client.complete(...)
  if (parts.length === 2 && GENERIC_SDK_METHODS.has(last)) {
    return { kind: 'generic-sdk', clientIdent: parts[0] };
  }
  return null;
}

function isUnboundedLoopNode(node) {
  if (!node) return false;
  if (node.type === 'WhileStatement' || node.type === 'DoWhileStatement') {
    return Boolean(node.test && node.test.type === 'Literal' && node.test.value === true);
  }
  if (node.type === 'ForStatement') {
    return !node.test;
  }
  return false;
}

function flattenPlusChain(node, out = []) {
  if (node && node.type === 'BinaryExpression' && node.operator === '+') {
    flattenPlusChain(node.left, out);
    flattenPlusChain(node.right, out);
  } else if (node) {
    out.push(node);
  }
  return out;
}

function walkAst(node, visitor, state, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visitor, state, parent);
    return;
  }
  if (typeof node.type !== 'string') return;

  const prevLoop = state.inUnboundedLoop;
  if (isUnboundedLoopNode(node)) state.inUnboundedLoop = true;

  visitor(node, parent, state);

  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
    const child = node[key];
    if (child && typeof child === 'object') {
      walkAst(child, visitor, state, node);
    }
  }

  state.inUnboundedLoop = prevLoop;
}

/**
 * Analyze one JS/TS/JSX/TSX file using AST (`ParseIndex`).
 *
 * @param {string} filePath
 * @param {string} content
 * @param {{ parseIndex?: import('./parse-index').ParseIndex, hasLlmEvidence?: boolean }} [options]
 */
function analyzePromptSafetyAst(filePath, content, options = {}) {
  const empty = {
    ok: false,
    publicEnvReads: [],
    unboundedCalls: [],
    resolvedCappedCallLines: new Set(),
    highTemperatures: [],
    promptInjections: [],
  };

  const ast = parseToEstree(filePath, content, options.parseIndex);
  if (!ast) return empty;

  const objectBindings = new Map();
  const numberBindings = new Map();
  const publicEnvReads = [];
  const unboundedCalls = [];
  const resolvedCappedCallLines = new Set();
  const highTemperatures = [];
  const promptInjections = [];
  const hasLlmEvidence = options.hasLlmEvidence === true;

  // Pass 1: collect local object & numeric constant bindings across the file.
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init) {
      if (node.init.type === 'ObjectExpression') {
        objectBindings.set(node.id.name, collectObjectInfo(node.init));
      } else {
        const num = evalNumber(node.init, numberBindings);
        if (num !== null) numberBindings.set(node.id.name, num);
      }
    }
  }, { inUnboundedLoop: false });

  // Pass 2: detect AST-only security issues & spread-capped false positives.
  walkAst(ast, (node, parent, state) => {
    // 1a. process.env.NEXT_PUBLIC_* / process.env['NEXT_PUBLIC_*'] / import.meta.env.*
    if (node.type === 'MemberExpression' && isEnvRoot(node.object)) {
      const name = keyNameOf(node.property, node.computed);
      if (isPublicSecretEnvName(name)) {
        publicEnvReads.push({
          name,
          line: lineOfNode(node),
          via: node.computed ? 'computed' : 'member',
        });
      }
    }

    // 1b. Destructuring `const { NEXT_PUBLIC_OPENAI_API_KEY } = process.env`
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'ObjectPattern' && isEnvRoot(node.init)) {
      for (const prop of node.id.properties || []) {
        if (!prop || prop.type !== 'Property') continue;
        const name = keyNameOf(prop.key, prop.computed);
        if (isPublicSecretEnvName(name)) {
          publicEnvReads.push({
            name,
            line: lineOfNode(prop),
            via: 'destructure',
          });
        }
      }
    }

    // 2. LLM calls with indirect options object OR local spread supplying cap
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const llm = classifyLlmCall(node);
      if (llm && node.arguments && node.arguments.length > 0) {
        const arg0 = node.arguments[0];
        const callLine = lineOfNode(node);

        if (arg0 && arg0.type === 'ObjectExpression') {
          const info = collectObjectInfo(arg0);
          if (info.spreads.length > 0 && !hasCapKey(llm.kind, info.keys)) {
            const resolved = resolveObjectKeys(info, objectBindings);
            if (hasCapKey(llm.kind, resolved.keys)) {
              resolvedCappedCallLines.add(callLine);
              resolvedCappedCallLines.add(lineOfNode(arg0));
            }
          }
        } else if (arg0 && arg0.type === 'Identifier' && objectBindings.has(arg0.name)) {
          const resolved = resolveObjectKeys(objectBindings.get(arg0.name), objectBindings);
          if (!hasCapKey(llm.kind, resolved.keys) && !resolved.hasUnknownSpread) {
            unboundedCalls.push({
              kind: llm.kind,
              line: callLine,
              clientIdent: llm.clientIdent,
              inUnboundedLoop: state.inUnboundedLoop,
              argName: arg0.name,
            });
          }
        }
      }
    }

    // 3. Constant-propagated extreme temperature (`temperature: HIGH_TEMP`)
    if (node.type === 'Property' && !node.computed && keyNameOf(node.key, false) === 'temperature') {
      if (node.value && node.value.type === 'Identifier') {
        const val = evalNumber(node.value, numberBindings);
        if (val !== null && val >= 1.5) {
          highTemperatures.push({
            line: lineOfNode(node),
            value: val,
            via: 'const-prop',
          });
        }
      }
    }

    // 4a. Multi-line template literal prompt injection (with delimiter awareness)
    if (hasLlmEvidence && node.type === 'TemplateLiteral' && node.expressions && node.expressions.length > 0) {
      let before = '';
      for (let idx = 0; idx < node.expressions.length; idx += 1) {
        const quasi = node.quasis[idx];
        before += (quasi && quasi.value && (quasi.value.cooked ?? quasi.value.raw)) || '';
        const nextQuasi = node.quasis[idx + 1];
        const after = (nextQuasi && nextQuasi.value && (nextQuasi.value.cooked ?? nextQuasi.value.raw)) || '';
        const expr = node.expressions[idx];
        const varName = exprToPath(expr);
        if (varName && PROMPT_SHAPE.test(before) && looksUserControlled(varName) && !isDelimited(before, after)) {
          promptInjections.push({
            line: lineOfNode(expr),
            templateLine: lineOfNode(node),
            variable: varName,
            kind: 'template',
          });
          break;
        }
      }
    }

    // 4b. String concatenation prompt injection (`"Summarize: " + req.body.message`)
    if (
      hasLlmEvidence
      && node.type === 'BinaryExpression'
      && node.operator === '+'
      && !(parent && parent.type === 'BinaryExpression' && parent.operator === '+')
    ) {
      const parts = flattenPlusChain(node);
      let literalPrefix = '';
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i];
        if (p.type === 'Literal' && typeof p.value === 'string') {
          literalPrefix += p.value;
          continue;
        }
        const varName = exprToPath(p);
        const next = parts[i + 1];
        const after = next && next.type === 'Literal' && typeof next.value === 'string' ? next.value : '';
        if (varName && PROMPT_SHAPE.test(literalPrefix) && looksUserControlled(varName) && !isDelimited(literalPrefix, after)) {
          promptInjections.push({
            line: lineOfNode(p),
            templateLine: lineOfNode(node),
            variable: varName,
            kind: 'concat',
          });
          break;
        }
      }
    }
  }, { inUnboundedLoop: false });

  return {
    ok: true,
    publicEnvReads,
    unboundedCalls,
    resolvedCappedCallLines,
    highTemperatures,
    promptInjections,
  };
}

module.exports = {
  analyzePromptSafetyAst,
  isDelimited,
};
