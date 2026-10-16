"use client";

/**
 * <NotifySignup> — "email me once when it opens" form, posting to
 * /api/notify with a topic tag.
 *
 * Three honest outcomes, never a fourth (Bible Forbidden #4; onboarding audit
 * 05-synthesis.md §3, §5 rule 8):
 *   - recorded: ONLY when the server answered 2xx with `ok: true`;
 *   - refused / failed: one sentence saying nothing was stored, and what to
 *     do next, under role="alert";
 *   - sending: the button says so and cannot be pressed twice.
 * Status is shape plus word (StateGlyph), never hue: the old version said
 * success in emerald and failure in red.
 *
 * Before hydration the form cannot submit at all: the button is disabled
 * until React has mounted, and the field has no `name`. A native submit
 * would be a GET to this page with the address in the query string (proxy
 * logs, history, Referer) and no outcome shown: a leak and a silent failure
 * (PR #6496 review). Without JavaScript the visitor is told so.
 *
 * Rehabilitated 2026-10-15 for /connect/gluecron (onboarding PR 9). It had no
 * caller before that; the module pages' penetration-testing notice uses mail.
 */

import { useId, useState, useSyncExternalStore, type FormEvent } from "react";
import { StateGlyph } from "./StateGlyph";

type Phase = "idle" | "sending" | "recorded" | "failed";

/** What to say when the server or the network refused. Nothing raw reaches the visitor. */
export function notifyFailureSentence(status: number | "network"): string {
  if (status === "network") return "Could not reach GateTest, so nothing was stored. Check your connection and try again.";
  if (status === 400) return "That does not look like an email address. Check it and try again.";
  if (status === 429) return "Too many tries from this network. Wait a minute, then try again.";
  return "Could not save it just now, so nothing was stored. Try again in a minute.";
}

/**
 * True only when the body is JSON whose `ok` is exactly true. A body that is
 * not JSON at all (a proxy's HTML error page) is a refusal, said as one —
 * never swallowed into a default (our own errorSwallow rule flagged the
 * first cut, `res.json().catch(() => null)`, on Gluecron CI run 60).
 */
export function bodySaysOk(body: string): boolean {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return false;
  }
  return typeof data === "object" && data !== null && (data as { ok?: unknown }).ok === true;
}

const noSubscribe = () => () => {};

/** False on the server and during the pre-hydration paint; true once React runs in the browser. */
function useHydrated(): boolean {
  return useSyncExternalStore(noSubscribe, () => true, () => false);
}

interface NotifySignupProps {
  readonly topic: string;
  /** The visible label above the field. */
  readonly label: string;
  /** One line under the form saying what the address is used for. */
  readonly note: string;
  /** The sentence shown once the server has recorded the address. */
  readonly recordedText: string;
  readonly placeholder?: string;
  readonly buttonLabel?: string;
}

export default function NotifySignup({
  topic,
  label,
  note,
  recordedText,
  placeholder = "you@company.dev",
  buttonLabel = "Notify me",
}: NotifySignupProps) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [failure, setFailure] = useState("");
  const hydrated = useHydrated();

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!hydrated || phase === "sending") return;
    setPhase("sending");
    setFailure("");
    let status: number | "network";
    let ok = false;
    try {
      const res = await fetch("/api/notify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, topic }),
      });
      status = res.status;
      ok = res.ok && bodySaysOk(await res.text());
    } catch {
      status = "network";
    }
    if (ok) {
      setPhase("recorded");
    } else {
      setPhase("failed");
      setFailure(notifyFailureSentence(status));
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-2 w-full max-w-md" aria-describedby={`${id}-note`}>
      <label htmlFor={`${id}-email`} className="text-sm font-medium text-foreground">
        {label}
      </label>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          id={`${id}-email`}
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(ev) => setEmail(ev.target.value)}
          placeholder={placeholder}
          disabled={phase === "recorded"}
          className="flex-1 min-w-0 min-h-11 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
        />
        <button
          type="submit"
          disabled={!hydrated || phase === "sending" || phase === "recorded"}
          className="v2-btn justify-center min-h-11 disabled:opacity-60"
        >
          {phase === "sending" ? "Sending…" : buttonLabel}
        </button>
      </div>
      <p id={`${id}-note`} className="text-xs text-muted">
        {note}
      </p>
      <noscript>
        <p className="text-sm text-foreground">This form needs JavaScript. Nothing is sent without it.</p>
      </noscript>
      {/* Always in the DOM so a screen reader hears the change when it lands. */}
      <p role="status" className="text-sm text-foreground min-h-5" data-phase={phase}>
        {phase === "recorded" && <StateGlyph state="pass" label={recordedText} />}
      </p>
      {phase === "failed" && (
        <p role="alert" className="text-sm text-foreground">
          <StateGlyph state="failed" label={failure} />
        </p>
      )}
    </form>
  );
}
