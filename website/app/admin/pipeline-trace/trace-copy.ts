/**
 * "Copy all" for a pipeline trace: the verdict, every stage and every stage's
 * details flattened to plain text, so an operator can paste the whole finding
 * into an issue. Pure: the page hands it the answer it already holds.
 */

import { humanAge } from "./formatters";
import { DIVERGENCE_LABEL, type TraceResponse } from "./types";

export function traceCopyAll(result: TraceResponse): string {
    const lines: string[] = [];
    lines.push(
      `Pipeline trace verdict: ${result.verdict.layer.toUpperCase()} (${result.verdict.confidence} confidence)`,
    );
    lines.push(`Divergence: ${DIVERGENCE_LABEL[result.verdict.divergencePoint]}`);
    lines.push(result.verdict.headline);
    lines.push("");
    lines.push(result.verdict.rationale);
    lines.push("");
    lines.push(`Recommended next: ${result.verdict.recommendedNext}`);
    lines.push("");
    lines.push("================================================================");
    for (const stage of result.stages) {
      lines.push("");
      lines.push(`[${stage.name.toUpperCase()}] status=${stage.status}${stage.comparedTo ? ` (vs ${stage.comparedTo})` : ""}`);
      if (!stage.state.ok && stage.state.error) {
        lines.push(`  error: ${stage.state.error}`);
      }
      lines.push(`  sha: ${stage.state.shortSha || stage.state.sha || "—"}`);
      lines.push(`  age: ${humanAge(stage.state.ageMinutes)}`);
      if (stage.state.timestamp) {
        lines.push(`  timestamp: ${stage.state.timestamp}`);
      }
      if (stage.state.conclusion) {
        lines.push(`  conclusion: ${stage.state.conclusion}`);
      }
      if (stage.state.state) {
        lines.push(`  state: ${stage.state.state}`);
      }
      if (stage.state.url) {
        lines.push(`  url: ${stage.state.url}`);
      }
      if (stage.state.details && stage.state.details.length > 0) {
        lines.push(`  details:`);
        for (const d of stage.state.details) {
          lines.push(`    - ${d}`);
        }
      }
    }
    lines.push("");
    if (result.commitDelta && result.commitDelta.behind > 0) {
      lines.push(`COMMIT DELTA: ${result.commitDelta.behind} commit(s) stuck in pipeline`);
      for (const c of result.commitDelta.commits) {
        lines.push(`  [${c.sha}] ${c.message}${c.author ? ` — ${c.author}` : ""}`);
      }
      lines.push("");
    }
    lines.push(`Traced at ${result.tracedAt} (${(result.durationMs / 1000).toFixed(1)}s)`);
    return lines.join("\n");
}
