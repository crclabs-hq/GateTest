"use client";

/**
 * The support conversation UI — rendered by the widget on every page, by
 * /support and by the dashboard panel (one component, three frames).
 *
 * Honest states (Craig's non-negotiable: "when the model is off or the cap
 * is hit, the UI says so; never a fake answer"). Every reply is labelled
 * with what the server says happened to it:
 *   answered      "Checked against GateTest's published information" + sources
 *                 (only when the sources arrived; otherwise "Not checked")
 *   facts_only    "From the published information only" — and why: the
 *                 model is off, a limit was reached, or it is unavailable
 *   handoff       "Passed to a person" — ticket filed / not filed / needs an
 *                 address (then an e-mail field appears)
 *   refused       "Outside what I can help with"
 * With the agent off (the privacy gate) the intro says answers are
 * published-information only and nothing is kept, and there is no rating,
 * no address field and no "ask a person" button — the page gives the
 * support address instead.
 * The agent is introduced as an AI before the first message, every time.
 *
 * Accessibility: the transcript is a role="log" a screen reader can move
 * through (and focus, to scroll it by keyboard), but it is NOT live — a
 * 6,000-character reply read out whole buries the answer. Each reply is
 * announced through a separate polite status instead: its fixed lead and
 * how many sources it has (lib/support/client.js announcement). The labels
 * above are text, never colour alone; every control has a visible label or
 * an aria-label; the e-mail field has a real <label>; Enter sends,
 * Shift+Enter is a newline.
 *
 * Narrow screens: a textarea's or an input's intrinsic width (cols=20 /
 * size=20, ~200px) is its min-content contribution, so the composer row
 * could not be narrower than 270px. /support's <main> is mx-auto inside a
 * flex column, which sizes it fit-content — never below its min-content —
 * so at 320px it came out 328px wide and the page scrolled 8px sideways.
 * The fields are w-0 + flex-1 (they still fill the row, but no longer set a
 * minimum) and min-w-0. Replies and source titles wrap anywhere, so an
 * unbroken URL in a long reply cannot widen the page or the log either.
 */

import { useEffect, useId, useRef, useState } from "react";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { useSupportChat, type Turn } from "./useSupportChat";

// CommonJS interop — the labels and the hand-off message are plain
// functions and strings the unit tests run (lib/support/client.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const client = require("@/app/lib/support/client") as {
  stateLabel(t: Turn): string | null;
  PERSON_REQUEST_MESSAGE: string;
  INTRO: { agent: string; panelAgent: string; stateless: string; panelStateless: string };
};
/** The label for a reply — one definition, pinned by the unit and e2e specs. */
export const stateLabel = client.stateLabel;
const { PERSON_REQUEST_MESSAGE, INTRO } = client;

export const STARTER_PROMPTS = [
  "What's the difference between Quick Scan and Full Scan?",
  "What is your refund policy?",
  "How many modules does a Full Scan run?",
];

