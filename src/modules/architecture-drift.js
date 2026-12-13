/**
 * Architecture Drift — AI flags code that violates documented conventions.
 *
 * Every project has architectural rules: "no business logic in controllers",
 * "all API calls go through the service layer", "use Zod for validation",
 * "no direct database access in route handlers". These live in CLAUDE.md,
 * ADR files, README, or ARCHITECTURE.md — and get violated the moment
 * someone is in a hurry.
 *
 * This module:
 *   1. Reads the project's architectural documentation (CLAUDE.md, ADRs,
 *      ARCHITECTURE.md, CONTRIBUTING.md, docs/architecture/**).
 *   2. Gets the current diff.
 *   3. Asks Claude to check the diff against the documented conventions.
 *   4. Flags specific violations with file + line references.
 *
 * Special GateTest rule: always checks against GateTest's own Bible
 * (CLAUDE.md) when running in the GateTest repo itself.
 */

'use strict';

const { safeGitSync } = require('../core/safe-git');
const fs     = require('fs');
const path   = require('path');
const BaseModule = require('./base-module');
const { aiCallError, aiNotCheckedReason } = require('../core/ai-call-errors');
// MODEL resolves through engine-models so GATETEST_CHEAP_MODEL reaches
// this call site — it was a hardcoded literal, invisible to the override (KI #78).
const { CHEAP_MODEL } = require('../core/engine-models');
const { callModel, untrusted } = require('../core/ai-gateway');

const MODEL          = CHEAP_MODEL;
const TIMEOUT_MS     = 50_000;
const MAX_DOC_SIZE   = 8_000;
const MAX_DIFF_SIZE  = 60_000;

async function callAnthropic(apiKey, systemPrompt, userContent, opts = {}) {
  const res = await callModel({
    model: MODEL,
    apiKey,
    keySource: 'cli',
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
    maxTokens: 2048,
    timeoutMs: opts.timeoutMs || TIMEOUT_MS,
    fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined,
  });
  if (!res.ok) {
    if (res.code === 'TIMEOUT') throw new Error('timeout');
    if (res.code === 'PROVIDER_ERROR') {
      let errType = 'api_error';
      try {
        const parsed = JSON.parse(res.reason);
        if (parsed && parsed.error && parsed.error.type) errType = String(parsed.error.type);
      } catch {
        const raw = String(res.reason || '');
        const nested = /"error"\s*:\s*\{[^}]*"type"\s*:\s*"([A-Za-z0-9_]+)"/.exec(raw);
        const generic = !nested && /"type"\s*:\s*"(?!error")([A-Za-z0-9_]+)"/.exec(raw);
        if (nested) errType = nested[1];
        else if (generic) errType = generic[1];
      }
      throw aiCallError(errType, res.httpStatus);
    }
    throw aiCallError(String(res.code || 'network_error').toLowerCase());
  }
  if (res.data && res.data.error) throw aiCallError(String(res.data.error.type || 'api_error'), 200);
  if (res.data && res.data.stop_reason === 'refusal') throw aiCallError('refusal', 200);
  return res.text || '';
}

