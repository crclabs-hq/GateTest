import type { ReactNode } from "react";
import Section from "./Section";
import { distribution, GITHUB_ACTION_MARKETPLACE_URL, NPM_CLI_URL, SOURCE_REPO_URL } from "@/app/lib/distribution";
import { PaidOnly } from "@/app/components/ScanCta";

export const PANEL_CLASS = "rounded-2xl border border-panel-border bg-panel text-panel-foreground";
export const VERDICT_CLASS = "rounded-lg border border-teal-400/30 bg-teal-500/10";
const EYEBROW_CLASS =
  "inline-flex items-center gap-2 px-3 py-1 rounded-full border border-border bg-[var(--surface-solid)] text-2xs text-muted font-mono uppercase tracking-widest mb-4";
const TRUST_PILL =
  "rounded-lg border border-border bg-[var(--surface-solid)] px-4 py-2 text-xs text-muted hover:text-foreground hover:border-accent/50 transition-colors";

export interface WorkflowStage {
  name: string;
  role: string;
  detail: string;
  color: string;
  border: string;
  text: string;
  panelText: string;
}

export interface WorkflowStep { n: string; t: string; d: string }
export interface CascadeRuleItem { n: number; label: string; condition: string; verdict: string }
export interface TitledCopyItem { title: string; body: string }

interface CascadeWorkflowSectionsProps {
  stages: readonly WorkflowStage[];
  stageGridClass: string;
  stageCardPadding: string;
  numberedStages?: boolean;
  answersTitle: string;
  answersLede: string;
  id: string;
  howItWorksEyebrow: string;
  howItWorksTitle: string;
  steps: readonly WorkflowStep[];
  flowStages: ReactNode;
  flowVerdictLabel: string;
  flowVerdictHeading: string;
  flowVerdictDetail: string;
  rulesTitle: string;
  rulesLede: ReactNode;
  rules: readonly CascadeRuleItem[];
  limitationsEyebrow: string;
  limitationsTitle: string;
  limitationsLede: string;
  limitations: readonly TitledCopyItem[];
  useCasesTitle: string;
  useCases: readonly TitledCopyItem[];
  operatorNote: string;
  showLaunchBadges: boolean;
  showLiveCounter: boolean;
  finalCtaLink: ReactNode;
}

