/**
 * The four-step chain (source, CI, deploy, live), one ruled cell per stage.
 * Each stage is a mark and a word, then its facts. Between neighbours the
 * cell says whether the two sit on the same SHA, so "where did it diverge"
 * reads straight down the row. Before a trace, every stage says "Not traced
 * yet" beside the ring: no stage is shown as passing without a probe.
 *
 * Server-safe: no hooks.
 */

import { Mark, StatusLabel } from "../_ui";
import { TracePanel } from "./TracePanel";
import { conclusionMark, gapBetween, humanAge, STATUS_MARK } from "./formatters";
import { STAGE_ORDER, type Stage, type StageName, type StageSlot } from "./types";

const STAGE_LABEL: Record<StageName, string> = { source: "Source", ci: "CI", deploy: "Deploy", live: "Live" };

export function UntracedFlow() {
  return (
    <ol className="gt-flow" aria-label="Pipeline stages, not traced yet">
      {STAGE_ORDER.map((name) => (
        <li key={name} className="gt-flow-cell">
          <span className="gt-flow-name">{STAGE_LABEL[name]}</span>
          <StatusLabel kind="notrun">Not traced yet</StatusLabel>
        </li>
      ))}
    </ol>
  );
}

function Fact({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="gt-flow-fact">
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Word({ value }: { value: string }) {
  const mark = conclusionMark(value);
  return mark ? <StatusLabel kind={mark}>{value}</StatusLabel> : <span>{value}</span>;
}

/** A stage the orchestrator did not return: the ring and the words "Not checked", never an absent cell. */
function MissingCell({ name }: { name: StageName }) {
  const { mark, word } = STATUS_MARK.unknown;
  return (
    <li className="gt-flow-cell" data-stage={name} data-missing="true">
      <span className="gt-flow-name">{STAGE_LABEL[name]}</span>
      <StatusLabel kind={mark}>{word}</StatusLabel>
    </li>
  );
}

function StageCell({ stage, previous }: { stage: Stage; previous: StageSlot | undefined }) {
  const status = STATUS_MARK[stage.status];
  const gap = previous ? gapBetween(previous.stage, stage) : null;
  const { state } = stage;
  return (
    <li className="gt-flow-cell" data-stage={stage.name}>
      <span className="gt-flow-name">{STAGE_LABEL[stage.name]}</span>
      <span title={stage.comparedTo ? `compared to ${stage.comparedTo}` : undefined}>
        <StatusLabel kind={status.mark}>{status.word}</StatusLabel>
      </span>
      {gap && (
        <span className="gt-flow-gap">
          <Mark kind={gap.mark} /> against {STAGE_LABEL[previous!.name]}: {gap.word}
        </span>
      )}
      {!state.ok && state.error && <span className="gt-flow-err">{state.error}</span>}
      <dl className="gt-flow-facts">
        <Fact k="sha"><span className="gt-mono">{state.shortSha || (state.sha ? state.sha.slice(0, 7) : "—")}</span></Fact>
        <Fact k="age">{humanAge(state.ageMinutes)}</Fact>
        {stage.name === "ci" && state.conclusion && <Fact k="conclusion"><Word value={state.conclusion} /></Fact>}
        {stage.name === "deploy" && state.state && <Fact k="state"><Word value={state.state} /></Fact>}
      </dl>
      {stage.name === "live" && state.details && state.details.length > 0 && (
        <ul className="gt-flow-details">
          {state.details.slice(0, 3).map((d, i) => (
            <li key={i} className="gt-mono">{d.length > 60 ? `${d.slice(0, 60)}…` : d}</li>
          ))}
        </ul>
      )}
      {state.url && (
        <a href={state.url} target="_blank" rel="noopener noreferrer" className="gt-flow-link">
          View &rarr;
        </a>
      )}
    </li>
  );
}

export function StageFlow({ slots }: { slots: StageSlot[] }) {
  return (
    <ol className="gt-flow" aria-label="Pipeline stages">
      {slots.map((slot, i) =>
        slot.stage ? (
          <StageCell key={slot.name} stage={slot.stage} previous={slots[i - 1]} />
        ) : (
          <MissingCell key={slot.name} name={slot.name} />
        ),
      )}
    </ol>
  );
}

/** Before a trace: the chain unjudged, and what to do next. */
export function Untraced() {
  return (
    <>
      <TracePanel title="Pipeline flow" stamp="no trace yet">
        <UntracedFlow />
      </TracePanel>
      <TracePanel title="Recommended next" stamp="no trace yet">
        <p className="gt-ds-note">
          <Mark kind="notrun" />
          <span>Run a trace to see the one step that brings the chain back in sync.</span>
        </p>
      </TracePanel>
    </>
  );
}
