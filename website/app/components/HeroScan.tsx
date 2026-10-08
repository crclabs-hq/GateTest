"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { heroTarget, HERO_EXAMPLES } from "../lib/hero-target";
import { appInstallUrl } from "../lib/github-app-permissions";
import { CLI_QUICK_COMMAND } from "../lib/distribution";
import { copyToClipboard } from "./CopyButton";
import { StateGlyph } from "./StateGlyph";

/**
 * The home hero's actions (onboarding audit 2026-10-08, PR 1b):
 *   1. one box, "Repository or website URL", and the page's ONE primary
 *      button. A repository goes to /playground, a site to /web, and both
 *      start scanning on arrival (lib/hero-target.js decides);
 *   2. public examples that start a scan when clicked;
 *   3. "Install the GitHub App" as the second, outlined button;
 *   4. the npx line with a Copy button whose result is said out loud.
 * No account is needed for any of them, and the page says so.
 */

const INPUT_ID = "hero-scan-input";
const ERROR_ID = "hero-scan-error";
const CHIP = "v2-btn !h-auto min-h-11 v2-mono !text-[13px] !font-medium";

type CopyState = "idle" | "copied" | "blocked";

export function HeroScan() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [copy, setCopy] = useState<CopyState>("idle");

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const t = heroTarget(value);
    if (t.kind === "invalid") {
      setError(t.reason);
      return;
    }
    setError(null);
    setOpening(true);
    router.push(t.href);
  }

  async function copyCommand() {
    const ok = await copyToClipboard(CLI_QUICK_COMMAND);
    setCopy(ok ? "copied" : "blocked");
  }

  return (
    <div>
      <form id="scan" onSubmit={submit} noValidate className="max-w-3xl scroll-mt-24" aria-label="Scan a repository or website">
        <label htmlFor={INPUT_ID} className="mb-1.5 block text-[13px] text-[var(--v2-muted)]">
          Repository or website URL
        </label>
        <div className="flex flex-col gap-2 rounded-[12px] border border-[var(--v2-fg)] bg-[var(--v2-bg)] p-1.5 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--v2-fg)] sm:flex-row">
          <input
            id={INPUT_ID}
            name="target"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={value}
            onChange={(e) => { setValue(e.target.value); setError(null); }}
            placeholder="github.com/owner/repo or https://your-site"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? ERROR_ID : undefined}
            className="min-h-11 min-w-0 flex-1 border-0 bg-transparent px-2.5 py-2 font-mono text-[15px] text-[var(--v2-fg)] placeholder:text-[var(--v2-muted)] focus:outline-none"
          />
          <button type="submit" className="v2-btn v2-btn-primary !h-auto min-h-11 justify-center" aria-busy={opening || undefined}>
            Scan
          </button>
        </div>

        {error && (
          <p id={ERROR_ID} role="alert" className="mt-2 text-sm text-[var(--v2-fg)]">
            {error}
          </p>
        )}
        <p role="status" className="mt-2 min-h-5 text-sm text-[var(--v2-muted)]">
          {opening && <StateGlyph state="queued" label="Opening the scan" />}
        </p>

        <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-[var(--v2-muted)]">Try a public example:</span>
          {HERO_EXAMPLES.map((example) => {
            const t = heroTarget(example);
            return t.kind === "invalid" ? null : (
              <Link key={example} href={t.href} className={CHIP} onClick={() => setOpening(true)}>
                {example}
              </Link>
            );
          })}
          <span className="text-[var(--v2-muted)]">No account needed.</span>
        </div>
      </form>

      <div className="mt-8 flex flex-wrap items-center gap-3">
        <a href={appInstallUrl()} className="v2-btn !h-auto min-h-11">Install the GitHub App</a>
        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <code className="v2-mono min-w-0 max-w-full break-all rounded-[8px] border border-[var(--v2-line)] px-3 py-2 text-[13px] text-[var(--v2-fg)]">
            {CLI_QUICK_COMMAND}
          </code>
          <button type="button" onClick={copyCommand} className="v2-btn !h-auto min-h-11" aria-label="Copy the npx command">
            Copy
          </button>
          <span aria-live="polite" className="text-sm">
            {copy === "copied" && <StateGlyph state="pass" label="Copied" />}
            {copy === "blocked" && <StateGlyph state="failed" label="Copy blocked. Select the command instead." />}
          </span>
        </span>
      </div>
    </div>
  );
}
