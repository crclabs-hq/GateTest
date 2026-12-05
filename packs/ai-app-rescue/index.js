'use strict';

/**
 * AI-App Rescue Audit Pack (`packs/ai-app-rescue/index.js`).
 *
 * Thin, zero-egress orchestration over GateTest core deterministic provers:
 *   - `ai-app-invariants` (AST + SQL-DDL provers for 5 high-frequency full-stack defects)
 *   - `cfg-taint` (intra- and inter-procedural JS/TS CFG taint engine)
 *   - `data-room-dossier` (remediation effort & readiness grade estimator)
 *
 * Emits canonical four-state findings (`PASSED` / `BLOCKED` / `ADVISORY` /
 * `NOT CHECKED`) plus a Plain-English "Pre-Launch Readiness" Scorecard with
 * copy-paste patch diffs.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');

// A pack never grants itself blocking: its findings are emitted advisory, and the
// audit gate (bin/gatetest-audit.js) lets the measured rule-standing ledger promote them.
function standingFields(provenBasis) {
  return { standing: 'advisory', severity: 'warning', decision: { effect: 'warn', basis: `${provenBasis}-unjudged` } };
}

const PACK_ID = 'ai-app-rescue';
const JS_TS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const SCAN_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.sql'];

const RULE_META = Object.freeze({
  'missing-api-auth': Object.freeze({
    title: 'Unauthenticated state-changing API route',
    cwe: 'CWE-306',
    category: 'auth-bypass',
    priority: 'P0',
    businessImpact: 'Anyone on the internet can create, alter, or delete customer records without signing in.',
    defaultDiff: '@@ handler @@\n+const session = await getServerSession();\n+if (!session?.user) return Response.json({ error: "Unauthorized" }, { status: 401 });',
  }),
  'permissive-rls-migration': Object.freeze({
    title: 'Row Level Security disabled or left wide open',
    cwe: 'CWE-284',
    category: 'rls-hardening',
    priority: 'P0',
    businessImpact: 'Database tables lack row-level tenant isolation, letting any client read or overwrite other users’ data.',
    defaultDiff: '@@ rls @@\n+ALTER TABLE public.<table_name> ENABLE ROW LEVEL SECURITY;\n+CREATE POLICY "owner_only" ON public.<table_name> FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);',
  }),
  'exposed-service-role-key': Object.freeze({
    title: 'Privileged admin or service-role key exposed to browser bundle',
    cwe: 'CWE-798',
    category: 'secret-credential',
    priority: 'P0',
    businessImpact: 'Shipping an admin credential in client-side code lets attackers bypass all security policies with full database control.',
    defaultDiff: '@@ client-key @@\n-// Remove service-role/admin credentials from client bundles and public env prefixes\n+const client = createBrowserClient(publicUrl, publicAnonKey);',
  }),
  'client-trusted-user-id': Object.freeze({
    title: 'Database write or filter trusts client-supplied user ID (IDOR)',
    cwe: 'CWE-639',
    category: 'idor-ownership',
    priority: 'P0',
    businessImpact: 'A signed-in user can change the userId in a request payload to edit or delete another customer’s records.',
    defaultDiff: '@@ idor @@\n-  userId: body.userId,\n+  userId: session.user.id,',
  }),
  'unprepared-sql-raw': Object.freeze({
    title: 'Raw SQL query interpolates untrusted input directly',
    cwe: 'CWE-89',
    category: 'sql-injection',
    priority: 'P0',
    businessImpact: 'An attacker can inject SQL syntax to dump tables, bypass login checks, or destroy production data.',
    defaultDiff: '@@ sql-raw @@\n-// Remove interpolated SQL query string\n+await pool.query("SELECT ... WHERE id = $1", [id]);',
  }),
  'cfg-taint-injection': Object.freeze({
    title: 'Untrusted request data flows to a dangerous sink',
    cwe: 'CWE-20',
    category: 'command-injection',
    priority: 'P0',
    businessImpact: 'Attacker-controlled request parameters reach a sensitive server sink without validation or sanitization.',
    defaultDiff: '@@ cfg-taint @@\n+// Validate untrusted request input against an explicit allowlist or use parameterized APIs.',
  }),
});

const TAINT_SINK_META = Object.freeze({
  'sql-query': {
    cwe: 'CWE-89',
    category: 'sql-injection',
    diff: '@@ sql-taint @@\n-// Remove interpolated SQL string\n+db.query("SELECT ... WHERE id = $1", [userInput]);',
  },
  'shell-exec': {
    cwe: 'CWE-78',
    category: 'command-exec',
    diff: '@@ cmd-taint @@\n-// Remove shell command interpolation\n+execFile("tool", [validatedArg]);',
  },
  'command-exec': {
    cwe: 'CWE-78',
    category: 'command-exec',
    diff: '@@ cmd-taint @@\n-// Remove shell command interpolation\n+execFile("tool", [validatedArg]);',
  },
  'code-eval': {
    cwe: 'CWE-95',
    category: 'code-eval',
    diff: '@@ eval-taint @@\n-// Remove dynamic code evaluation on untrusted input\n+const parsed = JSON.parse(userInput);',
  },
  'path-traversal': {
    cwe: 'CWE-22',
    category: 'path-traversal',
    diff: '@@ path-taint @@\n+const safeName = path.basename(userInput);\n+const full = path.resolve(ROOT_DIR, safeName);\n+if (!full.startsWith(ROOT_DIR + path.sep)) throw new Error("Invalid path");',
  },
  xss: {
    cwe: 'CWE-79',
    category: 'xss',
    diff: '@@ xss-taint @@\n-res.send(userInput);\n+res.send(escapeHtml(userInput));',
  },
  ssrf: {
    cwe: 'CWE-918',
    category: 'ssrf',
    diff: '@@ ssrf-taint @@\n+// Validate destination hostname against a strict allowlist before outbound requests.',
  },
  'open-redirect': {
    cwe: 'CWE-601',
    category: 'auth-bypass',
    diff: '@@ redirect-taint @@\n+const target = ALLOWED_REDIRECTS.has(nextUrl) ? nextUrl : "/dashboard";\n+res.redirect(target);',
  },
});

const RULE_ORDER = Object.freeze(Object.keys(RULE_META));

function normalizeAiRuleId(rawRuleId) {
  const s = String(rawRuleId || '');
  const stripped = s.startsWith('ai-app:') ? s.slice(7) : s;
  return RULE_META[stripped] ? stripped : 'missing-api-auth';
}

function addNotCheckedUnique(list, seen, entryPath, reason) {
  const cleanPath = String(entryPath || '.');
  const cleanReason = String(reason || 'not checked');
  const key = `${cleanPath}::${cleanReason}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ path: cleanPath, reason: cleanReason });
}

function mapAiAppFinding(raw) {
  const ruleId = normalizeAiRuleId(raw.ruleId);
  const meta = RULE_META[ruleId];
  const patchDiff = String(raw.remediationDiff || meta.defaultDiff);
  return {
    ruleId,
    sourceRuleId: String(raw.ruleId || `ai-app:${ruleId}`),
    prover: 'ai-app-invariants',
    category: meta.category,
    cwe: String(raw.cwe || meta.cwe),
    file: String(raw.file || 'unknown'),
    line: Number.isFinite(Number(raw.line)) && Number(raw.line) >= 1 ? Math.floor(Number(raw.line)) : 1,
    message: String(raw.message || meta.title),
    suggestion: `${meta.businessImpact}\n${patchDiff}`,
    patchDiff,
    ...standingFields('ai-app-ast-proven'),
  };
}

function mapTaintFinding(hit, relPath) {
  const sink = String(hit.sink || 'injection');
  const sinkMeta = TAINT_SINK_META[sink] || {
    cwe: 'CWE-20',
    category: 'command-injection',
    diff: RULE_META['cfg-taint-injection'].defaultDiff,
  };
  const source = String(hit.source || 'request input');
  const meta = RULE_META['cfg-taint-injection'];
  const line = Number.isFinite(Number(hit.line)) && Number(hit.line) >= 1 ? Math.floor(Number(hit.line)) : 1;
  return {
    ruleId: 'cfg-taint-injection',
    sourceRuleId: `taint:${sink}`,
    prover: 'cfg-taint',
    category: sinkMeta.category,
    cwe: sinkMeta.cwe,
    file: relPath,
    line,
    message: `Untrusted input (${source}) flows to "${sink}" sink without sanitization.`,
    suggestion: `${meta.businessImpact}\n${sinkMeta.diff}`,
    patchDiff: sinkMeta.diff,
    ...standingFields('cfg-taint-proven'),
  };
}

function estimateFallbackEffort(findings, hasNotChecked) {
  const blockers = findings.filter((f) => f.decision && f.decision.effect === 'block').length;
  const advisory = findings.length - blockers;
  const totalHoursMin = blockers * 4 + advisory * 1;
  const totalHoursMax = blockers * 10 + advisory * 3;
  const riskBand = blockers >= 3 || totalHoursMax >= 40 ? 'CRITICAL'
    : (blockers >= 1 || totalHoursMax >= 16 ? 'HIGH' : (hasNotChecked ? 'NOT CHECKED' : (totalHoursMax > 0 ? 'MODERATE' : 'LOW')));
  const readinessGrade = blockers >= 3 || (blockers >= 1 && totalHoursMax >= 40) ? 'F'
    : (blockers >= 1 ? 'D' : (hasNotChecked ? 'NOT CHECKED' : (advisory === 0 && totalHoursMax === 0 ? 'A' : (totalHoursMax <= 8 ? 'B' : 'C'))));
  return {
    totalHoursMin,
    totalHoursMax,
    dealBlockersCount: blockers,
    riskBand,
    readinessGrade,
    breakdownByCategory: {},
  };
}

function buildHeadline(verdict, grade, filesScanned, blockers, notCheckedCount, hoursLabel) {
  if (verdict === 'PASSED') {
    return `Pre-Launch Ready (Grade ${grade}): Verified ${filesScanned} file(s) with 0 launch blockers and 0 unchecked paths.`;
  }
  if (verdict === 'BLOCKED') {
    return `Launch Blocked (Grade ${grade}): ${blockers} critical security defect(s) require fixes before launch (est. ${hoursLabel}).`;
  }
  if (verdict === 'NOT CHECKED') {
    return `Verification Incomplete (NOT CHECKED): ${notCheckedCount} file(s) or prover check(s) could not be verified.`;
  }
  return `Advisory Review (Grade ${grade}): 0 launch blockers found; review advisory items before launch (est. ${hoursLabel}).`;
}

function buildScorecardMarkdown(sc) {
  const lines = [
    `# Pre-Launch Readiness Scorecard — ${sc.verdict} (Grade: ${sc.grade})`, '',
    sc.headline, '',
    `- **Ready to Launch:** ${sc.readyToLaunch ? 'YES' : 'NO'}`,
    `- **Files Checked:** ${sc.filesScanned}`,
    `- **Launch Blockers:** ${sc.dealBlockersCount}`,
    `- **Estimated Remediation Effort:** ${sc.remediationHours.label} (Risk Band: \`${sc.riskBand}\`)`,
    `- **Unchecked Paths:** ${sc.notCheckedCount}`, '',
  ];
  if (sc.rankedFindings.length > 0) {
    lines.push('## Ranked Findings & Copy-Paste Fixes', '');
    for (const item of sc.rankedFindings) {
      lines.push(
        `### ${item.rank}. [${item.priority}] ${item.title} (\`${item.ruleId}\`)`,
        `- **Location:** \`${item.file}:${item.line}\` (${item.cwe})`,
        `- **Why It Matters:** ${item.businessImpact}`,
        `- **Detail:** ${item.message}`, '',
        '```diff', item.patchDiff, '```', '',
      );
    }
  }
  return lines.join('\n');
}

function buildScorecard({ findings, notChecked, filesScanned, verdict, dossierMod }) {
  const hasNotChecked = notChecked.length > 0;
  const effort = dossierMod && typeof dossierMod.estimateRemediationEffort === 'function'
    ? dossierMod.estimateRemediationEffort(findings, [], [], { hasNotChecked })
    : estimateFallbackEffort(findings, hasNotChecked);

  const byRule = Object.fromEntries(RULE_ORDER.map((id) => [id, 0]));
  for (const f of findings) byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1;

  const rankedFindings = findings.map((f, idx) => {
    const meta = RULE_META[f.ruleId] || RULE_META['cfg-taint-injection'];
    return {
      rank: idx + 1,
      priority: f.decision && f.decision.effect === 'block' ? meta.priority : 'P2',
      ruleId: f.ruleId,
      cwe: f.cwe || meta.cwe,
      title: meta.title,
      businessImpact: meta.businessImpact,
      file: f.file,
      line: f.line,
      message: f.message,
      patchDiff: f.patchDiff || meta.defaultDiff,
    };
  });

  const hoursLabel = `${effort.totalHoursMin}-${effort.totalHoursMax} hrs`;
  const blockingCount = findings.filter((f) => f.decision && f.decision.effect === 'block').length;
  const advisoryCount = findings.length - blockingCount;
  const scorecard = {
    title: 'Pre-Launch Readiness Scorecard',
    verdict,
    grade: effort.readinessGrade,
    readyToLaunch: verdict === 'PASSED',
    riskBand: effort.riskBand,
    headline: buildHeadline(verdict, effort.readinessGrade, filesScanned, blockingCount, notChecked.length, hoursLabel),
    dealBlockersCount: effort.dealBlockersCount,
    advisoryCount,
    notCheckedCount: notChecked.length,
    filesScanned,
    remediationHours: { min: effort.totalHoursMin, max: effort.totalHoursMax, label: hoursLabel },
    byRule,
    categories: effort.breakdownByCategory,
    rankedFindings,
    coverageHonesty: {
      complete: notChecked.length === 0,
      notCheckedCount: notChecked.length,
      notChecked,
    },
  };
  scorecard.markdownSummary = buildScorecardMarkdown(scorecard);
  return scorecard;
}

module.exports = definePack({
  id: PACK_ID,
  run(ctx) {
    const notChecked = [];
    const seenNc = new Set();
    const targetDir = ctx && (ctx.targetDir || ctx.target);
    const dossierMod = ctx && typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore('data-room-dossier') : null;

    if (typeof targetDir !== 'string' || !targetDir.trim() || !ctx || typeof ctx.collectRepoFiles !== 'function') {
      addNotCheckedUnique(notChecked, seenNc, '.', 'Missing targetDir or CoreContext file collector');
      const scorecard = buildScorecard({ findings: [], notChecked, filesScanned: 0, verdict: 'NOT CHECKED', dossierMod });
      return { verdict: 'NOT CHECKED', filesScanned: 0, findings: [], notChecked, scorecard };
    }

    const aiAppMod = typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore('ai-app-invariants') : null;
    const rawNotChecked = [];
    const files = ctx.collectRepoFiles(targetDir, { extensions: SCAN_EXTENSIONS, notChecked: rawNotChecked });
    for (const nc of rawNotChecked) addNotCheckedUnique(notChecked, seenNc, nc.path, nc.reason);

    if (files.length === 0) {
      addNotCheckedUnique(notChecked, seenNc, '.', 'No JavaScript, TypeScript, or SQL files found to verify');
      const scorecard = buildScorecard({ findings: [], notChecked, filesScanned: 0, verdict: 'NOT CHECKED', dossierMod });
      return { verdict: 'NOT CHECKED', filesScanned: 0, findings: [], notChecked, scorecard };
    }

    const findings = [];
    const sqlFindingLines = new Set();
    const parseFailedFiles = new Set();

    if (aiAppMod && typeof aiAppMod.analyzeAiAppFiles === 'function') {
      const aiRes = aiAppMod.analyzeAiAppFiles(files);
      for (const nc of aiRes.notChecked || []) {
        const p = nc.file || nc.path || '.';
        parseFailedFiles.add(p);
        addNotCheckedUnique(notChecked, seenNc, p, nc.reason || 'parse_failed');
      }
      for (const f of aiRes.findings || []) {
        const mapped = mapAiAppFinding(f);
        if (mapped.ruleId === 'unprepared-sql-raw') sqlFindingLines.add(`${mapped.file}:${mapped.line}`);
        findings.push(mapped);
      }
    } else {
      addNotCheckedUnique(notChecked, seenNc, '.', 'Core prover ai-app-invariants is unavailable');
    }

    const taintParserMissing = [];
    if (typeof ctx.analyzeJsCfgTaint === 'function') {
      for (const f of files) {
        const ext = f.ext || path.extname(f.relPath).toLowerCase();
        if (!JS_TS_EXTS.has(ext) || parseFailedFiles.has(f.relPath)) continue;
        const taint = ctx.analyzeJsCfgTaint(f.content, f.relPath);
        if (!taint || taint.status !== 'analyzed') {
          // The AI-app prover read this file, but the taint check did not run on it: say so (a skipped check is not a pass).
          if (taint && taint.status === 'parser_unavailable') { taintParserMissing.push(f.relPath); continue; }
          addNotCheckedUnique(notChecked, seenNc, f.relPath, (taint && (taint.error || taint.status)) || 'cfg_taint_unavailable');
          continue;
        }
        for (const reason of taint.notChecked || []) addNotCheckedUnique(notChecked, seenNc, f.relPath, reason);
        for (const hit of taint.findings || []) {
          const line = Number.isFinite(Number(hit.line)) && Number(hit.line) >= 1 ? Math.floor(Number(hit.line)) : 1;
          if (hit.sink === 'sql-query' && sqlFindingLines.has(`${f.relPath}:${line}`)) continue;
          findings.push(mapTaintFinding(hit, f.relPath));
        }
      }
    }

    if (taintParserMissing.length > 0) {
      const sample = taintParserMissing.slice(0, 3).join(', ');
      addNotCheckedUnique(notChecked, seenNc, '.', `CFG taint check did not run on ${taintParserMissing.length} JS/TS file(s): parser_unavailable (e.g. ${sample})`);
    }

    findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));

    const blockingCount = findings.filter((f) => f.decision && f.decision.effect === 'block').length;
    const verdict = blockingCount > 0 ? 'BLOCKED'
      : (notChecked.length > 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'ADVISORY' : 'PASSED'));

    const scorecard = buildScorecard({
      findings,
      notChecked,
      filesScanned: files.length,
      verdict,
      dossierMod,
    });

    return {
      verdict,
      filesScanned: files.length,
      findings,
      notChecked,
      scorecard,
    };
  },
});
