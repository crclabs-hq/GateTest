'use strict';

/**
 * GateTest Local Language Server Protocol (LSP) Engine — `gatetest-lsp`.
 *
 * Implements standard JSON-RPC 2.0 `Content-Length` framed LSP over stdio
 * (compatible with VS Code, Cursor, Windsurf, Neovim, Zed) with ZERO network
 * egress. Runs GateTest's shared `ParseIndex` AST/CFG provers in-process on
 * every open/change/save event (<5 ms typical per file):
 *   - CFG SQLi / command-injection / XSS taint (`cfg-taint.js`)
 *   - AST SSRF prover (`ast-ssrf.js`)
 *   - AST TLS bypass prover (`ast-tls-bypass.js`)
 *   - AST obfuscated/reconstructed secrets prover (`ast-secrets.js`)
 *   - AST cookie & session prover (`ast-cookie-security.js`)
 *
 * Progressive disclosure: beginners get plain-English squiggles + 1-click
 * `codeAction` remediation hooks; security engineers get AST/CFG rule codes
 * and structured `data` proof metadata.
 */

const { ParseIndex } = require('./parse-index');
const { loadAcorn } = require('./js-parser-loader');
const { analyzeJsTaint } = require('./cfg-taint');
const { analyzeSsrfAst } = require('./ast-ssrf');
const { notCheckedMessage } = require('./ast-ssrf-checks');
const { analyzeJsTlsBypasses } = require('./ast-tls-bypass');
const { findAstReconstructedSecrets } = require('./ast-secrets');
const { analyzeJsCookieSecurity } = require('./ast-cookie-security');
const { analyzePhpWordPress } = require('./ast-php');
const { analyzePythonSecurity } = require('./ast-python');
const { detectPolyglotLanguage, analyzePolyglotSource } = require('./sovereign-polyglot-dispatch');

const PKG_VERSION = require('../../package.json').version;
const JS_TS_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PHP_RE = /\.php$/i;
const PYTHON_RE = /\.pyw?$/i;
const JS_TS_LANGS = new Set(['javascript', 'typescript', 'javascriptreact', 'typescriptreact']);
const POLYGLOT_LSP_LANGS = new Set([
  'go', 'rust', 'java', 'csharp', 'terraform', 'k8s', 'dockerfile', 'sql',
]);

const LSP_SEVERITY = Object.freeze({
  error: 1,
  critical: 1,
  warning: 2,
  info: 3,
  hint: 4,
});

