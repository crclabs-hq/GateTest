/**
 * "Copy all findings": the verdict and every layer's full findings as plain
 * text (no markdown), for a bug tracker, Slack or an e-mail. It includes the
 * per-module breakdown, so the recipient sees every issue a layer counted
 * even when the scan returned no detail string for each one.
 *
 * Pure: no React, no clipboard. The page copies what this returns.
 */

import type { TriageResponse } from "./triage-types";

export function triageCopyText(result: TriageResponse): string {
  const lines: string[] = [];
  lines.push(`Triage verdict: ${result.verdict.layer.toUpperCase()} (${result.verdict.confidence} confidence)`);
  lines.push(result.verdict.headline);
  lines.push("");
  lines.push(result.verdict.rationale);
  lines.push("");
  lines.push(`Recommended next: ${result.verdict.recommendedNext}`);
  lines.push("");
  lines.push("================================================================");
  // The layers the response carries, in its own order (source, server, browser).
  for (const key of Object.keys(result.layers) as Array<keyof TriageResponse["layers"]>) {
    const layer = result.layers[key];
    lines.push("");
    lines.push(`[${key.toUpperCase()}] ${layer.ok ? "ran successfully" : `failed: ${layer.error || "unknown"}`}`);
    lines.push(`  ${layer.totalIssues} issues across ${layer.failedModules} failed modules`);
    if (layer.modulesBrief && layer.modulesBrief.length > 0) {
      lines.push(`  Module breakdown:`);
      for (const m of layer.modulesBrief) {
        lines.push(`    - ${m.name} (${m.status}): ${m.issues} issue${m.issues === 1 ? "" : "s"}`);
      }
    }
    if (layer.topFindings.length > 0) {
      lines.push(`  Findings:`);
      for (const f of layer.topFindings) {
        lines.push(`    [${f.severity}] ${f.module}: ${f.detail}`);
      }
    }
  }
  lines.push("");
  lines.push(`Triaged at ${result.triagedAt} (${(result.durationMs / 1000).toFixed(1)}s)`);
  return lines.join("\n");
}
