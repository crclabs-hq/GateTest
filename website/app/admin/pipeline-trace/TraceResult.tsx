"use client";

/**
 * What a finished trace says, as four panels: the verdict (one layer, one
 * confidence, the headline and the one next step), the commits stuck between
 * source and deploy, the per-stage details, and the markdown summary with its
 * copy buttons. The chain itself is StageFlow, drawn by the page between the
 * verdict and the rest so the order reads: what, where, why, evidence.
 */

import { CopyButton, Mark, RelativeTime, StatusLabel } from "../_ui";
import { STATUS_MARK, layerMark } from "./formatters";
import { StageFlow } from "./StageFlow";
import { TracePanel } from "./TracePanel";
import { traceCopyAll } from "./trace-copy";
import { DIVERGENCE_LABEL, stageSlots, type StageSlot, type TraceResponse } from "./types";

const stamp = (r: TraceResponse) => (
  <>
    <RelativeTime value={r.tracedAt} prefix="Traced" /> · {(r.durationMs / 1000).toFixed(1)}s
  </>
);

function VerdictPanel({ result }: { result: TraceResponse }) {
  const { verdict } = result;
  return (
    <TracePanel title="Verdict" stamp={stamp(result)}>
      <div className="gt-pills">
        <span className="gt-pill">
          <Mark kind={layerMark(verdict.layer)} />
          {verdict.layer}
        </span>
        <span className="gt-pill">{verdict.confidence} confidence</span>
        <span className="gt-pill">{DIVERGENCE_LABEL[verdict.divergencePoint]}</span>
      </div>
      <h3 className="gt-trace-headline">{verdict.headline}</h3>
      <p className="gt-trace-why">{verdict.rationale}</p>
      <div className="gt-trace-next">
        <div className="gt-trace-next-h">Recommended next</div>
        <div className="gt-trace-why">{verdict.recommendedNext}</div>
      </div>
    </TracePanel>
  );
}

function DeltaPanel({ result }: { result: TraceResponse }) {
  const delta = result.commitDelta;
  if (!delta || delta.behind <= 0) return null;
  return (
    <TracePanel title={<StatusLabel kind="high">{delta.behind} commit{delta.behind !== 1 ? "s" : ""} stuck in pipeline</StatusLabel>}>
      <p className="gt-admin-callout">These commits are on the source branch but have not yet reached the deployed version.</p>
      <ul className="gt-ds-rows gt-trace-commits">
        {delta.commits.map((c) => (
          <li key={c.sha}>
            <span className="gt-pill gt-mono">{c.sha}</span>
            <span className="gt-v">{c.message}</span>
            {c.author && <span className="gt-k">{c.author}</span>}
          </li>
        ))}
      </ul>
    </TracePanel>
  );
}

function StageDetail({ slot }: { slot: StageSlot }) {
  const { stage } = slot;
  // A stage the orchestrator did not return was not checked: say so, do not drop the row.
  const status = stage ? STATUS_MARK[stage.status] : STATUS_MARK.unknown;
  const details = stage?.state.details ?? [];
  const head = (
    <>
      <span className="gt-trace-stage">{slot.name}</span>
      <StatusLabel kind={status.mark}>{status.word}</StatusLabel>
      {details.length === 0 && <span className="gt-quiet">no details</span>}
    </>
  );
  if (details.length === 0) return <div className="gt-trace-row">{head}</div>;
  return (
    <details className="gt-trace-row">
      <summary>{head}</summary>
      <ul className="gt-trace-lines">
        {details.map((d, i) => (
          <li key={i} className="gt-mono">{d}</li>
        ))}
      </ul>
    </details>
  );
}

function DetailsPanel({ slots }: { slots: StageSlot[] }) {
  return (
    <TracePanel title="Per-stage details">
      <div className="gt-trace-rows">
        {slots.map((slot) => (
          <StageDetail key={slot.name} slot={slot} />
        ))}
      </div>
    </TracePanel>
  );
}

function MarkdownPanel({ result }: { result: TraceResponse }) {
  return (
    <TracePanel title="Markdown summary">
      <pre className="gt-trace-md" tabIndex={0} aria-label="Markdown summary of the trace">
        {result.markdown}
      </pre>
      <div className="gt-ds-foot">
        <CopyButton className="gt-admin-btn" label="Copy all" ariaLabel="Copy the verdict, every stage and every stage's details as plain text" text={traceCopyAll(result)} />
        <CopyButton className="gt-admin-btn" label="Copy markdown" ariaLabel="Copy the markdown summary verbatim" text={result.markdown} />
      </div>
    </TracePanel>
  );
}

export function TraceResult({ result }: { result: TraceResponse }) {
  // Canonical pipeline order: the orchestrator's list may be unordered.
  const slots = stageSlots(result.stages);
  return (
    <>
      <p className="gt-sr-only" role="status">
        Trace complete: {result.verdict.headline}
      </p>
      <VerdictPanel result={result} />
      <TracePanel title="Pipeline flow" stamp={stamp(result)}>
        <StageFlow slots={slots} />
      </TracePanel>
      <DeltaPanel result={result} />
      <DetailsPanel slots={slots} />
      <MarkdownPanel result={result} />
    </>
  );
}