function Reply({ turn }: { turn: Turn }) {
  const label = stateLabel(turn);
  const isUser = turn.role === "user";
  return (
    <li className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-5/6 rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
          isUser ? "bg-accent text-white rounded-br-sm" : "bg-background-alt text-foreground border border-border rounded-bl-sm"
        }`}
        data-state={turn.state || (turn.failed ? "failed" : undefined)}
      >
        <span className="sr-only">{isUser ? "You said:" : "Support agent:"}</span>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.content}</p>
        {label && <p className="mt-2 text-2xs font-semibold text-muted" data-testid="support-state">{label}</p>}
        {turn.citations && turn.citations.length > 0 && (
          <ul className="mt-1 space-y-0.5 text-2xs [overflow-wrap:anywhere]" aria-label="Sources">
            {turn.citations.map((c) => (
              <li key={c.id}><a className="underline" href={c.url}>{c.title}</a></li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

function ContactForm({ onSubmit, busy }: { onSubmit: (email: string) => void; busy: boolean }) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      noValidate
      className="rounded-lg border border-border p-3 space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setError("Enter an e-mail address a person can reply to."); return; }
        setError(null);
        onSubmit(email.trim());
      }}
    >
      <label htmlFor={`${id}-email`} className="block text-xs font-semibold">Where should a person reply?</label>
      <div className="flex gap-2 min-w-0">
        <input
          id={`${id}-email`}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-describedby={error ? `${id}-error` : undefined}
          aria-invalid={error ? true : undefined}
          className="flex-1 w-0 min-w-0 px-3 py-2 rounded-lg border border-border bg-background text-sm"
        />
        <button type="submit" disabled={busy} className="shrink-0 btn-primary px-3 py-2 text-xs">Send to a person</button>
      </div>
      {error && <p id={`${id}-error`} className="text-xs font-semibold">{error}</p>}
      <p className="text-2xs text-muted">Used only to reply to this conversation. It is not used to look up any account.</p>
    </form>
  );
}

export function SupportConversation({ variant, autoFocus = false }: { variant: "widget" | "page" | "panel"; autoFocus?: boolean }) {
  const { mode, turns, busy, rated, announce, send, rate, reset, conversationId } = useSupportChat();
  const [draft, setDraft] = useState("");
  const [rateNote, setRateNote] = useState<string | null>(null);
  const logRef = useRef<HTMLUListElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const inputId = useId();

  // Keep the newest turn in view by scrolling the LOG, never the page:
  // scrollIntoView() also scrolls every scrollable ancestor, which dragged
  // /dashboard down to this panel on load whenever a conversation was
  // restored, and again on every reply. Nothing to follow before the first turn.
  useEffect(() => {
    const log = logRef.current;
    if (log && (turns.length > 0 || busy)) log.scrollTop = log.scrollHeight;
  }, [turns, busy]);
  useEffect(() => {
    if (!autoFocus) return undefined;
    const t = setTimeout(() => inputRef.current?.focus(), 60);
    return () => clearTimeout(t);
  }, [autoFocus]);

  // Agent off (or not known to be on): nothing is kept, so there is no
  // conversation to rate and no person this page can pass it to.
  const agent = mode === "agent";
  const last = [...turns].reverse().find((t) => t.role === "assistant");
  const askContact = agent && Boolean(last && last.needsContact);
  const offerPerson = agent && Boolean(last && last.offerPerson) && !askContact;
  const canRate = agent && Boolean(conversationId && turns.some((t) => t.role === "assistant" && !t.failed));
  const intro = variant === "panel" ? (agent ? INTRO.panelAgent : INTRO.panelStateless) : (agent ? INTRO.agent : INTRO.stateless);

  function submit() {
    const text = draft;
    setDraft("");
    void send(text);
  }

  return (
    <div className={`flex flex-col min-w-0 ${variant === "widget" ? "h-full" : ""}`}>
      {/* The reply, summarised, for a screen reader (the log is not live). */}
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="support-announcement">{announce}</p>
      <ul
        ref={logRef}
        role="log"
        aria-live="off"
        aria-label="Support conversation"
        tabIndex={0}
        className={`flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-4 py-4 space-y-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/30 ${variant === "panel" ? "max-h-96" : variant === "page" ? "min-h-64 max-h-screen-60" : ""}`}
      >
        {turns.length === 0 && (
          <li className="space-y-3 list-none">
            <p className="text-sm text-foreground leading-relaxed" data-testid="support-intro" data-mode={mode}>{intro}</p>
            {!agent && (
              <p className="text-sm">
                <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
              </p>
            )}
            <p className="text-xs text-muted">I can&apos;t make refunds, plan changes or anything else that involves money — a person does that.</p>
            <div className="space-y-2">
              {STARTER_PROMPTS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => void send(p)}
                  className="block w-full text-left text-sm px-3 py-2 rounded-lg border border-border bg-background hover:border-accent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
                >
                  {p}
                </button>
              ))}
            </div>
          </li>
        )}
        {turns.map((t, i) => <Reply key={i} turn={t} />)}
        {busy && <li className="text-xs text-muted" aria-live="off">Working on an answer…</li>}
      </ul>

      <div className="border-t border-border p-3 space-y-2 bg-background">
        {askContact && <ContactForm busy={busy} onSubmit={(email) => void send(PERSON_REQUEST_MESSAGE, { contactEmail: email })} />}
        {offerPerson && (
          <button type="button" disabled={busy} onClick={() => void send(PERSON_REQUEST_MESSAGE)} className="btn-primary px-3 py-2 text-xs">
            Ask a person to reply by e-mail
          </button>
        )}
        {canRate && (
          <div className="flex items-center gap-2 text-xs" role="group" aria-label="Rate this conversation">
            <span className="text-muted">{rated ? `Thanks — you rated this conversation ${rated === "up" ? "helpful" : "not helpful"}.` : "Was this helpful?"}</span>
            {!rated && (
              <>
                <button type="button" className="underline" onClick={async () => setRateNote((await rate("up")) ? null : "Your rating was not recorded — try again.")}>Yes</button>
                <button type="button" className="underline" onClick={async () => setRateNote((await rate("down")) ? null : "Your rating was not recorded — try again.")}>No</button>
              </>
            )}
            {rateNote && <span role="status">{rateNote}</span>}
          </div>
        )}
        <div className="flex items-end gap-2 min-w-0">
          <label htmlFor={inputId} className="sr-only">Your question</label>
          <textarea
            id={inputId}
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } }}
            rows={1}
            maxLength={2000}
            placeholder="Ask about GateTest…"
            disabled={busy}
            className="flex-1 w-0 min-w-0 resize-none px-3 py-2 rounded-lg border border-border bg-background text-foreground placeholder:text-muted text-sm focus:outline-none focus:ring-2 focus:ring-accent/30 disabled:opacity-50 max-h-32"
          />
          <button type="button" onClick={submit} disabled={!draft.trim() || busy} className="shrink-0 btn-primary px-3 py-2 text-sm" aria-label="Send message">Send</button>
        </div>
        <div className="flex items-center justify-between gap-2 text-2xs text-muted">
          <span className="min-w-0">AI assistant — prices and policies are quoted from the <a className="underline" href="/legal/refunds">published pages</a>.</span>
          {turns.length > 0 && <button type="button" onClick={reset} className="shrink-0 underline">Start over</button>}
        </div>
      </div>
    </div>
  );
}
