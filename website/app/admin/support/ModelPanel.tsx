"use client";

/**
 * The "Model" panel of /admin/support: whether the support agent is answering
 * with the model, the caps around it, and the on / off control.
 *
 * Answering means ALL THREE of: the control is on, the daily cap is set, a
 * platform key is present (the budget gate checks the same three first). Any
 * other state says it is not calling the model and why, in words, beside a
 * ring mark: not answering is a state, not a finding.
 */

import { Mark, Panel } from "../_ui";
import type { ReadView } from "../_ui";

export interface ModelConfig {
  dailyCapUsd: number | null;
  dailyCap: string;
  callCaps: { perConversation: number; perIpPerDay: number } | string;
  control: { value: string; updatedAt?: string; updatedBy?: string };
  modelOn: boolean;
  apiKeyPresent: boolean;
  heldTodayMicros: number;
  bookedTodayMicros: number;
  envNames: string[];
  retention: string;
}

export const usd = (n: number) => `$${n.toFixed(4)}`;

export function isAnswering(cfg: ModelConfig): boolean {
  return Boolean(cfg.modelOn && cfg.dailyCapUsd !== null && cfg.apiKeyPresent);
}

function Facts({ cfg }: { cfg: ModelConfig }) {
  const caps = typeof cfg.callCaps === "string" ? cfg.callCaps : `${cfg.callCaps.perConversation} per conversation, ${cfg.callCaps.perIpPerDay} per client per day`;
  return (
    <ul className="gt-ds-rows">
      <li>
        <span className="gt-k">Control</span>
        <span className="gt-v">
          <span className="gt-mono">{cfg.control.value}</span>
          {cfg.control.updatedBy ? ` (set by ${cfg.control.updatedBy})` : ""}
        </span>
      </li>
      <li>
        <span className="gt-k">Daily cap</span>
        <span className="gt-v">
          {cfg.dailyCapUsd !== null ? usd(cfg.dailyCapUsd) : cfg.dailyCap} <span className="gt-mono">({cfg.envNames[0]})</span>
        </span>
      </li>
      <li><span className="gt-k">Call caps</span><span className="gt-v">{caps}</span></li>
      <li><span className="gt-k">Platform key</span><span className="gt-v">{cfg.apiKeyPresent ? "present" : "missing"}</span></li>
      <li>
        <span className="gt-k">Conversation retention</span>
        <span className="gt-v">
          {cfg.retention} <span className="gt-mono">({cfg.envNames[3]})</span>
        </span>
      </li>
      <li>
        <span className="gt-k">Today</span>
        <span className="gt-v">
          {usd(cfg.bookedTodayMicros / 1e6)} booked, {usd(cfg.heldTodayMicros / 1e6)} held by calls in flight
        </span>
      </li>
    </ul>
  );
}

export function ModelPanel({
  view,
  busy,
  error,
  onSet,
}: {
  view: ReadView<ModelConfig>;
  busy: boolean;
  error: string | null;
  onSet: (model: "on" | "off") => void;
}) {
  return (
    <Panel
      title="Model"
      view={view}
      what="the model state"
      consequence="Whether the agent is answering with the model or from the fact sheet only was not read."
      cannotTell={{ explain: "The server answered, but could not say whether the agent is answering with the model. No state is shown because none was read." }}
    >
      {(cfg) => {
        const answering = isAnswering(cfg);
        return (
          <>
            <p className="gt-ds-note">
              <Mark kind={answering ? "pass" : "notrun"} />
              <span>
                {answering
                  ? "Answering with the model (within the caps below)."
                  : "Not calling the model: answering from the fact sheet only and handing off to a person."}
              </span>
            </p>
            <Facts cfg={cfg} />
            {error && (
              <p role="alert" className="gt-admin-callout">
                {error}
              </p>
            )}
            <div className="gt-ds-foot">
              <button type="button" className="gt-admin-btn" disabled={busy || cfg.modelOn} onClick={() => onSet("on")}>
                Turn model on
              </button>
              <button type="button" className="gt-admin-btn" disabled={busy || !cfg.modelOn} onClick={() => onSet("off")}>
                Turn model off
              </button>
              <span className="gt-ds-hint">Changes the live switch at once</span>
            </div>
          </>
        );
      }}
    </Panel>
  );
}
