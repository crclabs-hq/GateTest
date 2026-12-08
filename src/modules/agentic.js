/**
 * Agentic Exploration Module — the feature no competitor has.
 *
 * An AI agent that reads codebase memory, picks areas to investigate based
 * on what history shows, and finds bugs no fixed ruleset describes.
 *
 * Contrast with aiReview:
 *   - aiReview sends a batch of recently-changed files and asks for issues.
 *   - agentic uses MEMORY to decide WHAT to look at. It's hypothesis-driven.
 *
 * Requires ANTHROPIC_API_KEY. Gracefully skips when not configured.
 *
 * Two-phase flow:
 *   Phase 1 (plan): Claude returns a list of up to 3 "investigations" —
 *                   each is a file path + a specific hypothesis/question.
 *   Phase 2 (execute): For each investigation, send the file + the
 *                      hypothesis and ask Claude to find ONLY issues
 *                      relevant to that hypothesis.
 *
 * This keeps total token cost bounded (1 plan call + up to 3 execute calls)
 * while producing findings that are deeper than any one-shot review.
 *
 * TODO(gluecron): once Gluecron exposes commit-authorship metadata, feed
 * "riskiest authors / hottest files" into the plan prompt.
 */

const BaseModule = require('./base-module');
const { auditAgentConfigs } = require('../core/agent-config-runner');
const { failureDetails } = require('../core/diagnostic');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
// MODEL resolves through engine-models so GATETEST_CHEAP_MODEL reaches
// this call site — it was a hardcoded literal, invisible to the override (KI #78).
const { CHEAP_MODEL } = require('../core/engine-models');
const { callModel, untrusted, scrubError } = require('../core/ai-gateway');

const MODEL = CHEAP_MODEL;
const MAX_INVESTIGATIONS = 3;
const MAX_FILE_SIZE = 40000;
const TIMEOUT_MS = 45000;

class AgenticModule extends BaseModule {
  constructor() {
    super('agentic', 'Agentic Exploration — memory-driven AI investigation');
  }

  async run(result, config) {
    if (config && config.projectRoot && !this._isUrlOnlyScan(config)) {
      auditAgentConfigs(result, config, {
        scanPathFilter: this._scanPathFilter || null,
        emitCleanCheck: false,
        emitNoFilesCheck: false,
      });
    }

    const apiKey = process.env.ANTHROPIC_API_KEY;

    if (!apiKey) {
      result.addCheck('agentic:not-configured', true, {
        severity: 'info',
        notChecked: true,
        message: 'Agentic exploration skipped — set ANTHROPIC_API_KEY to enable',
      });
      return;
    }

    const memory = config._memory;
    if (!memory) {
      result.addCheck('agentic:no-memory', true, {
        severity: 'info',
        notChecked: true,
        message: 'Agentic skipped — memory module must run first',
      });
      return;
    }

    const projectRoot = config.projectRoot;
    const sourceFiles = this._listSourceFiles(projectRoot).slice(0, 50);
    if (sourceFiles.length === 0) {
      result.addCheck('agentic:no-source', true, {
        severity: 'info',
        notApplicable: true,
        message: 'Agentic skipped — no source files found',
      });
      return;
    }

    result.addCheck('agentic:planning', true, {
      severity: 'info',
      message: `Agentic planning investigation across ${sourceFiles.length} file(s)...`,
    });

    const rawFetch = config && (config._fetchImpl || config.fetchImpl);
    const callOpts = {
      fetchImpl: typeof rawFetch === 'function' ? rawFetch : undefined,
      timeoutMs: config && config._timeoutMs,
    };

    let plan;
    try {
      plan = await this._planInvestigations(apiKey, memory, sourceFiles, callOpts);
    } catch (err) {
      result.addCheck('agentic:plan-error', false, {
        severity: 'warning',
        ...failureDetails('Agentic planning could not run.', err),
        suggestion: 'Verify the AI API key and network access.',
      });
      return;
    }

    if (!plan.investigations || plan.investigations.length === 0) {
      result.addCheck('agentic:no-plan', true, {
        severity: 'info',
        message: plan.rationale || 'Agent found no hypotheses worth investigating.',
      });
      return;
    }

    const investigations = plan.investigations.slice(0, MAX_INVESTIGATIONS);
    result.addCheck('agentic:plan', true, {
      severity: 'info',
      message: `Agentic plan: ${investigations.length} investigation(s) — ${investigations.map((i) => i.file).join(', ')}`,
    });

    for (const inv of investigations) {
      await this._executeInvestigation(apiKey, inv, projectRoot, result, callOpts);
    }

    result.addCheck('agentic:complete', true, {
      severity: 'info',
      message: `Agentic exploration complete — ${investigations.length} investigation(s) executed.`,
    });
  }

  _listSourceFiles(projectRoot) {
    const exts = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.rs', '.rb', '.java', '.php'];
    return this._collectFiles(projectRoot, exts)
      .map((f) => repoRelative(projectRoot, f))
      .filter((f) => !f.startsWith('.'));
  }

