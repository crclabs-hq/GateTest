"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { heroTarget, heroTargetFor, HERO_EXAMPLES } from "../lib/hero-target";
import { GLUECRON_DOOR_PATH } from "../lib/gluecron-door"; // retired-ok: compatibility module name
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
 *
 * Merjax is our own git host and leads the host chooser and the install row.
 * What reads a Merjax repository today is the score lookup, not a scan: the
 * hosted free scan refuses a Merjax repository (it needs sign-in), so choosing
 * Merjax changes the button to "Check score", sends the address to
 * /score/<owner>/<repo>?host=merjax.com and says so in words beside the box
 * (lib/hero-target.js `heroTargetFor`). GitHub stays the selected default
 * because it is the one host the free scan can read.
 */

type Host = "merjax" | "github";
const HOSTS: { id: Host; label: string; placeholder: string }[] = [
  { id: "merjax", label: "Merjax", placeholder: "merjax.com/owner/repo" },
  { id: "github", label: "GitHub or a website", placeholder: "github.com/owner/repo or https://your-site" },
];
const MERJAX_NOTE =
  "Merjax repositories: this shows the score from the latest GateTest scan of the repository. A scan on demand needs the Merjax install, which is not open yet; the CLI scans your clone today.";

const INPUT_ID = "hero-scan-input";
const ERROR_ID = "hero-scan-error";
const CHIP = "v2-btn hm-chip v2-mono";

type CopyState = "idle" | "copied" | "blocked";

export function HeroScan() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [host, setHost] = useState<Host>("github");
  const chosen = HOSTS.find((h) => h.id === host) ?? HOSTS[1];

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const t = heroTargetFor(value, host);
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
      <div role="radiogroup" aria-label="Where the repository lives" className="hm-hosts">
        {HOSTS.map((h) => (
          <label key={h.id} className="hm-host" data-host={h.id} data-on={host === h.id || undefined}>
            <input
              type="radio"
              name="scan-host"
              value={h.id}
              checked={host === h.id}
              onChange={() => { setHost(h.id); setError(null); }}
              className="hm-host-radio"
            />
            <span>{h.label}</span>
          </label>
        ))}
      </div>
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
          placeholder={chosen.placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? ERROR_ID : undefined}
          className="hm-field-input"
        />
        <button type="submit" className="v2-btn v2-btn-primary v2-btn-white hm-scan-go" aria-busy={opening || undefined}>
          {host === "merjax" ? "Check score" : "Scan"}
        </button>
      </div>

      {error && (
        <p id={ERROR_ID} role="alert" className="hm-scan-msg">
          {error}
        </p>
      )}
      {host === "merjax" && <p className="hm-scan-msg hm-merjax-note" data-merjax-note>{MERJAX_NOTE}</p>}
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
 * The other ways in, set under the hero picture: Merjax first (our own git host;
 * its door page says the install is not open yet and takes a notify-me address),
 * the GitHub App, and the npx line with a Copy button whose result is said out loud.
 */
export function HeroInstall() {
  const [copy, setCopy] = useState<CopyState>("idle");

  async function copyCommand() {
    const ok = await copyToClipboard(CLI_QUICK_COMMAND);
    setCopy(ok ? "copied" : "blocked");
  }

  return (
    <div className="hm-install">
      <Link href={GLUECRON_DOOR_PATH} className="v2-btn hm-install-btn hm-install-merjax" data-install="merjax">Connect Merjax</Link>{/* retired-ok: GLUECRON_DOOR_PATH is the compatibility constant name */}
      <a href={appInstallUrl()} className="v2-btn hm-install-btn" data-install="github">Install the GitHub App</a>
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
