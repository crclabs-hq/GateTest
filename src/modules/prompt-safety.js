/**
 * Prompt / LLM Safety Module — AI-app-specific security scanner.
 *
 * Every AI app gets the same classes of mistake, and nobody in the
 * traditional QA space (Sonar, Snyk, Lighthouse, kube-score) even
 * knows they exist. This is a GateTest lead we can lap everybody on.
 *
 * Rules (line-heuristic, JS/TS/Python):
 *
 *   error:   NEXT_PUBLIC_*_API_KEY / NEXT_PUBLIC_*_SECRET / VITE_*_API_KEY
 *            — these are bundled to the browser. The value ends up in
 *            every user's devtools.
 *   error:   openai.chat.completions.create({...}) with no `max_tokens`
 *            — unbounded output = cost DoS vector via long prompts.
 *   error:   anthropic.messages.create({...}) with no `max_tokens`
 *            — same class. Anthropic requires it anyway; missing here
 *            is a bug.
 *   warning: Prompt template interpolating a user-input-shaped variable
 *            with no delimiter — prompt injection surface.
 *            Matches both f-strings (Python) and template literals
 *            (JS/TS) whose left-hand side looks like a prompt.
 *   warning: Model references that are deprecated / known-unsafe
 *            (text-davinci-*, gpt-3.5-turbo-0301, claude-v1, claude-2.0,
 *             claude-instant, palm-*).
 *   info:    LLM call with `temperature >= 1.5` — hallucination risk.
 *
 * Pattern-keyed names (`prompt-safety:public-api-key:<rel>:<line>` etc.)
 * feed the memory module's fix-pattern engine.
 *
 * TODO(gluecron): when Gluecron ships AI-pipeline YAML, mirror these
 * rules to whatever prompt-config schema it lands on.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { hasUseClientDirective } = require('../core/use-client-directive');
const { workspacePackageMap } = require('../core/workspaces');
const { ParseIndex } = require('../core/parse-index');
const { analyzePromptSafetyAst, isDelimited } = require('../core/ast-prompt-safety');
const BaseModule = require('./base-module');

// Paths that define detection patterns — scanning them would produce FPs
// because the pattern strings match the very rules they implement.
const MODULE_SOURCE_RE = /(?:^|\/)src[\\/]modules[\\/]/;

const SCAN_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py']);

// A file is "AI-adjacent" — and its lines are worth the rules below — when
// it names a provider or gateway in ANY of the ways real code does. Until
// 2026-09-05 (KI #106) only the literal tokens `openai` / `anthropic`
// opened a file: a raw `fetch('https://api.openai.com/v1/chat/completions')`
// gateway, Bedrock, Vertex / Gemini, Ollama, the Vercel AI SDK and LangChain
// were never read, although the deprecated-model, temperature, public-key
// and injection rules key on nothing provider-specific.
const AI_ADJACENT_RE = new RegExp([
  // the two names, any casing, as words
  String.raw`\b(?:openai|anthropic)\b`,
  // SDK packages / imports (JS and Python)
  String.raw`@anthropic-ai\/sdk|@anthropic\/sdk|openai\/openai|@google\/generative-ai|@google\/genai|@google-cloud\/vertexai|@aws-sdk\/client-bedrock-runtime|@azure\/openai|@azure-rest\/ai-inference|@mistralai\/|cohere-ai|groq-sdk|together-ai|openrouter|@ai-sdk\/|@langchain\/|['"]langchain|['"]ollama['"]|['"]ai['"]|['"]replicate['"]`,
  String.raw`\bfrom\s+(?:openai|anthropic|google\.generativeai|google\.genai|vertexai|langchain\w*|litellm|ollama|cohere|mistralai|groq)\b\s+import|\bimport\s+(?:openai|anthropic|google\.generativeai|vertexai|langchain\w*|litellm|ollama|cohere|mistralai|groq)\b`,
  String.raw`boto3[\s\S]{0,60}?bedrock-runtime|['"]bedrock-runtime['"]`,
  // raw endpoints — the gateway shape
  String.raw`api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com|openrouter\.ai\/api|api\.mistral\.ai|api\.groq\.com|api\.together\.xyz|api\.cohere\.(?:ai|com)|openai\.azure\.com|:11434\b`,
  // model identifiers in a string
  String.raw`['"\x60](?:gpt-[345o]|o[134](?:-mini)?\b|claude-|gemini-|text-davinci|text-bison|palm-|mistral-(?:large|medium|small|tiny)|mixtral-|llama-?[23]|command-r)`,
  // the SDK client classes / calls the max_tokens rule understands
  String.raw`\bGoogleGenerativeAI\b|\bInvokeModel(?:WithResponseStream)?Command\b|\bChat(?:OpenAI|Anthropic|GoogleGenerativeAI|Bedrock|VertexAI|Ollama|Groq|Mistral)\b|\b(?:generateText|streamText|generateObject|streamObject)\s*\(`,
].join('|'), 'i');

/**
 * Evidence that this file actually SENDS a prompt to an LLM — narrower than
 * AI_ADJACENT_RE (which also opens a file, correctly, on nothing stronger
 * than the bare word `openai`/`anthropic` appearing anywhere, e.g. inside an
 * unrelated package name like `openai-tokenizer`, or a `NEXT_PUBLIC_*`
 * env var that has nothing to do with prompting at all).
 *
 * Issue #633 (Tallrig, 76-workspace monorepo): the prompt-injection rule
 * fired on a plain identifier interpolated into a "you are ..." shaped
 * string in a file whose ONLY AI-adjacency signal was an unrelated
 * `NEXT_PUBLIC_*` env var elsewhere in the file — there was no LLM call on
 * that code path at all. `_looksAiAdjacent` deciding "read this file" is a
 * cheap, deliberately loose gate (missing a real prompt call is worse than
 * a wasted read); "flag this line as prompt injection" is a claim about
 * data flowing into a live API call and needs the stronger signal below —
 * a real SDK import/require, a recognised provider endpoint or model
 * string, or an actual call-site construct (`.messages.create(`,
 * `generateText(`, a LangChain `Chat*` constructor, etc.).
 *
 * Deliberately file-scoped rather than function-scoped: this module has no
 * AST, and a prompt string built in a helper is routinely passed to the
 * call site in a different function in the same file (every existing
 * positive control in tests/prompt-safety.test.js does exactly this — the
 * template is built in one function, `require("openai")` sits at module
 * scope). Fails toward detection: a file that also happens to construct
 * an unrelated prompt-shaped string is still scanned, just more precisely.
 */
const LLM_CALL_EVIDENCE_RE = new RegExp([
  // a real SDK import/require, not a bare word mention
  String.raw`require\(\s*['"](?:openai|@anthropic-ai\/sdk|@anthropic\/sdk)['"]\s*\)`,
  String.raw`import\s+[\s\S]{0,80}?from\s+['"](?:openai|@anthropic-ai\/sdk|@anthropic\/sdk)['"]`,
  String.raw`@anthropic-ai\/sdk|@anthropic\/sdk|openai\/openai|@google\/generative-ai|@google\/genai|@google-cloud\/vertexai|@aws-sdk\/client-bedrock-runtime|@azure\/openai|@azure-rest\/ai-inference|@mistralai\/|cohere-ai|groq-sdk|together-ai|openrouter|@ai-sdk\/|@langchain\/|['"]langchain|['"]ollama['"]|['"]replicate['"]`,
  String.raw`\bfrom\s+(?:openai|anthropic|google\.generativeai|google\.genai|vertexai|langchain\w*|litellm|ollama|cohere|mistralai|groq)\b\s+import|\bimport\s+(?:openai|anthropic|google\.generativeai|vertexai|langchain\w*|litellm|ollama|cohere|mistralai|groq)\b`,
  String.raw`boto3[\s\S]{0,60}?bedrock-runtime|['"]bedrock-runtime['"]`,
  // a recognised provider endpoint — the gateway shape
  String.raw`api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com|openrouter\.ai\/api|api\.mistral\.ai|api\.groq\.com|api\.together\.xyz|api\.cohere\.(?:ai|com)|openai\.azure\.com|:11434\b`,
  // a model identifier in a string — nobody writes `claude-...` / `gpt-...`
  // in a quoted literal except to name the model a call is invoking
  String.raw`['"\x60](?:gpt-[345o]|o[134](?:-mini)?\b|claude-|gemini-|text-davinci|text-bison|palm-|mistral-(?:large|medium|small|tiny)|mixtral-|llama-?[23]|command-r)`,
  // an actual call-site construct
  String.raw`\.(?:chat\.completions\.create|messages\.create)\s*\(|\bgenerateContent(?:Stream)?\s*\(|\bgenerate_content\s*\(|\bInvokeModel(?:WithResponseStream)?Command\s*\(|\b(?:generateText|streamText|generateObject|streamObject)\s*\(|\bnew\s+Chat(?:OpenAI|Anthropic|GoogleGenerativeAI|Bedrock|VertexAI|Ollama|Groq|Mistral)\s*\(|\bChat(?:OpenAI|Anthropic|Bedrock|GoogleGenerativeAI|VertexAI|Groq|MistralAI)\s*\(`,
].join('|'), 'i');