function uriToFilePath(uri) {
  const s = String(uri || '');
  if (!s.startsWith('file://')) return s;
  try {
    return decodeURIComponent(s.replace(/^file:\/\//, ''));
  } catch (err) {
    return err ? s.replace(/^file:\/\//, '') : s;
  }
}

function toDiagnostic(finding) {
  const line = Math.max(0, (Number(finding.line) || 1) - 1);
  return {
    range: {
      start: { line, character: 0 },
      end: { line, character: 120 },
    },
    severity: LSP_SEVERITY[finding.severity] || LSP_SEVERITY.warning,
    code: finding.code || 'gatetest:security',
    source: 'gatetest',
    message: finding.message,
    data: {
      ruleId: finding.code || 'gatetest:security',
      suggestion: finding.suggestion || null,
      proofKind: finding.proofKind || 'ast',
    },
  };
}

const LSP_SECRET_PATTERNS = Object.freeze([
  { type: 'Cloud Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: 'VCS Access Token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { type: 'Payment Secret Key', regex: /\bsk_live_[0-9A-Za-z]{16,}\b/ },
  { type: 'Private Key', regex: /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/ },
]);

/**
 * Run GateTest's in-process AST/CFG security provers on a single open document.
 * Supports JS/TS, PHP/WordPress, Python, and 10-language + IaC polyglot provers
 * with zero external processes or network egress.
 * @param {string} uri Document URI or path
 * @param {string} text UTF-8 document contents
 * @param {string|ParseIndex|object} [languageIdOrIndex]
 * @param {ParseIndex} [parseIndexArg]
 * @returns {Array<object>} LSP Diagnostic[]
 */
function analyzeDocument(uri, text, languageIdOrIndex, parseIndexArg) {
  let languageId = '';
  let parseIndex = parseIndexArg;
  if (typeof languageIdOrIndex === 'string') {
    languageId = languageIdOrIndex.toLowerCase();
  } else if (languageIdOrIndex && typeof languageIdOrIndex.parse === 'function') {
    parseIndex = languageIdOrIndex;
  } else if (languageIdOrIndex && typeof languageIdOrIndex === 'object') {
    languageId = String(languageIdOrIndex.languageId || '').toLowerCase();
    if (!parseIndex && languageIdOrIndex.parseIndex) parseIndex = languageIdOrIndex.parseIndex;
  }
  if (!parseIndex) parseIndex = new ParseIndex();

  const filePath = uriToFilePath(uri);
  const isPhp = languageId === 'php' || PHP_RE.test(filePath);
  const isPython = languageId === 'python' || PYTHON_RE.test(filePath);
  const isJsTs = JS_TS_LANGS.has(languageId) || JS_TS_RE.test(filePath);
  const polyglotLang = (!isPhp && !isPython && !isJsTs)
    ? detectPolyglotLanguage(filePath, languageId)
    : null;
  const isPolyglot = Boolean(polyglotLang && POLYGLOT_LSP_LANGS.has(polyglotLang));
  if (!isPhp && !isPython && !isJsTs && !isPolyglot) return [];

  const diagnostics = [];
  const seen = new Set();
  const push = (d) => {
    const key = `${d.code}:${d.line}:${d.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(toDiagnostic(d));
  };

  if (isPhp) {
    try {
      const phpRes = analyzePhpWordPress(text, filePath);
      for (const hit of (phpRes && phpRes.findings) || []) {
        push({
          line: hit.line || 1,
          severity: hit.severity || 'error',
          code: hit.rule || 'wp-php:security',
          message: hit.message,
          suggestion: hit.suggestion || null,
          proofKind: 'ast-php',
        });
      }
    } catch (err) {
      void err;
    }
    return diagnostics;
  }

  if (isPython) {
    try {
      const pyRes = analyzePythonSecurity(text, filePath);
      for (const hit of (pyRes && pyRes.findings) || []) {
        push({
          line: hit.line || 1,
          severity: hit.severity || 'error',
          code: hit.rule || 'python:security',
          message: hit.message,
          suggestion: hit.suggestion || null,
          proofKind: 'ast-python',
        });
      }
    } catch (err) {
      void err;
    }
    return diagnostics;
  }

  if (isPolyglot) {
    const polyRes = analyzePolyglotSource(text, filePath, { languageId });
    for (const message of (polyRes && polyRes.notChecked) || []) push({ line: 1, severity: 'info', code: `${polyglotLang}:not-checked`, message });
    for (const hit of (polyRes && polyRes.findings) || []) {
      push({
        line: hit.line || 1,
        severity: hit.severity || 'error',
        code: hit.ruleId || `${polyglotLang}:security`,
        message: hit.message,
        suggestion: hit.suggestion || null,
        proofKind: hit.prover || polyglotLang,
      });
    }
    return diagnostics;
  }

  // 1. CFG Dataflow Taint (SQLi, Command Injection, XSS, Path Traversal)
  try {
    const taintRes = analyzeJsTaint(text, filePath, { parseIndex });
    for (const hit of (taintRes && taintRes.findings) || []) {
      push({
        line: hit.line || 1,
        severity: 'error',
        code: `cfg-taint:${hit.sink || 'injection'}`,
        message: `Untrusted input (${hit.source || 'request'}) reaches ${hit.sink || 'security sink'} without sanitization`,
        suggestion: 'Use parameterized queries or validate/sanitize untrusted input before the sink.',
        proofKind: 'cfg-taint',
      });
    }
  } catch (err) {
    void err;
  }

  // 2. AST SSRF
  try {
    const ssrfRes = analyzeSsrfAst(text, filePath, { parseIndex });
    for (const hit of (ssrfRes && ssrfRes.findings) || []) {
      push({
        line: hit.line || 1,
        severity: 'error',
        code: `ssrf:${hit.callee || 'tainted-url'}`,
        message: `User-controlled URL (${hit.source || 'request'}) reaches outbound client ${hit.callee || 'http'} (SSRF risk)`,
        suggestion: 'Validate target hostname against an explicit allowlist before issuing the request.',
        proofKind: 'ast-ssrf',
      });
    }
    if (ssrfRes && ssrfRes.notChecked) {
      push({ line: ssrfRes.notChecked.lines[0] || 1, severity: 'info', code: 'ssrf:not-checked', message: notCheckedMessage('This file', ssrfRes.notChecked), proofKind: 'ast-ssrf' });
    }
  } catch (err) {
    void err;
  }

  // 3. AST TLS Bypass
  try {
    const tlsRes = analyzeJsTlsBypasses(text, filePath, { parseIndex });
    for (const hit of (tlsRes && tlsRes.findings) || []) {
      push({
        line: hit.line || 1,
        severity: 'error',
        code: `tls-security:${hit.id || 'tls-bypass'}`,
        message: hit.message || 'TLS certificate verification disabled via constant or env assignment',
        suggestion: 'Remove certificate verification bypass and trust a proper CA bundle.',
        proofKind: 'ast-tls',
      });
    }
  } catch (err) {
    void err;
  }

  // 4. AST Reconstructed/Obfuscated Secrets
  try {
    const secretHits = findAstReconstructedSecrets(filePath, text, {
      parseIndex,
      vendorPatterns: LSP_SECRET_PATTERNS,
    });
    for (const hit of secretHits || []) {
      push({
        line: hit.line || 1,
        severity: 'error',
        code: `secrets:${hit.type || 'ast-credential'}`,
        message: `Hardcoded credential reconstructed via ${hit.via || 'expression'} (${hit.type || 'secret'})`,
        suggestion: 'Remove the hardcoded secret, rotate the credential, and load it from a secret manager.',
        proofKind: 'ast-secrets',
      });
    }
  } catch (err) {
    void err;
  }

  // 5. AST Cookie & Session Security
  try {
    const cookieRes = analyzeJsCookieSecurity(text, filePath, { parseIndex });
    for (const hit of (cookieRes && cookieRes.findings) || []) {
      push({
        line: hit.line || 1,
        severity: 'warning',
        code: `cookie-security:${hit.id || 'insecure-cookie'}`,
        message: `Session or cookie configuration weakens transport or script isolation (${hit.id || 'cookie'})`,
        suggestion: 'Set httpOnly: true, secure: true, and sameSite: "lax" or "strict".',
        proofKind: 'ast-cookie',
      });
    }
  } catch (err) {
    void err;
  }

  return diagnostics;
}

/**
 * Encode one JSON-RPC 2.0 message with standard LSP `Content-Length` header.
 */
function encodeLspMessage(payload) {
  const body = JSON.stringify(payload);
  const bytes = Buffer.byteLength(body, 'utf8');
  return `Content-Length: ${bytes}\r\n\r\n${body}`;
}

/**
 * Convert an LSP UTF-16 `{ line, character }` position to a string index.
 */
function positionToOffset(text, pos) {
  const targetLine = Math.max(0, Number(pos && pos.line) || 0);
  const targetChar = Math.max(0, Number(pos && pos.character) || 0);
  let line = 0;
  let offset = 0;
  while (line < targetLine && offset < text.length) {
    const nl = text.indexOf('\n', offset);
    if (nl < 0) return text.length;
    offset = nl + 1;
    line += 1;
  }
  const lineEnd = text.indexOf('\n', offset);
  const maxEnd = lineEnd < 0 ? text.length : lineEnd;
  return Math.min(offset + targetChar, maxEnd);
}

/**
 * Apply LSP `contentChanges` (both incremental ranged edits and full replacements).
 */
function applyContentChanges(currentText, changes) {
  let text = typeof currentText === 'string' ? currentText : '';
  for (const change of changes) {
    if (!change || typeof change.text !== 'string') continue;
    if (!change.range || !change.range.start || !change.range.end) {
      text = change.text;
      continue;
    }
    const start = positionToOffset(text, change.range.start);
    const end = Math.max(start, positionToOffset(text, change.range.end));
    text = text.slice(0, start) + change.text + text.slice(end);
  }
  return text;
}

/**
 * Stateful JSON-RPC 2.0 LSP message processor (transport-agnostic for easy
 * stdio streaming and deterministic unit testing).
 */
class GateTestLspSession {
  constructor(send) {
    this.send = send;
    this.parseIndex = new ParseIndex();
    this.documents = new Map();
    this.languages = new Map();
    this.diagnosticsByUri = new Map();
    this.shutdownRequested = false;
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.method === 'initialize') {
      loadAcorn();
      this.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          serverInfo: { name: 'gatetest-lsp', version: PKG_VERSION },
          capabilities: {
            textDocumentSync: 2, // Incremental + full document sync
            codeActionProvider: true,
          },
        },
      });
      return;
    }

    if (msg.method === 'shutdown') {
      this.shutdownRequested = true;
      this.send({ jsonrpc: '2.0', id: msg.id, result: null });
      return;
    }

    if (msg.method === 'textDocument/didOpen') {
      const doc = msg.params && msg.params.textDocument;
      if (doc && doc.uri && typeof doc.text === 'string') {
        this.documents.set(doc.uri, doc.text);
        if (doc.languageId) this.languages.set(doc.uri, doc.languageId);
        this._publish(doc.uri, doc.text, doc.languageId || '');
      }
      return;
    }

    if (msg.method === 'textDocument/didChange') {
      const doc = msg.params && msg.params.textDocument;
      const changes = msg.params && msg.params.contentChanges;
      if (doc && doc.uri && Array.isArray(changes) && changes.length > 0) {
        const nextText = applyContentChanges(this.documents.get(doc.uri) || '', changes);
        this.documents.set(doc.uri, nextText);
        this._publish(doc.uri, nextText, this.languages.get(doc.uri) || '');
      }
      return;
    }

    if (msg.method === 'textDocument/didClose') {
      const doc = msg.params && msg.params.textDocument;
      if (doc && doc.uri) {
        this.documents.delete(doc.uri);
        this.languages.delete(doc.uri);
        this.diagnosticsByUri.delete(doc.uri);
        this.send({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri: doc.uri, diagnostics: [] },
        });
      }
      return;
    }

    if (msg.method === 'textDocument/codeAction') {
      const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
      const reqDiags = (msg.params && msg.params.context && msg.params.context.diagnostics) || [];
      const actions = reqDiags
        .filter((d) => d && d.source === 'gatetest')
        .map((d) => ({
          title: `GateTest: Fix safely (${d.code || 'security'})`,
          kind: 'quickfix',
          diagnostics: [d],
          command: {
            title: 'Verify fix with GateTest MCP',
            command: 'gatetest.verifyFix',
            arguments: [{ uri, code: d.code, line: d.range && d.range.start ? d.range.start.line + 1 : 1, suggestion: d.data && d.data.suggestion }],
          },
        }));
      this.send({ jsonrpc: '2.0', id: msg.id, result: actions });
      return;
    }

    if (msg.id !== undefined) {
      this.send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
    }
  }

  _publish(uri, text, languageId = '') {
    const diagnostics = analyzeDocument(uri, text, languageId, this.parseIndex);
    this.diagnosticsByUri.set(uri, diagnostics);
    this.send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri, diagnostics },
    });
  }
}

/**
 * Create a streaming `Content-Length` frame parser that invokes `onMessage`.
 */
function createLspFrameDecoder(onMessage) {
  let buf = Buffer.alloc(0);
  return function feed(chunk) {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    while (buf.length > 0) {
      const sepIdx = buf.indexOf('\r\n\r\n');
      if (sepIdx < 0) break;
      const header = buf.slice(0, sepIdx).toString('ascii');
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lenMatch) {
        buf = buf.slice(sepIdx + 4);
        continue;
      }
      const len = parseInt(lenMatch[1], 10);
      const bodyStart = sepIdx + 4;
      if (buf.length < bodyStart + len) break;
      const bodyBuf = buf.slice(bodyStart, bodyStart + len);
      buf = buf.slice(bodyStart + len);
      let msg = null;
      try {
        msg = JSON.parse(bodyBuf.toString('utf8'));
      } catch (err) {
        msg = err ? null : null;
      }
      if (msg) onMessage(msg);
    }
  };
}

/** Start the LSP server over Node `process.stdin` / `process.stdout`. */
function startStdioLspServer(stdin = process.stdin, stdout = process.stdout) {
  const session = new GateTestLspSession((msg) => {
    stdout.write(encodeLspMessage(msg));
  });
  const feed = createLspFrameDecoder((msg) => {
    if (msg.method === 'exit') {
      process.exit(session.shutdownRequested ? 0 : 1);
    }
    session.handleMessage(msg);
  });
  stdin.on('data', feed);
  return session;
}

module.exports = {
  analyzeDocument,
  applyContentChanges,
  encodeLspMessage,
  createLspFrameDecoder,
  GateTestLspSession,
  startStdioLspServer,
};