export function CascadeWorkflowSections(p: CascadeWorkflowSectionsProps) {
  return (
    <>
      <Section title={p.answersTitle} lede={p.answersLede}>
        <div className={p.stageGridClass}>
          {p.stages.map((s, i) => (
            <div key={s.name} className={`card border ${s.border} ${p.stageCardPadding} bg-gradient-to-b ${s.color}`}>
              <div className={`text-xs font-mono font-bold ${s.text} mb-2`}>
                {p.numberedStages ? `STAGE ${i + 1} · ${s.name}` : s.name}
              </div>
              <div className="text-foreground font-semibold text-sm mb-2">{s.role}</div>
              <p className="text-muted text-xs leading-relaxed">{s.detail}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section id={p.id} alt eyebrow={p.howItWorksEyebrow} title={p.howItWorksTitle}>
        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-12">
          {p.steps.map((step) => (
            <div key={step.n} className="card p-5">
              <div className="text-accent font-mono text-xs mb-3">{step.n}</div>
              <div className="text-foreground font-semibold text-sm mb-2">{step.t}</div>
              <p className="text-muted text-xs leading-relaxed">{step.d}</p>
            </div>
          ))}
        </div>
        <div className={`${PANEL_CLASS} p-6 sm:p-8`}>
          {p.flowStages}
          <div className="flex justify-center mb-4">
            <svg width="32" height="32" viewBox="0 0 32 32" className="text-teal-400" aria-hidden="true">
              <path d="M16 4 L16 24 M10 18 L16 24 L22 18" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <div className={`${VERDICT_CLASS} p-5`}>
            <div className="text-2xs uppercase tracking-widest text-teal-300 font-mono mb-2">{p.flowVerdictLabel}</div>
            <div className="font-semibold mb-1">{p.flowVerdictHeading}</div>
            <div className="text-panel-muted text-sm leading-relaxed">{p.flowVerdictDetail}</div>
          </div>
        </div>
      </Section>

      <Section eyebrow="The cascade in plain English" title={p.rulesTitle} lede={p.rulesLede}>
        <ol className="space-y-3">
          {p.rules.map((rule) => (
            <li key={rule.n} className="card p-5">
              <div className="flex items-start gap-4">
                <div className="shrink-0 w-8 h-8 rounded-full bg-accent/10 border border-accent/30 text-accent font-mono text-xs font-bold flex items-center justify-center">
                  {rule.n}
                </div>
                <div className="flex-1">
                  <div className="text-foreground font-semibold text-sm mb-1.5">{rule.label}</div>
                  <div className="text-muted text-xs leading-relaxed mb-2">
                    If <span className="text-foreground-secondary">{rule.condition}</span>
                  </div>
                  <div className="inline-flex items-center gap-1.5 text-2xs font-mono">
                    <span className="text-muted">→</span>
                    <span className="text-accent">{rule.verdict}</span>
                  </div>
                </div>
              </div>
            </li>
          ))}
        </ol>
      </Section>

      <Section alt>
        <div className="max-w-2xl mb-10 sm:mb-14">
          <div className={`${EYEBROW_CLASS} border-amber-500/30 text-amber-700`}>{p.limitationsEyebrow}</div>
          <h2 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-foreground [text-wrap:balance]">
            {p.limitationsTitle}
          </h2>
          <p className="mt-4 text-base sm:text-lg text-foreground-secondary leading-relaxed">{p.limitationsLede}</p>
        </div>
        <div className="grid sm:grid-cols-2 gap-4">
          {p.limitations.map((l) => (
            <div key={l.title} className="card p-5">
              <div className="text-foreground font-semibold text-sm mb-2">{l.title}</div>
              <p className="text-muted text-xs leading-relaxed">{l.body}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section title={p.useCasesTitle}>
        <div className="grid sm:grid-cols-3 gap-4">
          {p.useCases.map((u, i) => (
            <div key={u.title} className="card p-5">
              <div className="text-accent font-mono text-xs mb-3">Case {i + 1}</div>
              <div className="text-foreground font-semibold text-sm mb-3 leading-snug">{u.title}</div>
              <p className="text-muted text-xs leading-relaxed">{u.body}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section alt>
        <div className="mx-auto max-w-3xl text-center">
          <p className="text-foreground-secondary text-sm leading-relaxed">{p.operatorNote}</p>
        </div>
        <div className="mt-10 flex flex-wrap items-center justify-center gap-4 sm:gap-6">
          {distribution.actionPublic && (
            <a href={GITHUB_ACTION_MARKETPLACE_URL} className={TRUST_PILL}>
              GitHub Action on the GitHub Marketplace
            </a>
          )}
          <a href={distribution.actionPublic ? SOURCE_REPO_URL : NPM_CLI_URL} className={TRUST_PILL}>
            {distribution.actionPublic ? "Free local CLI — github.com/crclabs-hq/gatetest" : "Free local CLI — @gatetest/cli on npm"}
          </a>
          {p.showLaunchBadges ? (
            <div className="rounded-lg border border-border bg-[var(--surface-solid)] px-4 py-2 text-xs text-muted">
              Launching on Hacker News
            </div>
          ) : null}
          {p.showLiveCounter ? (
            <div className="text-xs text-muted font-mono">Live scan counter — wiring in flight</div>
          ) : null}
        </div>
        <div className="mx-auto max-w-3xl mt-14">
          <div className={`${PANEL_CLASS} p-8 sm:p-10 text-center`}>
            <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight mb-3">Try it on your own repo.</h2>
            <p className="text-panel-muted mb-7 leading-relaxed">
              <PaidOnly>$29 Quick scan. No signup needed before checkout. No card stored after the scan completes.</PaidOnly>
            </p>
            {p.finalCtaLink}
          </div>
        </div>
      </Section>
    </>
  );
}