// Client-bundled env prefixes. NEXT_PUBLIC_* (Next.js), VITE_* (Vite),
// REACT_APP_* (CRA), EXPO_PUBLIC_* (Expo), PUBLIC_* (SvelteKit).
const PUBLIC_ENV_PREFIX = /\b(NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|PUBLIC_)/;
const KEYISH_SUFFIX = /(?:API_KEY|APIKEY|SECRET|TOKEN|PRIVATE_KEY)\b/;

// #713 (Tallrig round five, item 2): a real `process.env.NEXT_PUBLIC_*` /
// `import.meta.env.VITE_*` read is flagged unconditionally below — the
// bundler inlines that literal wherever the read sits, regardless of what
// the surrounding code does with it. This tells the two shapes apart.
const ENV_READ_BEFORE_RE = /(?:process\s*\.\s*env|import\s*\.\s*meta\s*\.\s*env)\s*(?:\?\s*\.)?\s*\.\s*$/;

// Evidence that a bare PUBLIC_*-shaped identifier (not a live env read)
// actually flows toward a client or an outbound request: assigned into
// something that reads as client-side config, interpolated into a URL or
// header, or passed to a request call. A rejecting `secret === CONST`
// equality check is deliberately NOT in this list — see #713.
const CLIENT_SINK_RE = /\b(?:window|globalThis)\s*(?:\?\s*\.)?\s*\.\s*[\w$.]*\s*=(?!=)|(?:client|public)[A-Za-z0-9_]*Config\b\s*[:=]|\bheaders\s*[:=]|\bAuthorization\b|\bfetch\s*\(|\baxios(?:\s*\.\s*\w+)?\s*\(|\.request\s*\(|\bnew\s+Request\s*\(|\bhttp\.request\s*\(|\bXMLHttpRequest\b/i;

// #17805: a bare PUBLIC_*_KEY constant in server code that signs a request
// (`headers: { Authorization: PUBLIC_API_KEY }` in a gateway module) ships to
// nobody. Evidence the file reaches a browser: a `'use client'` directive, a
// bundle under `public/`, or a client / frontend / browser directory. A
// bundler-inlined prefix (NEXT_PUBLIC_, VITE_, REACT_APP_, EXPO_PUBLIC_) names
// its own destination and needs none; only the bare `PUBLIC_` prefix does.
// Also the "exported from a client bundle path" #713 fire condition, matched
// against the repo-relative path when the identifier's line carries `export`.
const CLIENT_SHIPPED_PATH_RE = /(?:^|\/)(?:client|frontend|browser|public)(?:\/|$)/i;
const SELF_SHIPPING_PREFIX = /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_)/;

function isClientShippedFile(rel, content) {
  return CLIENT_SHIPPED_PATH_RE.test(rel.replace(/\\/g, '/')) || hasUseClientDirective(content);
}

// How many lines of slack around an identifier's own line count toward
// "passed to a request" / "assigned into client config" — a `fetch(...)`
// call or a `headers: {...}` object is routinely written across several
// lines, so a same-line-only check would miss the exact shape #713's own
// control pair describes.
const CLIENT_SINK_WINDOW = 4;

// Hints that a variable is carrying user-supplied input. Treat these as
// untrusted when interpolated into a prompt-shaped string.
const USER_INPUT_HINTS = [
  'user_input', 'userInput', 'user_message', 'userMessage',
  'user_query', 'userQuery', 'question', 'userQuestion',
  'message', 'prompt',
  'req.body', 'request.body', 'req.query', 'request.query',
  'req.params', 'request.params',
];

// Prompt-shaped left-hand side: the literal before the interpolation
// looks like instructions / a prompt scaffold.
const PROMPT_SHAPE = /(?:^|[:,\s])(?:you are|summari[sz]e|translate|rewrite|answer|analy[sz]e|classify|extract|generate|write a|act as|please|respond with|respond as)/i;

// ---------------------------------------------------------------------------
// Model lifecycle table — the ONE place to update when a provider retires a
// model. Each entry is [id, retiresOn] where retiresOn is the announced
// retirement date (ISO) or null for models already long gone / never dated.
//
// This table is the module's "melting iceberg" surface: it is the only part of
// GateTest whose staleness ships INTO a customer's repo as wrong advice. A
// model missing here means we hand a customer a clean bill of health right up
// until their production calls start 404ing. Re-check it against
// platform.claude.com/docs/en/about-claude/models/overview whenever a new
// model generation ships, and add the NEXT generation's retirement dates as
// soon as they are announced — not after they pass.
//
// Last reconciled: 2026-07-26.
// ---------------------------------------------------------------------------
const MODEL_LIFECYCLE = [
  // --- OpenAI / Google legacy ---
  ['text-davinci-001', null], ['text-davinci-002', null], ['text-davinci-003', null],
  ['code-davinci-002', null],
  ['gpt-3.5-turbo-0301', null], ['gpt-3.5-turbo-0613', null],
  ['palm-2', null], ['text-bison-001', null],

  // --- Claude 1.x / 2.x — retired 2025-07-21 ---
  ['claude-v1', null], ['claude-v1.2', null], ['claude-v1.3', null],
  ['claude-instant-v1', null], ['claude-instant-1', null],
  ['claude-instant-1.1', null], ['claude-instant-1.2', null],
  ['claude-2', '2025-07-21'], ['claude-2.0', '2025-07-21'], ['claude-2.1', '2025-07-21'],

  // --- Claude 3.x / 3.5 / 3.7 — all retired ---
  ['claude-3-sonnet-20240229', '2025-07-21'],
  ['claude-3-5-sonnet-20240620', '2025-10-28'],
  ['claude-3-5-sonnet-20241022', '2025-10-28'],
  ['claude-3-opus-20240229', '2026-01-05'],
  ['claude-3-5-haiku-20241022', '2026-02-19'],
  ['claude-3-7-sonnet-20250219', '2026-02-19'],
  ['claude-3-haiku-20240307', '2026-04-19'],

  // --- Claude 4.0 / 4.1 — the generation most customer repos are pinned to.
  // These were missing entirely until 2026-07-26, which meant a repo pinned to
  // claude-opus-4-1 scanned clean with days left before its retirement.
  ['claude-opus-4-20250514', '2026-06-15'],
  ['claude-sonnet-4-20250514', '2026-06-15'],
  ['claude-opus-4-0', '2026-06-15'],
  ['claude-sonnet-4-0', '2026-06-15'],
  ['claude-opus-4-1', '2026-08-05'],
  ['claude-opus-4-1-20250805', '2026-08-05'],
];

// The output-cap field each provider's call takes — named in the finding so
// the fix is copy-paste, not a translation exercise.
const CAP_FIELD_NAME = {
  openai: '`max_tokens`', 'openai-py': '`max_tokens`', anthropic: '`max_tokens`', 'anthropic-py': '`max_tokens`',
  gateway: '`max_tokens` in the JSON body', gemini: '`generationConfig.maxOutputTokens`', 'gemini-py': '`max_output_tokens`',
  bedrock: '`max_tokens` / `maxTokens` / `max_gen_len` in the body', 'ai-sdk': '`maxOutputTokens`',
  langchain: '`maxTokens`', 'langchain-py': '`max_tokens=`',
  'generic-sdk': '`maxTokens` / `max_tokens`',
};
const DEPRECATED_MODELS = MODEL_LIFECYCLE.map(([id]) => id);
const RETIREMENT_DATES = new Map(MODEL_LIFECYCLE);

/**
 * Describe a model's retirement status relative to now.
 * @param {string} id model id from MODEL_LIFECYCLE
 * @returns {{retired: boolean, days: number|null, on: string|null}}
 */
function retirementStatus(id, now = Date.now()) {
  const on = RETIREMENT_DATES.get(id) || null;
  if (!on) return { retired: true, days: null, on: null };
  const ms = Date.parse(`${on}T00:00:00Z`);
  if (Number.isNaN(ms)) return { retired: true, days: null, on };
  const days = Math.ceil((ms - now) / 86400000);
  return { retired: days <= 0, days, on };
}

// ---------------------------------------------------------------------------
// #669: no-max-tokens is wrapper-aware. Tallrig's gateway sets a 4096-token
// default server-side inside an in-process client that wraps every provider
// call — the call-site pattern below still matches (`anthropic.messages.
// create({...})` with no `max_tokens` in the body) because the client object
// is genuinely named `anthropic`/`openai` at the call site, but that call is
// SAFE: the wrapper it was imported from always injects the cap before the
// request goes out. Without this, every one of those call sites reads as an
// unbounded-cost bug although every request is actually capped.
//
// The fix asks three questions, in order, about the identifier used at the
// call site (e.g. `anthropic` in `anthropic.messages.create(...)`):
//   1. Where was it imported from? (`_findClientIdentifierOrigin`)
//   2. Is that source a vendor SDK (`openai`, `@anthropic-ai/sdk`, `from
//      anthropic import ...`, ...) or an in-repo module — a relative import
//      or a workspace package? A vendor SDK answer means this is a DIRECT
//      caller; the existing error-severity finding is unchanged.
//      (`_resolveClientModule`)
//   3. Does that in-repo module — or a module it re-exports from within the
//      same package — set a `max_tokens` / `maxTokens` / `max_output_tokens`
//      DEFAULT on the outgoing request? If yes, downgrade this call site to
//      info: the wrapper already caps it. If the module resolves but sets no
//      default, the caller stays an error/warning, and the message names the
//      wrapper instead of leaving the customer to guess why a capped-looking
//      setup still fired. (`_wrapperSetsCap`)
// ---------------------------------------------------------------------------

// Package/module specifiers that are a vendor SDK itself, JS or Python —
// never a customer's own wrapper. Kept separate from AI_ADJACENT_RE /
// LLM_CALL_EVIDENCE_RE (which decide "is this file worth reading at all")
// because this one decides "is THIS specific import a vendor package",
// matched against a whole specifier, not searched for as a substring.
const VENDOR_SDK_SPECIFIER_RE = /^(?:openai|anthropic|ai|replicate|ollama|cohere|cohere-ai|groq|groq-sdk|together-ai|openrouter|litellm|mistralai|vertexai|google\.generativeai|google\.genai|@anthropic-ai\/sdk|@anthropic\/sdk|@google\/generative-ai|@google\/genai|@google-cloud\/vertexai|@aws-sdk\/client-bedrock-runtime|@azure\/openai|@azure-rest\/ai-inference|@mistralai\/.*|@ai-sdk\/.*|@langchain\/.*|langchain(?:[-_.].*)?)$/i;

// A wrapper module "sets a default" when the cap field is assigned a literal
// value (almost always a number) rather than merely forwarded
// (`max_tokens: opts.max_tokens`) or read without a fallback.
//
// #673: a bare literal isn't the only shape — the customer's wrapper reads
// `max_tokens: input.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS`, falling back to
// a named constant rather than a number written inline. `_findWrapperCapValue`
// below finds the assignment, then resolves the RHS to a fixed number: a
// literal directly, or an identifier (after `??`/`||`, or bare) traced to a
// `const NAME = <number>` in the same file or an imported one — optionally
// wrapped in `Math.min(...)`/`Math.max(...)`, which doesn't change the fact
// that a fixed default is what the wrapper applies.
const WRAPPER_CAP_FIELD_RE = /\b(?:max_tokens|maxTokens|max_output_tokens)\s*[:=]\s*/g;

/**
 * Capture the RHS of an assignment starting at `startIdx`, respecting
 * `(`/`[`/`{` nesting so `Math.min(a, b)` isn't cut off at its internal
 * comma. Stops at a top-level `,`/`;`/newline, or a closing bracket that
 * would take the depth negative (the end of an enclosing object/call).
 */
/**
 * Is `idx` inside a `while (true)` / `for (;;)` / `do {…} while (true)` body?
 * Evidence of unbounded spend: the loop has no condition of its own. Brace
 * depth is counted from the loop's opening brace to the call.
 */
function isInUnboundedLoop(content, idx) {
  const head = content.slice(0, idx);
  const re = /\b(?:while\s*\(\s*(?:true|1|!0)\s*\)|for\s*\(\s*;\s*;\s*\))\s*\{/g;
  let m;
  let open = -1;
  while ((m = re.exec(head)) !== null) {
    let depth = 0;
    for (let k = m.index + m[0].length - 1; k < head.length; k += 1) {
      if (head[k] === '{') depth += 1;
      else if (head[k] === '}') depth -= 1;
      if (depth === 0) break;
    }
    if (depth > 0) open = m.index;
  }
  return open >= 0;
}

function _captureAssignmentExpr(content, startIdx) {
  let depth = 0;
  let i = startIdx;
  for (; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0 && (ch === ',' || ch === ';' || ch === '\n')) break;
  }
  return content.slice(startIdx, i).trim();
}

/** Split a `Math.min`/`Math.max` argument list on top-level commas only. */
function _splitTopLevelArgs(s) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      args.push(s.slice(start, i));
      start = i + 1;
    }
  }
  args.push(s.slice(start));
  return args.map((a) => a.trim()).filter(Boolean);
}

/**
 * Resolve a cap-field RHS expression to either a literal number or the
 * identifier that would need tracing to one. `Math.min(...)`/`Math.max(...)`
 * is unwrapped and each argument tried in turn. A plain forwarded value with
 * no fallback (`opts.max_tokens`) resolves to neither — the wrapper isn't
 * deciding a default, it's passing one through.
 */
function _resolveCapExpr(expr) {
  const e = String(expr || '').trim();
  const mathMatch = /^Math\.(?:min|max)\s*\(([\s\S]*)\)$/.exec(e);
  if (mathMatch) {
    for (const arg of _splitTopLevelArgs(mathMatch[1])) {
      const resolved = _resolveCapExpr(arg);
      if (resolved) return resolved;
    }
    return null;
  }
  // `<forwarded> ?? NAME` / `<forwarded> || NAME` — the identifier AFTER the
  // operator is the default; whatever precedes it is the forwarded value.
  const fallbackMatch = /(?:\?\?|\|\|)\s*([A-Za-z_$][\w$]*)\s*$/.exec(e);
  if (fallbackMatch) return { identifier: fallbackMatch[1] };
  if (/^\d+$/.test(e)) return { literal: Number(e) };
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return { identifier: e };
  return null;
}

/** `const NAME = <number>` declared anywhere in this file (export or not). */
function _findLocalNumberConst(content, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\bconst\\s+${esc}\\s*(?::\\s*[^=\\n]+)?=\\s*(\\d+)\\b`);
  const m = re.exec(content);
  return m ? Number(m[1]) : null;
}

/** `export const NAME = <number>` — required for an IMPORTED constant. */
function _findExportedNumberConst(content, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\bexport\\s+const\\s+${esc}\\s*(?::\\s*[^=\\n]+)?=\\s*(\\d+)\\b`);
  const m = re.exec(content);
  return m ? Number(m[1]) : null;
}

