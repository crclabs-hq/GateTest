"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseRepo } = require("./parse-repo") as { parseRepo: (s: string) => { path: string } | null };

export default function ScoreForm() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState("");

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseRepo(value);
    if (!parsed) {
      setError("Enter a repository as owner/name or paste its URL.");
      return;
    }
    setError("");
    router.push(parsed.path);
  }

  return (
    <form onSubmit={submit} className="max-w-xl" noValidate>
      <label htmlFor="score-repo" className="block text-sm font-medium text-foreground">Repository</label>
      <div className="mt-2 flex flex-col gap-3 sm:flex-row">
        <input
          id="score-repo"
          name="repo"
          type="text"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="owner/name or https://…"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "score-repo-error" : undefined}
          className="min-h-11 w-full rounded-lg border border-border bg-[var(--surface-solid)] px-4 text-base text-foreground"
        />
        <button type="submit" className="btn-cta inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm">
          Show score
        </button>
      </div>
      {error && <p id="score-repo-error" role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </form>
  );
}