// argv through safe-git + hosted guard (GT-3.11 / KI #219): disables untrusted
// core.fsmonitor/hooksPath, and a hosted scan holds git to the allow-list and scrubbed env.
function safeGit(args, cwd, hosted) {
  try {
    return safeGitSync(args, cwd, { hosted, encoding: 'utf-8', timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch { return ''; } // error-ok — no repo, no parent commit or a refused call: no diff to read, reported as skipped below
}

// ─── doc loader ───────────────────────────────────────────────────────────

const ARCHITECTURE_DOC_CANDIDATES = [
  'CLAUDE.md', 'ARCHITECTURE.md', 'CONTRIBUTING.md', 'docs/ARCHITECTURE.md',
  'docs/architecture.md', 'docs/ADR.md', 'ADR.md',
  '.github/CONTRIBUTING.md', 'docs/decisions/README.md',
];

const ADR_DIRS = ['docs/adr', 'docs/decisions', 'adr', 'decisions', 'architecture'];

function loadArchitectureDocs(projectRoot) {
  const docs = [];

  for (const candidate of ARCHITECTURE_DOC_CANDIDATES) {
    const full = path.join(projectRoot, candidate);
    if (!fs.existsSync(full)) continue;
    try {
      const content = fs.readFileSync(full, 'utf-8').slice(0, MAX_DOC_SIZE);
      docs.push({ file: candidate, content });
    } catch { /* error-ok — an unreadable doc is left out of the corpus */ }
    if (docs.reduce((s, d) => s + d.content.length, 0) > MAX_DOC_SIZE * 2) break;
  }

  // Load ADR directory
  for (const adrDir of ADR_DIRS) {
    const full = path.join(projectRoot, adrDir);
    if (!fs.existsSync(full)) continue;
    try {
      const files = fs.readdirSync(full)
        .filter(f => f.endsWith('.md'))
        .slice(0, 10);

      for (const f of files) {
        try {
          const content = fs.readFileSync(path.join(full, f), 'utf-8').slice(0, 2000);
          docs.push({ file: path.join(adrDir, f), content });
        } catch { /* error-ok — an unreadable ADR is left out of the corpus */ }
      }
    } catch { /* error-ok — unreadable ADR directory — no ADRs to compare against */ }
  }

  return docs;
}

// ─── module ────────────────────────────────────────────────────────────────

class ArchitectureDrift extends BaseModule {
  constructor() {
    super('architectureDrift', 'Architecture Drift — AI flags code that violates documented architectural conventions');
  }

  async run(result, config) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      // No key means the review did not run: not checked, never a pass.
      this._notChecked(result, 'Architecture drift check did not run: no ANTHROPIC_API_KEY is set (reason: no key)');
      return;
    }

    const projectRoot = config.projectRoot;

    // Load docs
    const docs = loadArchitectureDocs(projectRoot);
    if (docs.length === 0) {
      // Nothing documents a rule, so there is nothing to enforce: not applicable, not a pass.
      result.addCheck('architecture-drift:no-docs', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No architecture documentation found (CLAUDE.md, ARCHITECTURE.md, ADRs): there is no documented rule to check the diff against',
      });
      return;
    }

    // Get diff
    const hosted = this.hosted === true;
    let diff = safeGit(['diff', 'HEAD~1..HEAD'], projectRoot, hosted);
    if (!diff) diff = safeGit(['diff', '--staged'], projectRoot, hosted);

    if (!diff || diff.trim().length < 30) {
      this._notChecked(result, 'Architecture drift check did not run: no git diff was found to review');
      return;
    }

    if (diff.length > MAX_DIFF_SIZE) {
      diff = diff.slice(0, MAX_DIFF_SIZE) + '\n... (diff truncated)';
    }

    const docsText = docs.map(d => `## ${d.file}\n${d.content}`).join('\n\n');

    result.addCheck('architecture-drift:running', true, {
      severity: 'info',
      message: `Checking diff against ${docs.length} architecture doc(s)...`,
    });

    try {
      const systemPrompt = `You are an architecture reviewer. You enforce documented architectural decisions found in project documentation. You output JSON only. You are precise, never flagging things the docs don't actually restrict.`;

      const userContent = [
        'Architecture documentation:\n---\n',
        untrusted('architecture_docs', docsText.slice(0, MAX_DOC_SIZE * 2)),
        '\n---\n\nGit diff to review:\n```diff\n',
        untrusted('git_diff', diff),
        `\n\`\`\`

Check the diff for violations of the architectural rules documented above.
Only flag genuine violations of EXPLICITLY stated rules — not style preferences or opinions.

Return ONLY valid JSON:
{
  "violations": [
    {
      "rule": "exact quote of the violated rule from the docs",
      "violation": "what the diff does that violates it",
      "file": "path/to/file (if identifiable)",
      "severity": "error | warning",
      "fix": "how to bring the code into compliance"
    }
  ],
  "summary": "one sentence: compliance assessment"
}

If no violations found: {"violations": [], "summary": "No architectural violations detected."}`,
      ];

      const rawFetch = config && (config._fetchImpl || config.fetchImpl);
      const fetchImpl = typeof rawFetch === 'function' ? rawFetch : undefined;
      const responseText = await callAnthropic(apiKey, systemPrompt, userContent, {
        fetchImpl,
        timeoutMs: config && config._timeoutMs,
      });

      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON in response');
      const analysis = JSON.parse(jsonMatch[0]);

      if (!analysis.violations || analysis.violations.length === 0) {
        result.addCheck('architecture-drift:clean', true, {
          severity: 'info',
          message: `Architecture check passed: ${analysis.summary || 'No violations detected'}`,
        });
        return;
      }

      for (const v of analysis.violations) {
        result.addCheck(
          `architecture-drift:${v.file || 'general'}:${v.rule?.slice(0, 30) || 'rule'}`,
          false,
          {
            severity: v.severity === 'error' ? 'error' : 'warning',
            message: `Architecture violation: ${v.violation}${v.file ? ` (${v.file})` : ''}`,
            file: v.file,
            fix: v.fix || `Align code with documented rule: "${v.rule}"`,
          }
        );
      }
    } catch (err) {
      // A key typo, an outage, a timeout or a refusal ends the review without a
      // verdict: not checked, with the error CLASS (never the key or the body).
      this._notChecked(result, aiNotCheckedReason('Architecture drift check', err));
    }
  }
}

module.exports = ArchitectureDrift;