/**
 * Resolve `identifier` — the default side of a wrapper's cap assignment — to
 * a fixed number: a `const NAME = <number>` in `fromFile` itself, or a named
 * import of NAME whose source module (same package, relative or workspace
 * path) declares `export const NAME = <number>`, followed through one level
 * of re-export. Returns `{ value, file }` (the file the number actually
 * lives in) or `null` when NAME cannot be traced to a number.
 */
function _resolveCapIdentifier(identifier, content, fromFile, projectRoot) {
  const local = _findLocalNumberConst(content, identifier);
  if (local !== null) return { value: local, file: fromFile };

  const source = _findClientIdentifierOrigin(content, identifier);
  if (!source) return null;
  const modulePath = _resolveClientModule(source, fromFile, projectRoot);
  if (!modulePath) return null;

  let modContent;
  try {
    modContent = fs.readFileSync(modulePath, 'utf-8');
  } catch {
    return null;
  }
  const direct = _findExportedNumberConst(modContent, identifier);
  if (direct !== null) return { value: direct, file: modulePath };

  // One level of re-export: `export { NAME } from './real'`,
  // `export * from './real'`, or `module.exports = require('./real')`.
  REEXPORT_RE.lastIndex = 0;
  let m;
  while ((m = REEXPORT_RE.exec(modContent)) !== null) {
    const reExportSource = m[1] || m[2];
    if (!reExportSource || !(reExportSource.startsWith('.') || reExportSource.startsWith('/'))) continue;
    const resolved = _resolveRelativeModule(reExportSource, modulePath);
    if (!resolved) continue;
    let reContent;
    try {
      reContent = fs.readFileSync(resolved, 'utf-8');
    } catch {
      continue;
    }
    const val = _findExportedNumberConst(reContent, identifier);
    if (val !== null) return { value: val, file: resolved };
  }
  return null;
}

/**
 * Scan `content` for every cap-field assignment and return the first one
 * that resolves to a fixed number, plus where that number actually lives —
 * `fromFile` itself for a literal or a same-file `const`, or the imported
 * module for a named constant. `viaIdentifier` distinguishes "the wrapper
 * spells the number out" from "the wrapper defers to a named constant",
 * which the caller uses to decide whether the finding names that constant.
 */
