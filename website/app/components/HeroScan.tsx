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
const CHIP = "v2-btn hm-chip v2-mono";

type CopyState = "idle" | "copied" | "blocked";

export function HeroScan() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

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

  return (
    <form id="scan" onSubmit={submit} noValidate className="hm-scanform scroll-mt-24" aria-label="Scan a repository or website">
      <label htmlFor={INPUT_ID} className="sr-only">
        Repository or website URL
      </label>
      <div className="hm-field">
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
          className="hm-field-input"
        />
        <button type="submit" className="v2-btn v2-btn-primary v2-btn-white hm-scan-go" aria-busy={opening || undefined}>
          Scan
        </button>
      </div>

      {error && (
        <p id={ERROR_ID} role="alert" className="hm-scan-msg">
          {error}
        </p>
      )}
      <p role="status" className="hm-scan-msg hm-scan-status">
        {opening && <StateGlyph state="queued" label="Opening the scan" />}
      </p>

      <div className="hm-chips">
        <span>Public examples, no account:</span>
        {HERO_EXAMPLES.map((example) => {
          const t = heroTarget(example);
          return t.kind === "invalid" ? null : (
            <Link key={example} href={t.href} className={CHIP} onClick={() => setOpening(true)}>
              {example}
            </Link>
          );
        })}
      </div>
    </form>
  );
}

/**
 * The two other ways in, set under the hero picture: the GitHub App, and the
 * npx line with a Copy button whose result is said out loud.
 */
export function HeroInstall() {
  const [copy, setCopy] = useState<CopyState>("idle");

  async function copyCommand() {
    const ok = await copyToClipboard(CLI_QUICK_COMMAND);
    setCopy(ok ? "copied" : "blocked");
  }

  return (
    <div className="hm-install">
      <a href={appInstallUrl()} className="v2-btn hm-install-btn">Install the GitHub App</a>
      <span className="hm-install-cmd">
        <code className="v2-mono">{CLI_QUICK_COMMAND}</code>
        <button type="button" onClick={copyCommand} className="v2-btn hm-install-btn" aria-label="Copy the npx command">
          Copy
        </button>
        <span aria-live="polite" className="text-sm">
          {copy === "copied" && <StateGlyph state="pass" label="Copied" />}
          {copy === "blocked" && <StateGlyph state="failed" label="Copy blocked. Select the command instead." />}
        </span>
      </span>
    </div>
  );
}
