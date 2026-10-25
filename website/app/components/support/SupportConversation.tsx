"use client";

/**
 * The support conversation UI — rendered by the widget on every page, by
 * /support and by the dashboard panel (one component, three frames).
 *
 * Honest states (Craig's non-negotiable: "when the model is off or the cap
 * is hit, the UI says so; never a fake answer"). Every reply is labelled
 * with what the server says happened to it:
 *   answered      "Checked against GateTest's published information" + sources
 *   facts_only    "From the published information only" — and why: the
 *                 model is off, a limit was reached, or it is unavailable
 *   handoff       "Passed to a person" — ticket filed / not filed / needs an
 *                 address (then an e-mail field appears)
 *   refused       "Outside what I can help with"
 * The agent is introduced as an AI before the first message, every time.
 *
 * Accessibility: the transcript is a role="log" live region (polite); the
 * labels above are text, never colour alone; every control has a visible
 * label or an aria-label; the e-mail field has a real <label>; Enter sends,
 * Shift+Enter is a newline.
 */

import { useEffect, useId, useRef, useState } from "react";
import { useSupportChat, type Turn } from "./useSupportChat";

export const STARTER_PROMPTS = [
  "What's the difference between Quick Scan and Full Scan?",
  "What is your refund policy?",
  "How many modules does a Full Scan run?",
];

/** The label for a reply — one definition, pinned by the e2e spec. */
export function stateLabel(t: Turn): string | null {
  if (t.role !== "assistant") return null;
  if (t.failed) return "Not answered";
  switch (t.state) {
    case "answered": return "Checked against GateTest's published information";
    case "facts_only":
      if (t.modelState === "off") return "From the published information only — detailed answers are switched off";
      if (t.modelState === "capped") return "From the published information only — a usage limit was reached";
      if (t.modelState === "unavailable") return "From the published information only — detailed answers are unavailable";
      return "From the published information only";
    case "handoff":
      if (t.ticket === "filed") return "Passed to a person — they will reply by e-mail";
      if (t.ticket === "failed") return "Could not be passed to a person automatically";
      return "Needs a person";
    case "refused": return "Outside what I can help with";
    default: return null;
  }
}

function Reply({ turn }: { turn: Turn }) {
  const label = stateLabel(turn);
  const isUser = turn.role === "user";
  return (
    <li className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
          isUser ? "bg-accent text-white rounded-br-sm" : "bg-background-alt text-foreground border border-border rounded-bl-sm"
        }`}
        data-state={turn.state || (turn.failed ? "failed" : undefined)}
      >
        <span className="sr-only">{isUser ? "You said:" : "Support agent:"}</span>
        <p className="whitespace-pre-wrap">{turn.content}</p>
        {label && <p className="mt-2 text-[11px] font-semibold text-muted" data-testid="support-state">{label}</p>}
        {turn.citations && turn.citations.length > 0 && (
          <ul className="mt-1 space-y-0.5 text-[11px]" aria-label="Sources">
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
      <div className="flex gap-2">
        <input
          id={`${id}-email`}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-describedby={error ? `${id}-error` : undefined}
          aria-invalid={error ? true : undefined}
          className="flex-1 px-3 py-2 rounded-lg border border-border bg-background text-sm"
        />
        <button type="submit" disabled={busy} className="btn-primary px-3 py-2 text-xs">Send to a person</button>
      </div>
      {error && <p id={`${id}-error`} className="text-xs font-semibold">{error}</p>}
      <p className="text-[11px] text-muted">Used only to reply to this conversation. It is not used to look up any account.</p>
    </form>
  );
}

export function SupportConversation({ variant, autoFocus = false }: { variant: "widget" | "page" | "panel"; autoFocus?: boolean }) {
  const { turns, busy, rated, send, rate, reset, conversationId } = useSupportChat();
  const [draft, setDraft] = useState("");
  const [rateNote, setRateNote] = useState<string | null>(null);
  const endRef = useRef<HTMLLIElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const inputId = useId();

  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [turns, busy]);
  useEffect(() => {
    if (!autoFocus) return undefined;
    const t = setTimeout(() => inputRef.current?.focus(), 60);
    return () => clearTimeout(t);
  }, [autoFocus]);

  const last = [...turns].reverse().find((t) => t.role === "assistant");
  const askContact = Boolean(last && last.needsContact);
  const canRate = Boolean(conversationId && turns.some((t) => t.role === "assistant" && !t.failed));

  function submit() {
    const text = draft;
    setDraft("");
    void send(text);
  }

  return (
    <div className={`flex flex-col ${variant === "widget" ? "h-full" : ""}`}>
      <ul
        role="log"
        aria-live="polite"
        aria-label="Support conversation"
        className={`flex-1 overflow-y-auto px-4 py-4 space-y-4 ${variant === "panel" ? "max-h-96" : variant === "page" ? "min-h-[16rem] max-h-[60vh]" : ""}`}
      >
        {turns.length === 0 && (
          <li className="space-y-3 list-none">
            <p className="text-sm text-foreground leading-relaxed">
              I&apos;m GateTest&apos;s AI support assistant. I answer from GateTest&apos;s published prices, policies and
              {variant === "panel" ? " your own account" : " product information"}, and pass anything else to a person.
            </p>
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
        <li ref={endRef} aria-hidden className="list-none" />
      </ul>

      <div className="border-t border-border p-3 space-y-2 bg-background">
        {askContact && <ContactForm busy={busy} onSubmit={(email) => void send("Please have a person reply to me by e-mail.", { contactEmail: email })} />}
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
        <div className="flex items-end gap-2">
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
            className="flex-1 resize-none px-3 py-2 rounded-lg border border-border bg-background text-foreground placeholder:text-muted text-sm focus:outline-none focus:ring-2 focus:ring-accent/30 disabled:opacity-50 max-h-32"
          />
          <button type="button" onClick={submit} disabled={!draft.trim() || busy} className="shrink-0 btn-primary px-3 py-2 text-sm" aria-label="Send message">Send</button>
        </div>
        <div className="flex items-center justify-between text-[10px] text-muted">
          <span>AI assistant — prices and policies are quoted from the <a className="underline" href="/legal/refunds">published pages</a>.</span>
          {turns.length > 0 && <button type="button" onClick={reset} className="underline">Start over</button>}
        </div>
      </div>
    </div>
  );
}