function _findWrapperCapValue(content, fromFile, projectRoot) {
  WRAPPER_CAP_FIELD_RE.lastIndex = 0;
  let match;
  while ((match = WRAPPER_CAP_FIELD_RE.exec(content)) !== null) {
    const expr = _captureAssignmentExpr(content, match.index + match[0].length);
    const resolved = _resolveCapExpr(expr);
    if (!resolved) continue;
    if (resolved.literal !== undefined) {
      return { value: resolved.literal, file: fromFile, viaIdentifier: false };
    }
    const constResult = _resolveCapIdentifier(resolved.identifier, content, fromFile, projectRoot);
    if (constResult) return { value: constResult.value, file: constResult.file, viaIdentifier: true };
  }
  return null;
}

// A module re-exporting its cap-setting internals — followed one level (or a
// short chain, cycle-safe) so a thin `index.js` that just re-exports the real
// client still counts as "the module sets a default".
const REEXPORT_RE = /module\.exports\s*=\s*require\(\s*['"`]([^'"`]+)['"`]\s*\)|export\s*(?:\*|\{[^}]*\})\s*from\s*['"`]([^'"`]+)['"`]/g;

const CLIENT_MODULE_EXTS = ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py'];

/**
 * Resolve a relative/absolute specifier to a real file on disk, probing the
 * extensions a bare `require('./client')`-style specifier could mean.
 */
function _resolveRelativeModule(specifier, fromFile) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [];
  for (const ext of CLIENT_MODULE_EXTS) candidates.push(`${base}${ext}`);
  for (const ext of CLIENT_MODULE_EXTS) candidates.push(path.join(base, `index${ext}`));
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch { /* error-ok — try the next candidate extension */ }
  }
  return null;
}

/**
 * Where was `identifier` imported from in `content`? Covers CommonJS
 * `require`, ESM `import`, dynamic `await import(...)` destructuring, and
 * Python `import` — plus one indirection for `const anthropic = new
 * Anthropic(...)`, where the call-site object is a local instance and the
 * SDK/wrapper class name is what was actually imported.
 */
function _findClientIdentifierOrigin(content, identifier, depth = 0) {
  const esc = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const directPatterns = [
    new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*=\\s*require\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*\\)`),
    new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b\\w+\\s*:\\s*${esc}\\b[^}]*\\}\\s*=\\s*require\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*\\)`),
    new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}\\s*=\\s*require\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*\\)`),
    new RegExp(`\\bimport\\s+${esc}\\s+from\\s+['"\`]([^'"\`]+)['"\`]`),
    new RegExp(`\\bimport\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}\\s*from\\s+['"\`]([^'"\`]+)['"\`]`),
    new RegExp(`\\bimport\\s*\\*\\s*as\\s+${esc}\\s+from\\s+['"\`]([^'"\`]+)['"\`]`),
    // #673: `const { gatewayClient } = await import("pkg/client")` binds the
    // identifier to that module exactly like a static import — a caller
    // written this way (top-level-await ESM, or a lazy-loaded wrapper)
    // shouldn't lose wrapper-cap resolution just because the import is
    // dynamic.
    new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b\\w+\\s*:\\s*${esc}\\b[^}]*\\}\\s*=\\s*await\\s+import\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*\\)`),
    new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}\\s*=\\s*await\\s+import\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*\\)`),
    new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*=\\s*await\\s+import\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*\\)`),
    new RegExp(`\\bfrom\\s+([\\w.]+)\\s+import\\s+[^\\n]*\\b${esc}\\b`),
    new RegExp(`\\bimport\\s+([\\w.]+)\\s+as\\s+${esc}\\b`),
  ];
  for (const re of directPatterns) {
    const m = re.exec(content);
    if (m) return m[1];
  }
  if (depth === 0) {
    const ctor = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*=\\s*new\\s+([A-Za-z_$][\\w$.]*)\\s*\\(`).exec(content);
    if (ctor) return _findClientIdentifierOrigin(content, ctor[1].split('.')[0], depth + 1);
  }
  return null;
}

/**
 * Split a bare specifier into its package name and subpath:
 * `@scope/pkg/sub/path` -> `{ pkgName: '@scope/pkg', subpath: 'sub/path' }`;
 * `pkg/sub` -> `{ pkgName: 'pkg', subpath: 'sub' }`; `pkg` (or `@scope/pkg`
 * alone) -> `subpath: ''`.
 */
function _splitPackageSpecifier(source) {
  const parts = source.split('/');
  if (source.startsWith('@')) {
    if (parts.length < 2) return { pkgName: source, subpath: '' };
    return { pkgName: parts.slice(0, 2).join('/'), subpath: parts.slice(2).join('/') };
  }
  return { pkgName: parts[0], subpath: parts.slice(1).join('/') };
}

/**
 * Resolve a `./<subpath>` export target from a package's `exports` map.
 * Handles the string form directly, an `import`/`default` condition object
 * (in that preference order — matches how a bundler/Node resolves an ESM
 * import), and a single `*` pattern key (`./*`, `./foo/*`) whose captured
 * remainder substitutes into the target. Returns the raw target string
 * (still relative to the package dir) or null when nothing matches.
 */
function _matchExportsEntry(exportsMap, subpath) {
  if (!exportsMap || typeof exportsMap !== 'object') return null;
  const wantKey = `./${subpath}`;

  const resolveValue = (val, wildcard) => {
    if (typeof val === 'string') return wildcard != null ? val.replace(/\*/g, wildcard) : val;
    if (val && typeof val === 'object') {
      for (const cond of ['import', 'default']) {
        if (typeof val[cond] === 'string') {
          return wildcard != null ? val[cond].replace(/\*/g, wildcard) : val[cond];
        }
      }
    }
    return null;
  };

  if (Object.prototype.hasOwnProperty.call(exportsMap, wantKey)) {
    const resolved = resolveValue(exportsMap[wantKey], null);
    if (resolved) return resolved;
  }

  for (const key of Object.keys(exportsMap)) {
    const starIdx = key.indexOf('*');
    if (starIdx === -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (wantKey.startsWith(prefix) && wantKey.endsWith(suffix) && wantKey.length >= prefix.length + suffix.length) {
      const wildcard = wantKey.slice(prefix.length, wantKey.length - suffix.length);
      const resolved = resolveValue(exportsMap[key], wildcard);
      if (resolved) return resolved;
    }
  }
  return null;
}

/**
 * Resolve a scoped or unscoped workspace package subpath (`@scope/pkg/sub`)
 * straight from source, without relying on a `node_modules` symlink that a
 * fixture or a fresh mid-CI clone may not have on disk.
 *
 * #680 (Tallrig): call sites import `@vapron/ai-gateway/client`, a Bun
 * workspace package (`workspaces` in the root `package.json`, same field
 * Bun reads) whose `/client` subpath resolves through its own `exports` map.
 * `_resolveClientModule`'s only bare-specifier path was `require.resolve`,
 * which needs that symlink to exist — it never engaged, so every call site
 * behind the gateway read as an unbounded-output bug although the gateway
 * caps every request.
 *
 * The package name maps to its folder via the root `workspaces` globs
 * (`package.json`, `pnpm-workspace.yaml`, or Bun — `readWorkspacePatterns`
 * reads the same `package.json` `workspaces` field Bun does, so no separate
 * Bun-specific parsing is needed). The subpath then resolves through that
 * package's own `exports` map (`_matchExportsEntry`), falling back to
 * `<pkg>/src/<sub>.ts` and `<pkg>/<sub>.ts` when there's no `exports` field,
 * or no matching entry in it, for the internal workspace packages that don't
 * bother declaring one.
 */
function _resolveWorkspaceSubpath(source, projectRoot) {
  const { pkgName, subpath } = _splitPackageSpecifier(source);
  if (!subpath) return null;

  let pkgDir;
  try {
    pkgDir = workspacePackageMap(projectRoot).get(pkgName);
  } catch {
    return null;
  }
  if (!pkgDir) return null;

  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8'));
  } catch { /* error-ok — no manifest, or invalid JSON: fall through to the filesystem fallbacks */ }

  if (manifest && manifest.exports) {
    const target = _matchExportsEntry(manifest.exports, subpath);
    if (target) {
      const resolved = path.resolve(pkgDir, target);
      try {
        if (fs.statSync(resolved).isFile()) return resolved;
      } catch { /* error-ok — exports names a path that isn't actually on disk; fall through */ }
    }
  }

  for (const candidate of [path.join(pkgDir, 'src', `${subpath}.ts`), path.join(pkgDir, `${subpath}.ts`)]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* error-ok — try the next fallback */ }
  }
  return null;
}