  async _planInvestigations(apiKey, memory, sourceFiles, callOpts = {}) {
    const fingerprint = memory.fingerprint || {};
    const recurring = memory.recurring || [];
    const scanCount = memory.previous?.scans?.totalScans || 0;

    const promptParts = [
      `You are the GateTest agentic investigator. Your job is to pick up to ${MAX_INVESTIGATIONS} targeted investigations that fixed-rule scanners would miss.\n\n`,
      'You have access to codebase memory:\n',
      `- Previous scans: ${scanCount}\n`,
      '- Memory summary:\n',
      untrusted('codebase_memory', JSON.stringify({
        languages: fingerprint.languages || {},
        frameworks: fingerprint.frameworks || [],
        recurring: recurring.slice(0, 10),
      })),
      `\n\nSource files in this repo (${sourceFiles.length}):\n`,
      untrusted('source_files', sourceFiles.slice(0, 50).map((f) => `  - ${f}`).join('\n')),
      `\n\nPick up to ${MAX_INVESTIGATIONS} files where a focused, hypothesis-driven review would catch a bug. Prefer files that:
- Handle auth, payments, or external APIs
- Orchestrate state across multiple systems
- Appear related to recurring issues in memory
- Handle user input or untrusted data

Respond ONLY with JSON in this exact shape:
{
  "rationale": "One sentence explaining the overall strategy",
  "investigations": [
    { "file": "relative/path.ts", "hypothesis": "A specific testable hypothesis about a likely bug or weakness." }
  ]
}`,
    ];

    const raw = await this._callClaude(apiKey, promptParts, 2048, callOpts);
    return this._parseJsonResponse(raw) || { investigations: [] };
  }

  async _executeInvestigation(apiKey, investigation, projectRoot, result, callOpts = {}) {
    let absPath = null;
    try {
      const realRoot = fs.realpathSync(projectRoot);
      const realTarget = fs.realpathSync(path.resolve(realRoot, String(investigation.file || '')));
      const relCheck = path.relative(realRoot, realTarget);
      if (relCheck && relCheck !== '..' && !relCheck.startsWith(`..${path.sep}`) && !path.isAbsolute(relCheck) && fs.statSync(realTarget).isFile()) {
        absPath = realTarget;
      }
    } catch { /* error-ok: missing, unreadable, or escaping symlink fails closed */ }
    if (!absPath) {
      result.addCheck(`agentic:missing:${investigation.file}`, true, {
        severity: 'info',
        message: `Agentic: file disappeared before investigation — ${investigation.file}`,
      });
      return;
    }

    let content;
    try {
      content = fs.readFileSync(absPath, 'utf-8');
      if (content.length > MAX_FILE_SIZE) {
        content = content.slice(0, MAX_FILE_SIZE) + '\n/* ...truncated... */';
      }
    } catch (err) {
      result.addCheck(`agentic:read-error:${investigation.file}`, false, {
        severity: 'warning',
        ...failureDetails(`Agentic could not read ${investigation.file}.`, err),
      });
      return;
    }

    const promptParts = [
      'You are investigating a specific hypothesis about a file.\n\nHYPOTHESIS:\n',
      untrusted('hypothesis', investigation.hypothesis),
      '\n\nFile:\n',
      untrusted('file_path', investigation.file),
      '\n\n',
      untrusted('file_content', content),
      `\n\nEvaluate ONLY issues that relate to the hypothesis. Do NOT report general style or unrelated concerns.

Respond ONLY with JSON:
{
  "findings": [
    {
      "line": 42,
      "severity": "error|warning|info",
      "title": "Short description",
      "explanation": "Why this is a problem (tie it back to the hypothesis)",
      "suggestion": "How to fix it"
    }
  ],
  "verdict": "confirmed|refuted|partial"
}

If the hypothesis is refuted (no bug found), return findings: [] and verdict: "refuted".`,
    ];

    let raw;
    try {
      raw = await this._callClaude(apiKey, promptParts, 2048, callOpts);
    } catch (err) {
      result.addCheck(`agentic:api-error:${investigation.file}`, false, {
        severity: 'warning',
        ...failureDetails(`Agentic could not analyse ${investigation.file}.`, err),
      });
      return;
    }

    const parsed = this._parseJsonResponse(raw) || { findings: [], verdict: 'error' };
    const findings = parsed.findings || [];

    result.addCheck(`agentic:verdict:${investigation.file}`, true, {
      severity: 'info',
      message: `Agentic [${parsed.verdict || 'unknown'}]: ${investigation.file} — ${investigation.hypothesis}`,
    });

    for (const finding of findings) {
      const severity = ['error', 'warning', 'info'].includes(finding.severity)
        ? finding.severity
        : 'warning';
      result.addCheck(`agentic:finding:${investigation.file}:${finding.line || 0}`, false, {
        file: investigation.file,
        line: finding.line,
        severity,
        message: `[Agentic] ${finding.title}`,
        explanation: finding.explanation,
        suggestion: finding.suggestion,
      });
    }
  }

  _parseJsonResponse(text) {
    if (!text) return null;
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { return JSON.parse(match[0]); } catch { return null; }
  }

  async _callClaude(apiKey, prompt, maxTokens, opts = {}) {
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : TIMEOUT_MS;
    const res = await callModel({
      model: MODEL,
      apiKey,
      keySource: 'cli',
      maxTokens,
      timeoutMs,
      messages: [{ role: 'user', content: prompt }],
      fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined,
    });

    if (!res.ok) {
      if (res.code === 'TIMEOUT') throw new Error(`Agentic call timed out after ${timeoutMs}ms`);
      if (res.code === 'PROVIDER_ERROR') throw new Error(`API ${res.httpStatus} (${res.reason})`);
      throw new Error(res.reason || res.code || 'Agentic model call failed');
    }
    if (res.data && res.data.error) {
      const rawMsg = typeof res.data.error === 'string'
        ? res.data.error
        : (res.data.error.message || res.data.error.type || 'unknown');
      throw new Error(`API error (${scrubError(rawMsg, apiKey)})`);
    }
    return res.text || '';
  }
}

module.exports = AgenticModule;
