"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const repoInput = require("./parse-repo") as {
  classifyRepoInput: (s: string) => { ok: true; href: string } | { ok: false; reason: string };
  REASON_TEXT: Record<string, string>;
  MAX_INPUT_LENGTH: number;
};

/**
 * Empty, typing, invalid, unsupported host and loading are all reachable here
 * with no network. The field keeps what the visitor typed; the sentence under
 * it says what is wrong and shows a valid example.
 */
export default function ScoreForm() {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [pending, startTransition] = useTransition();

  function fail(code: string) {
    setReason(code);
    input.current?.focus();
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    const r = repoInput.classifyRepoInput(value);
    if (!r.ok) return fail(r.reason);
    setReason("");
    startTransition(() => router.push(r.href));
  }

  function paste(e: React.ClipboardEvent<HTMLInputElement>) {
    // maxLength would cut an over-long paste silently, and the cut text might
    // still parse as a different repository. Keep the field, say why.
    if (e.clipboardData.getData("text").length > repoInput.MAX_INPUT_LENGTH) {
      e.preventDefault();
      fail("too_long");
    }
  }

  const state = reason === "unsupported_host" ? "unsupported-host" : reason ? "invalid" : pending ? "loading" : value ? "typing" : "empty";
  return (
    <form onSubmit={submit} className="max-w-xl" noValidate data-state={state} aria-busy={pending || undefined}>
      <label htmlFor="score-repo" className="block text-sm font-medium text-foreground">Repository</label>
      <div className="mt-2 flex flex-col gap-3 sm:flex-row">
        <input
          ref={input}
          id="score-repo"
          name="repo"
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={repoInput.MAX_INPUT_LENGTH}
          placeholder="owner/name or https://…"
          value={value}
          onChange={(e) => { setValue(e.target.value); if (reason) setReason(""); }}
          onPaste={paste}
          aria-invalid={reason ? true : undefined}
          aria-describedby={reason ? "score-repo-error score-repo-hint" : "score-repo-hint"}
          className="min-h-11 w-full min-w-0 rounded-lg border border-border bg-[var(--surface-solid)] px-4 text-base text-foreground"
        />
        <button type="submit" disabled={pending} className="btn-cta inline-flex min-h-11 shrink-0 items-center justify-center whitespace-nowrap px-6 py-3 text-sm disabled:opacity-60">
          {pending ? "Looking up…" : "Show score"}
        </button>
      </div>
      <p id="score-repo-hint" className="mt-2 text-sm text-muted">Works for repositories on GitHub and Merjax.</p>
      {reason && <p id="score-repo-error" role="alert" className="mt-2 text-sm text-danger">{repoInput.REASON_TEXT[reason] || repoInput.REASON_TEXT.bad_url}</p>}
    </form>
  );
}