/**
 * Is `source` an in-repo module — a relative import or a workspace package —
 * rather than a vendor SDK? Returns the resolved absolute file path, or null
 * when `source` is a vendor SDK, or resolves outside the project, or cannot
 * be resolved at all (a TS path alias, an unrecognised bare specifier — left
 * alone rather than guessed at).
 */
function _resolveClientModule(source, fromFile, projectRoot) {
  if (!source || VENDOR_SDK_SPECIFIER_RE.test(source)) return null;
  if (source.startsWith('.') || source.startsWith('/')) {
    return _resolveRelativeModule(source, fromFile);
  }
  const workspaceResolved = _resolveWorkspaceSubpath(source, projectRoot);
  if (workspaceResolved) return workspaceResolved;
  // Bare specifier: only "in-repo" when it actually resolves to a file that
  // lives inside this project — a workspace package — not some other
  // unrecognised external dependency.
  try {
    const resolved = require.resolve(source, { paths: [path.dirname(fromFile)] });
    const real = fs.realpathSync(resolved);
    const realRoot = fs.realpathSync(projectRoot);
    if (real === realRoot || real.startsWith(realRoot + path.sep)) return real;
  } catch { /* error-ok — cannot resolve; not provably in-repo */ }
  return null;
}

/**
 * Does `filePath` — or a module it re-exports from within the same package —
 * set a default output cap? `visited` guards against re-export cycles and
 * bounds the chain length. `projectRoot` is threaded through to
 * `_findWrapperCapValue` so a `??`/`||` default's identifier can be resolved
 * against an imported constant (#673).
 */
function _wrapperSetsCap(filePath, projectRoot, visited) {
  if (visited.has(filePath) || visited.size > 5) return { capped: false };
  visited.add(filePath);
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return { capped: false };
  }
  const found = _findWrapperCapValue(content, filePath, projectRoot);
  if (found) {
    return {
      capped: true,
      module: filePath,
      value: found.value,
      constantFile: found.file,
      viaIdentifier: found.viaIdentifier,
    };
  }

  REEXPORT_RE.lastIndex = 0;
  let m;
  while ((m = REEXPORT_RE.exec(content)) !== null) {
    const source = m[1] || m[2];
    if (!source || !(source.startsWith('.') || source.startsWith('/'))) continue;
    const resolved = _resolveRelativeModule(source, filePath);
    if (resolved) {
      const nested = _wrapperSetsCap(resolved, projectRoot, visited);
      if (nested.capped) return nested;
    }
  }
  return { capped: false };
}

/**
 * A model id that is DATA, not a call: the key of an object property
 * (`"claude-sonnet-4-20250514": { inputCentsPer1k: … }` — a pricing table kept
 * to price historical rows) or the value of a catalogue `id:` field
 * (`{ id: "claude-sonnet-4-20250514", family: … }`). Gluecron ai-cost-tracker.ts:49
 * and advancement-scanner.ts:169 (2026-10-03). The rule fires when the id is
 * handed to something — `model: "…"`, a bare argument, an array of configured
 * models — which is where a retired id returns 404.
 *
 * Token-based: the quoted id is a key only when a `:` follows it and what comes
 * before is a property position (`{`, `,` or the start of an object body), so a
 * ternary's `cond ? "old" : "new"` keeps firing.
 *
 * @param {string[]} lines
 * @param {number} i        line index of the match
 * @param {number} start    column where the quote opens
 * @param {number} end      column just past the closing quote
 */
function isModelIdData(lines, i, start, end) {
  const line = lines[i];
  const before = line.slice(0, start);
  let prev = before.trimEnd().slice(-1);
  if (prev === '' ) {
    // Walk up past blank lines and whole-line comments to the last code char.
    for (let k = i - 1; k >= 0 && prev === ''; k -= 1) {
      if (/^\s*(?:\/\/|\/\*|\*)/.test(lines[k])) continue;
      prev = lines[k].trimEnd().slice(-1);
    }
  }
  const propertyPosition = prev === '{' || prev === ',' || prev === '';
  if (propertyPosition && /^\s*:/.test(line.slice(end))) return true;
  return /(?:[{,]|^)\s*id\s*:\s*$/.test(before);
}

/**
 * `client.messages.create({ ...args.request, model })` where `request` is
 * declared as a `MessageCreateParams*` type: the SDK makes `max_tokens`
 * required on that type, so the spread carries it at compile time and a
 * missing literal is not a missing cap (Gluecron ai-client.ts:629). A spread
 * of an identifier with no such declaration, or `Partial<…>` / an `Omit` of
 * `max_tokens`, still fires. Matches the LAST segment of the spread chain
 * against a `name: …MessageCreateParams*` / `const name: …` annotation.
 */
function spreadsTypedCreateParams(body, content) {
  const spreadRe = /\.\.\.\s*([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)/g;
  let s;
  while ((s = spreadRe.exec(body)) !== null) {
    const last = s[1].split(/\s*\??\.\s*/).pop();
    const declRe = new RegExp(`\\b${last.replace(/\$/g, '\\$')}\\s*\\??\\s*:\\s*(?:(?:Omit|Pick|Required|Readonly)\\s*<\\s*)?[\\w.$]*MessageCreateParams\\w*`, 'g');
    let d;
    while ((d = declRe.exec(content)) !== null) {
      const tail = content.slice(d.index, d.index + d[0].length + 80);
      if (!/max_tokens/.test(tail)) return true;
    }
  }
  return false;
}

class PromptSafetyModule extends BaseModule {
  constructor() {
    super('promptSafety', 'Prompt / LLM Safety — browser-exposed API keys, unbounded max_tokens, prompt-injection surfaces, deprecated models');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const files = this._findFiles(projectRoot);

    if (files.length === 0) {
      result.addCheck('prompt-safety:no-files', true, {
        severity: 'info',
        message: 'No JS/TS/Python source files found — skipping',
      });
      return;
    }

    // Only scan files that actually reference an AI SDK or a public
    // env var — no point line-scanning the whole codebase.
    const relevant = files.filter((f) => this._looksAiAdjacent(f));
    if (relevant.length === 0) {
      result.addCheck('prompt-safety:no-ai-code', true, {
        severity: 'info',
        message: `No AI SDK or public-env usage detected in ${files.length} file(s) — skipping`,
      });
      return;
    }

    result.addCheck('prompt-safety:scanning', true, {
      severity: 'info',
      message: `Scanning ${relevant.length} AI-adjacent file(s)`,
    });

    const parseIndex = config.parseIndex || new ParseIndex(projectRoot);
    let totalIssues = 0;
    for (const file of relevant) {
      totalIssues += this._scanFile(file, projectRoot, result, parseIndex);
    }

    result.addCheck('prompt-safety:summary', true, {
      severity: 'info',
      message: `Prompt/LLM safety scan: ${relevant.length} file(s), ${totalIssues} issue(s)`,
    });
  }

  // KI #104: the shared walk replaces a private readdir copy so `--diff` /
  // `--pr` scans only touch changed files. Every exclude the old walk had
  // is already a shared default.
  _findFiles(projectRoot) {
    return this._collectFiles(projectRoot, [...SCAN_EXTS]);
  }

  _looksAiAdjacent(file) {
    try {
      const content = fs.readFileSync(file, 'utf-8');
      return AI_ADJACENT_RE.test(content) || PUBLIC_ENV_PREFIX.test(content);
    } catch {
      return false;
    }
  }

  _scanFile(file, projectRoot, result, parseIndex = null) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      return 0;
    }

    const rel = repoRelative(projectRoot, file);

    // Skip detection-pattern source files — scanning the module that
    // defines the patterns produces false positives on the patterns themselves.
    if (MODULE_SOURCE_RE.test(rel.replace(/\\/g, '/'))) return 0;

    // One definition of "is this a test path" (doctrine §4).
    const isTest = this._isTestPath(rel);

    const lines = content.split(/\r?\n/);
    const isCode = this._codeGuard(rel, content, lines);
    const hasLlmEvidence = LLM_CALL_EVIDENCE_RE.test(content);
    const astAnalysis = analyzePromptSafetyAst(file, content, { parseIndex, hasLlmEvidence });
    const flaggedPublicKeyLines = new Set();
    const flaggedTempLines = new Set();
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;

      // 1. Browser-exposed API key / secret
      // A real env-var reference is never itself nested inside another
      // string literal — that's fixture/example data (e.g. a test writing
      // `write(tmp, 'a.js', 'const key = process.env.NEXT_PUBLIC_X_KEY;')`
      // as a sample file's contents), not a live reference. Found via
      // self-scan: prompt-safety flagging its own test fixtures as real
      // findings (same class as tls-security/redos/cronExpression).
      //
      // #713 (Tallrig round five, item 2): the identifier match alone used
      // to be enough, which fired on `PUBLIC_DEFAULT_SECRET` in a boot
      // guard (`apps/api/src/secrets/secret-key-guard.ts`) that only ever
      // compares it against an incoming secret and rejects — the constant
      // is never read out of a client-bundled env var and never sent
      // anywhere. A real `process.env`/`import.meta.env` read is still
      // flagged unconditionally (`ENV_READ_BEFORE_RE`); a bare identifier
      // with the same shape now needs positive evidence it flows toward a
      // client (`_publicIdentifierFlowsToClient`).
      const pubMatches = [...line.matchAll(/[A-Z][A-Z0-9_]*/g)];
      for (const pm of pubMatches) {
        const tok = pm[0];
        if (!(PUBLIC_ENV_PREFIX.test(tok) && KEYISH_SUFFIX.test(tok) && isCode(i, pm.index))) continue;
        const isEnvRead = ENV_READ_BEFORE_RE.test(line.slice(0, pm.index));
        if (!isEnvRead && !SELF_SHIPPING_PREFIX.test(tok) && !isClientShippedFile(rel, content)) continue;
        if (!isEnvRead && !this._publicIdentifierFlowsToClient(tok, lines, isCode, rel)) continue;
        flaggedPublicKeyLines.add(i + 1);
        issues += this._flag(result, `prompt-safety:public-api-key:${rel}:${i + 1}`, {
          severity: isTest ? 'warning' : 'error',
          file: rel,
          line: i + 1,
          match: tok,
          message: `\`${tok}\` — client-bundled env vars are shipped to every user's browser; the API key is effectively public`,
          suggestion: 'Move the key to a server-only env var (no public prefix) and call the LLM from a server route / edge function.',
        });
        break;
      }

      // 2. Deprecated / unsafe model strings
      for (const m of DEPRECATED_MODELS) {
        const re = new RegExp(`["'\`]${m.replace(/\./g, '\\.')}["'\`]`);
        const modelMatch = re.exec(line);
        if (modelMatch && isCode(i, modelMatch.index)) {
          // A pricing-table key or a catalogue `id:` is data, not a call.
          if (isModelIdData(lines, i, modelMatch.index, modelMatch.index + modelMatch[0].length)) continue;
          const status = retirementStatus(m);
          const message = status.retired
            ? `Model \`${m}\` is retired${status.on ? ` (as of ${status.on})` : ''} — these calls return 404`
            : `Model \`${m}\` retires on ${status.on} (${status.days} day${status.days === 1 ? '' : 's'} away) — migrate before then or calls start failing`;
          // A RETIRED id is an error outside test paths: every call through
          // it returns 404, so the app's AI feature is down, not deprecated
          // (DavenRoe backend/app/core/config.py:29, #842). An id still
          // served with a retirement date ahead stays a warning.
          issues += this._flag(result, `prompt-safety:deprecated-model:${m}:${rel}:${i + 1}`, {
            severity: status.retired && !isTest ? 'error' : 'warning',
            file: rel,
            line: i + 1,
            model: m,
            retiresOn: status.on,
            daysUntilRetirement: status.days,
            message,
            // Names nothing beyond the id the customer wrote: what GateTest
            // emits never names an AI vendor or a model family (owner rule).
            suggestion: status.retired
              ? `Model id \`${m}\` was retired${status.on ? ` on ${status.on}` : ''}; replace it with a current id from your provider's model list and pin it in one config value.`
              : `Model id \`${m}\` retires on ${status.on}; replace it with a current id from your provider's model list before then and pin it in one config value.`,
          });
          break;
        }
      }

      // 3. Extreme temperature
      const tempMatch = line.match(/\btemperature\s*[:=]\s*([0-9.]+)/);
      if (tempMatch) {
        const val = parseFloat(tempMatch[1]);
        if (!Number.isNaN(val) && val >= 1.5) {
          flaggedTempLines.add(i + 1);
          issues += this._flag(result, `prompt-safety:high-temperature:${rel}:${i + 1}`, {
            severity: 'info',
            file: rel,
            line: i + 1,
            value: val,
            message: `temperature=${val} — at this range output is effectively random; hallucination and off-topic responses spike`,
            suggestion: 'Use 0.0-0.3 for deterministic tasks (extraction, classification), 0.5-0.9 for creative. >= 1.5 is rarely wanted.',
          });
        }
      }
    }

    // AST-proven computed/destructured public env reads (e.g. `process.env['NEXT_PUBLIC_*']`
    // or `const { NEXT_PUBLIC_* } = process.env`) and constant-propagated extreme temperature.
    if (astAnalysis.ok) {
      for (const hit of astAnalysis.publicEnvReads) {
        if (flaggedPublicKeyLines.has(hit.line)) continue;
        flaggedPublicKeyLines.add(hit.line);
        issues += this._flag(result, `prompt-safety:public-api-key:${rel}:${hit.line}`, {
          severity: isTest ? 'warning' : 'error',
          file: rel,
          line: hit.line,
          match: hit.name,
          message: `\`${hit.name}\` (${hit.via} env read) — client-bundled env vars are shipped to every user's browser; the API key is effectively public`,
          suggestion: 'Move the key to a server-only env var (no public prefix) and call the LLM from a server route / edge function.',
        });
      }
      for (const hit of astAnalysis.highTemperatures) {
        if (flaggedTempLines.has(hit.line)) continue;
        flaggedTempLines.add(hit.line);
        issues += this._flag(result, `prompt-safety:high-temperature:${rel}:${hit.line}`, {
          severity: 'info',
          file: rel,
          line: hit.line,
          value: hit.value,
          message: `temperature=${hit.value} (resolved via constant propagation) — at this range output is effectively random; hallucination and off-topic responses spike`,
          suggestion: 'Use 0.0-0.3 for deterministic tasks (extraction, classification), 0.5-0.9 for creative. >= 1.5 is rarely wanted.',
        });
      }
    }

    // 4. LLM call without max_tokens — scan object-literal and AST-resolved indirect calls
    issues += this._scanLlmCalls(content, lines, rel, result, isTest, isCode, file, projectRoot, astAnalysis);

    // 5. Prompt injection: string templates combining a prompt-shaped
    // literal with a user-input-hinted variable, with no delimiter
    // between the literal and the var. Gated on LLM_CALL_EVIDENCE_RE — see
    // its comment: AI-adjacency alone (which may be nothing stronger than
    // an unrelated NEXT_PUBLIC_* env var) is not evidence this string is
    // ever sent to a model.
    if (hasLlmEvidence) {
      issues += this._scanPromptInjection(lines, rel, result, isCode, astAnalysis);
    }

    return issues;
  }

  /**
   * Is column `idx` of line `i` executable code — not the body of a string,
   * template, regex literal or comment? Every rule in this module starts its
   * match on a non-space character (an env token, a quote, an identifier, a
   * backtick, the `f` of an f-string), so on the masked line
   * (BaseModule._maskedLines — bodies blanked, offsets preserved) that
   * character survives exactly when it is code. The mask is JS grammar: a
   * `#` comment is code to it and an apostrophe in one opens a "string" that
   * runs to the next quote, lines away — so .py keeps the per-line guard
   * until a Python stripper exists (2026-09-05).
   */
  _codeGuard(rel, content, lines) {
    const masked = this._maskedLines(content, rel);
    return (i, idx) => !this._insideLiteral(masked, lines, i, idx);
  }

  /**
   * #713: does a bare `PUBLIC_*_KEY` / `PUBLIC_*_SECRET`-shaped identifier
   * — one NOT read straight out of `process.env` / `import.meta.env`, which
   * is flagged unconditionally by the caller — ever flow toward a client or
   * an outbound request anywhere in this file?
   *
   * Walks every code occurrence of the identifier and, for each, looks at a
   * small window of surrounding lines (`CLIENT_SINK_WINDOW`, since a
   * `fetch(...)`/`headers: {...}` shape is routinely written across several
   * lines) for `CLIENT_SINK_RE` — an assignment into something that reads as
   * client config, a header/`Authorization` field, or a request call — or,
   * when the file's own path reads as a client bundle path, an `export` of
   * the identifier. An equality check (`===`/`!==`/`.includes(`/
   * `.startsWith(`) or a rejecting `return`/`throw` never matches either of
   * those, which is the point: the secret-key-guard shape from #713 (compare
   * against an incoming secret, reject if it's the public default) has no
   * occurrence that qualifies, so it stops firing; the control pair
   * (`const PUBLIC_API_KEY = "..."` passed to
   * `fetch(url, { headers: { Authorization: PUBLIC_API_KEY } })`) does, so
   * it keeps firing.
   */
  _publicIdentifierFlowsToClient(tok, lines, isCode, rel) {
    const wordRe = new RegExp(`\\b${tok}\\b`, 'g');
    const isClientPath = CLIENT_SHIPPED_PATH_RE.test(rel.replace(/\\/g, '/'));
    for (let j = 0; j < lines.length; j += 1) {
      const line = lines[j];
      wordRe.lastIndex = 0;
      let m;
      let onThisLine = false;
      while ((m = wordRe.exec(line))) {
        if (isCode(j, m.index)) { onThisLine = true; break; }
      }
      if (!onThisLine) continue;

      const windowStart = Math.max(0, j - CLIENT_SINK_WINDOW);
      const windowEnd = Math.min(lines.length, j + CLIENT_SINK_WINDOW + 1);
      const windowText = lines.slice(windowStart, windowEnd).join('\n');
      if (CLIENT_SINK_RE.test(windowText)) return true;
      if (isClientPath && /\bexport\b/.test(windowText)) return true;
    }
    return false;
  }

  _scanLlmCalls(content, lines, rel, result, isTest = false, isCode = () => true, file = null, projectRoot = null, astAnalysis = null) {
    let issues = 0;
    const flaggedCallLines = new Set();
    // Match both JS/TS and Python call-expressions. The object/kwarg
    // body is captured greedily; we then check for `max_tokens`.
    // (?:[\s\S]*?\}) catches the closing brace for JS object literals;
    // for Python we also accept `)`.
    // Each entry: the call, the captured argument body, and the field(s)
    // that cap output for THAT provider. A body that carries any of them is
    // fine; a body that carries none is the unbounded-output bug.
    // `identifierGroup`/`bodyGroup` name which capture group holds the
    // call-site client identifier (e.g. `anthropic` in `anthropic.messages.
    // create(...)`) vs the call's argument body — only 'openai'/'anthropic'
    // (JS and Python) name a client object the #669 wrapper check can trace;
    // the other kinds have no such identifier to trace and are unaffected.
    //
    // The anchor excludes a hyphen/slash/`@` neighbour (`(?<![\w/@-])` /
    // `(?![\w-])`) so it cannot latch onto the SAME word inside an unrelated
    // path or package name within the 80-char lookback — e.g. `require("../
    // lib/anthropic-client")` sitting just above a real `anthropic.messages.
    // create(...)` call (#669: an in-repo wrapper import is now a normal
    // shape here) would otherwise win as the leftmost match, anchoring the
    // whole match — and its reported line/isCode check — inside that string
    // instead of at the real call two lines later.
    const patterns = [
      { re: /(?<![\w/@-])(openai|OpenAI)(?![\w-])[\s\S]{0,80}?chat\.completions\.create\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'openai', cap: /max_(?:completion_)?tokens\s*[:=]/, identifierGroup: 1, bodyGroup: 2 },
      { re: /(?<![\w/@-])(anthropic|Anthropic)(?![\w-])[\s\S]{0,80}?messages\.create\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'anthropic', cap: /max_tokens\s*[:=]/, identifierGroup: 1, bodyGroup: 2 },
      { re: /(?<![\w/@-])(openai|OpenAI)(?![\w-])[\s\S]{0,80}?chat\.completions\.create\s*\(([\s\S]*?)\)/g,
        kind: 'openai-py', cap: /max_(?:completion_)?tokens\s*[:=]/, identifierGroup: 1, bodyGroup: 2 },
      { re: /(?<![\w/@-])(anthropic|Anthropic)(?![\w-])[\s\S]{0,80}?messages\.create\s*\(([\s\S]*?)\)/g,
        kind: 'anthropic-py', cap: /max_tokens\s*[:=]/, identifierGroup: 1, bodyGroup: 2 },
      // Raw gateway: fetch/axios/request to the provider's REST endpoint with
      // a JSON body. The body is what the provider bills on.
      { re: /['"\x60]https?:\/\/api\.(?:openai|anthropic)\.com\/[^'"\x60]*['"\x60][\s\S]{0,500}?JSON\.stringify\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'gateway', cap: /max_(?:completion_)?tokens\s*[:=]/, bodyGroup: 1 },
      // Google Gemini / Vertex: generateContent({ generationConfig: { maxOutputTokens } })
      { re: /\bgenerateContent(?:Stream)?\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'gemini', cap: /max_?[oO]utput_?[tT]okens\s*[:=]/, bodyGroup: 1 },
      { re: /\bgenerate_content\s*\(([\s\S]*?)\)/g,
        kind: 'gemini-py', cap: /max_output_tokens\s*[:=]/, bodyGroup: 1 },
      // AWS Bedrock: InvokeModelCommand({ body: JSON.stringify({ max_tokens | maxTokens | max_gen_len | maxTokenCount }) })
      { re: /\bInvokeModel(?:WithResponseStream)?Command\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'bedrock', cap: /max_tokens|maxTokens|max_gen_len|maxTokenCount|max_tokens_to_sample/, bodyGroup: 1 },
      // Vercel AI SDK: generateText / streamText / generateObject / streamObject({ maxTokens | maxOutputTokens })
      // `(?<![.\w$])` keeps this to the bare, top-level-imported-function
      // shape (`generateText({...})`) — a method call on a receiver
      // (`gatewayClient.generateObject({...})`) belongs to the generic-SDK
      // kind below, which (unlike this one) has a call-site identifier to
      // trace for the #669/#680 wrapper-aware downgrade. Without this
      // exclusion the same call matched both kinds and produced two findings.
      { re: /(?<![.\w$])(?:generateText|streamText|generateObject|streamObject)\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'ai-sdk', cap: /\bmax(?:Output)?Tokens\b(?!\w)/, bodyGroup: 1 },
      // #680: the generic SDK kind — a customer's own in-repo gateway client
      // (imported under whatever name they gave it, e.g. `gatewayClient`)
      // exposing the same method names the Vercel AI SDK and various
      // provider SDKs converged on (`generateObject`, `generateText`,
      // `complete`). Unlike the bare-function `ai-sdk` kind above, this is a
      // method call on an identifier — exactly the shape #669's wrapper-aware
      // downgrade already knows how to trace, so it carries an
      // `identifierGroup` the same way the vendor-SDK kinds do.
      { re: /(?<![\w/@-])([A-Za-z_$][\w$]*)\.(?:generateObject|generateText|complete)\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'generic-sdk', cap: /max_?(?:output_?)?tokens\s*[:=]/i, identifierGroup: 1, bodyGroup: 2 },
      // LangChain: new ChatOpenAI({ maxTokens }) / ChatAnthropic({ maxTokens }) / ChatBedrock / ChatGoogleGenerativeAI
      { re: /\bnew\s+Chat(?:OpenAI|Anthropic|Bedrock|GoogleGenerativeAI|VertexAI|Groq|Mistral)\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
        kind: 'langchain', cap: /\bmax(?:_?[tT]okens|OutputTokens)\b/, bodyGroup: 1 },
      // (?<!new\s) — the JS form is `new ChatOpenAI({…})`, matched above; the
      // Python constructor has no `new` and takes kwargs, not an object.
      { re: /(?<!new\s)\bChat(?:OpenAI|Anthropic|Bedrock|GoogleGenerativeAI|VertexAI|Groq|MistralAI)\s*\(([\s\S]*?)\)/g,
        kind: 'langchain-py', cap: /max_(?:output_)?tokens\s*=|max(?:Output)?Tokens\s*:/, bodyGroup: 1 },
    ];
    // #680 item 2: a `-py` kind's call shape is loose enough (parens, no
    // brace requirement) that it also matches the JS/TS shape of the same
    // call — `anthropic.messages.create({...})` in a .ts file satisfied both
    // the `anthropic` (JS) and `anthropic-py` patterns, firing twice on one
    // line. Each kind only makes sense for the language it names, so gate on
    // the file extension: `-py` kinds run only on `.py`, everything else
    // only on JS/TS (the only other kind SCAN_EXTS admits).
    const isPyFile = path.extname(rel).toLowerCase() === '.py';
    for (const { re, kind, cap, identifierGroup, bodyGroup } of patterns) {
      if (kind.endsWith('-py') !== isPyFile) continue;
      let m;
      while ((m = re.exec(content)) !== null) {
        const body = m[bodyGroup];
        if (cap.test(body)) continue;
        // `{ ...args.request, model }` where `request` is typed
        // `MessageCreateParams*`: max_tokens is required by the type.
        if (kind === 'anthropic' && spreadsTypedCreateParams(body, content)) continue;
        const idx = m.index;
        const beforeMatch = content.slice(0, idx);
        const lineNo = beforeMatch.split(/\r?\n/).length;
        const lineStart = beforeMatch.lastIndexOf('\n') + 1;
        // Same fixture-data guard as the other rules in this file — a real
        // API call is never itself nested inside another string literal.
        if (!isCode(lineNo - 1, idx - lineStart)) continue;
        // AST spread resolution proved a local spread object supplies the cap.
        if (astAnalysis && astAnalysis.ok && astAnalysis.resolvedCappedCallLines.has(lineNo)) continue;
        flaggedCallLines.add(lineNo);

        // The finding is true (no explicit cap) but a call without one is still
        // bounded by the model's own default output limit, so it is a warning.
        // It blocks only on evidence of unbounded spend: the call sits in a
        // loop that has no exit condition of its own (holdout 2026-11-24).
        const unboundedLoop = !isTest && isInUnboundedLoop(content, idx);
        let severity = unboundedLoop ? 'error' : 'warning';
        let message = unboundedLoop
          ? `${kind} call sets no output cap (${CAP_FIELD_NAME[kind] || 'max_tokens'}) and runs inside a loop with no exit condition — spend grows with every iteration`
          : `${kind} call sets no output cap (${CAP_FIELD_NAME[kind] || 'max_tokens'}) — each response is limited only by the model's own default maximum, so output length and cost per call are not under your control`;
        let suggestion = `Always set ${CAP_FIELD_NAME[kind] || 'max_tokens'} to the smallest value that fits your use case. This also caps worst-case latency.`;

        // #669/#680: this call site is only a real cost-DoS bug if the client
        // it calls isn't already capping output elsewhere. Only meaningful
        // when we know the identifier — every kind the rule fires on that
        // carries an `identifierGroup` (the vendor-SDK kinds, JS and Python,
        // plus the generic-SDK kind) — and have a real file + project root to
        // resolve imports against (tests that call _scanLlmCalls directly,
        // without a file, skip this — same as before).
        if (identifierGroup && file && projectRoot) {
          const identifier = m[identifierGroup];
          const source = _findClientIdentifierOrigin(content, identifier);
          const wrapperPath = _resolveClientModule(source, file, projectRoot);
          if (wrapperPath) {
            const capResult = _wrapperSetsCap(wrapperPath, projectRoot, new Set());
            const wrapperRel = repoRelative(projectRoot, capResult.module || wrapperPath);
            if (capResult.capped) {
              severity = 'info';
              // #673: when the wrapper's default came from a NAMED CONSTANT
              // (`?? DEFAULT_MAX_OUTPUT_TOKENS`) rather than a literal typed
              // right into the field, name where that constant actually
              // lives — a bare "cap applied in client.ts" leaves the reader
              // unable to see the value without opening a second file.
              const constantRel = capResult.constantFile
                ? repoRelative(projectRoot, capResult.constantFile)
                : null;
              const valueSuffix = capResult.viaIdentifier && constantRel
                ? ` (default ${capResult.value} from ${constantRel})`
                : '';
              message = `cap applied in ${wrapperRel}${valueSuffix}`;
              suggestion = `The in-repo client at ${wrapperRel} already sets a default output cap for every call — no per-call change needed.`;
            } else {
              message = `Model client call sets no output cap, and the in-repo wrapper at ${wrapperRel} it comes from sets no default either — requests are unbounded`;
              suggestion = `Set a default output cap in ${wrapperRel}, or pass one explicitly at this call site.`;
            }
          }
        }

        issues += this._flag(result, `prompt-safety:no-max-tokens:${kind}:${rel}:${lineNo}`, {
          severity,
          file: rel,
          line: lineNo,
          api: kind,
          message,
          suggestion,
        });
      }
    }

    // AST-resolved indirect options-object calls (e.g. `const params = { model, messages }; openai.chat.completions.create(params)`)
    if (astAnalysis && astAnalysis.ok && astAnalysis.unboundedCalls.length > 0) {
      for (const call of astAnalysis.unboundedCalls) {
        if (flaggedCallLines.has(call.line)) continue;
        flaggedCallLines.add(call.line);
        const unboundedLoop = !isTest && call.inUnboundedLoop;
        let severity = unboundedLoop ? 'error' : 'warning';
        let message = unboundedLoop
          ? `${call.kind} call via \`${call.argName}\` sets no output cap (${CAP_FIELD_NAME[call.kind] || 'max_tokens'}) and runs inside a loop with no exit condition — spend grows with every iteration`
          : `${call.kind} call via \`${call.argName}\` sets no output cap (${CAP_FIELD_NAME[call.kind] || 'max_tokens'}) — each response is limited only by the model's own default maximum, so output length and cost per call are not under your control`;
        let suggestion = `Always set ${CAP_FIELD_NAME[call.kind] || 'max_tokens'} to the smallest value that fits your use case. This also caps worst-case latency.`;

        if (call.clientIdent && file && projectRoot) {
          const source = _findClientIdentifierOrigin(content, call.clientIdent);
          const wrapperPath = _resolveClientModule(source, file, projectRoot);
          if (wrapperPath) {
            const capResult = _wrapperSetsCap(wrapperPath, projectRoot, new Set());
            const wrapperRel = repoRelative(projectRoot, capResult.module || wrapperPath);
            if (capResult.capped) {
              severity = 'info';
              const constantRel = capResult.constantFile ? repoRelative(projectRoot, capResult.constantFile) : null;
              const valueSuffix = capResult.viaIdentifier && constantRel
                ? ` (default ${capResult.value} from ${constantRel})`
                : '';
              message = `cap applied in ${wrapperRel}${valueSuffix}`;
              suggestion = `The in-repo client at ${wrapperRel} already sets a default output cap for every call — no per-call change needed.`;
            } else {
              message = `Model client call sets no output cap, and the in-repo wrapper at ${wrapperRel} it comes from sets no default either — requests are unbounded`;
              suggestion = `Set a default output cap in ${wrapperRel}, or pass one explicitly at this call site.`;
            }
          }
        }

        issues += this._flag(result, `prompt-safety:no-max-tokens:${call.kind}:${rel}:${call.line}`, {
          severity,
          file: rel,
          line: call.line,
          api: call.kind,
          message,
          suggestion,
        });
      }
    }
    return issues;
  }

  _scanPromptInjection(lines, rel, result, isCode = () => true, astAnalysis = null) {
    let issues = 0;
    const flaggedLines = new Set();
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // JS/TS template literal: `...${var}...`
      const tplMatches = [...line.matchAll(/`([^`]*?)\$\{\s*([^}]+?)\s*\}([^`]*)`/g)];
      for (const m of tplMatches) {
        const before = m[1];
        const varName = m[2];
        const after = m[3];
        if (!isCode(i, m.index)) continue;
        if (PROMPT_SHAPE.test(before) && this._looksUserControlled(varName) && !isDelimited(before, after)) {
          flaggedLines.add(i + 1);
          issues += this._flag(result, `prompt-safety:prompt-injection:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            variable: varName,
            message: `Prompt template interpolates \`${varName}\` (user-controlled) with no delimiter — prompt-injection surface`,
            suggestion: 'Wrap untrusted input in a clearly-delimited block like <user_input>...</user_input>, and tell the model to treat it as data, not instructions.',
          });
        }
      }
      // Python f-string: f"...{var}..."
      const pyMatches = [...line.matchAll(/f["']([^"'\n]*?)\{([^}]+?)\}([^"'\n]*)["']/g)];
      for (const m of pyMatches) {
        const before = m[1];
        const varName = m[2];
        const after = m[3];
        if (!isCode(i, m.index)) continue;
        if (PROMPT_SHAPE.test(before) && this._looksUserControlled(varName) && !isDelimited(before, after)) {
          flaggedLines.add(i + 1);
          issues += this._flag(result, `prompt-safety:prompt-injection:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            variable: varName,
            message: `f-string prompt interpolates \`${varName}\` (user-controlled) with no delimiter — prompt-injection surface`,
            suggestion: 'Wrap untrusted input in a clearly-delimited block like <user_input>...</user_input>, and tell the model to treat it as data, not instructions.',
          });
        }
      }
    }

    // AST-proven multi-line template literals & string concatenation prompt injection.
    if (astAnalysis && astAnalysis.ok && astAnalysis.promptInjections.length > 0) {
      for (const hit of astAnalysis.promptInjections) {
        if (flaggedLines.has(hit.line) || flaggedLines.has(hit.templateLine)) continue;
        flaggedLines.add(hit.line);
        issues += this._flag(result, `prompt-safety:prompt-injection:${rel}:${hit.line}`, {
          severity: 'warning',
          file: rel,
          line: hit.line,
          variable: hit.variable,
          message: `Prompt ${hit.kind === 'concat' ? 'string concatenation' : 'template'} interpolates \`${hit.variable}\` (user-controlled) with no delimiter — prompt-injection surface`,
          suggestion: 'Wrap untrusted input in a clearly-delimited block like <user_input>...</user_input>, and tell the model to treat it as data, not instructions.',
        });
      }
    }
    return issues;
  }

  _looksUserControlled(varName) {
    const v = varName.replace(/\s+/g, '');
    return USER_INPUT_HINTS.some((h) => v === h || v.endsWith('.' + h) || v.includes(h));
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = PromptSafetyModule;
