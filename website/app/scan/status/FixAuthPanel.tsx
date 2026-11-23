"use client";

import Link from "next/link";

interface FixAuthPanelProps {
  signedInUser: { login: string; email?: string } | null;
  showPatInput: boolean;
  setShowPatInput: (v: boolean) => void;
  customerPat: string;
  setCustomerPat: (v: string) => void;
}

/** Authentication for fix-PR creation: signed-in notice, sign-in button, or the one-shot token field. */
export function FixAuthPanel({ signedInUser, showPatInput, setShowPatInput, customerPat, setCustomerPat }: FixAuthPanelProps) {
  return (
    <>
    {/* Authentication for fix-PR creation. Three paths, in
        order of preference:
          1. Signed in via GitHub OAuth — token used automatically
          2. GateTest GitHub App installed on the repo — falls through
          3. One-shot PAT pasted by the customer */}
    <div className="mt-5 pt-5 border-t border-border/60">
      {signedInUser ? (
        <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 flex items-start gap-2.5">
          <span className="w-2 h-2 rounded-full bg-emerald-500 mt-1.5 shrink-0" aria-hidden />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-emerald-900">
              Signed in as <code className="font-mono">{signedInUser.login}</code>
            </p>
            <p className="text-xs text-emerald-800/80 mt-0.5">
              The fix PR will open on your repo using your GitHub OAuth token.
              No PAT needed.
            </p>
          </div>
        </div>
      ) : !showPatInput ? (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-foreground">
            To get the auto-fix PR on your repo:
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <a
              href={`/api/auth/github?next=${encodeURIComponent(typeof window !== "undefined" ? window.location.pathname + window.location.search : "/")}`}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
              </svg>
              Sign in with GitHub
            </a>
            <button
              type="button"
              onClick={() => setShowPatInput(true)}
              className="text-xs text-muted hover:text-foreground underline-offset-2 hover:underline sm:self-center"
            >
              or paste a one-shot PAT instead &rarr;
            </button>
          </div>
          <p className="text-2xs text-muted">
            Sign-in uses GitHub OAuth — we get a token scoped to your repos,
            you stay in control. See <Link href="/trust" className="text-accent-light hover:underline">/trust</Link>.
          </p>
        </div>
      ) : (
        <div>
          <label htmlFor="customer-pat" className="block text-xs font-semibold text-foreground mb-2">
            GitHub Personal Access Token (one-shot &mdash; never stored)
          </label>
          <input
            id="customer-pat"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={customerPat}
            onChange={(e) => setCustomerPat(e.target.value.trim())}
            placeholder="ghp_… or github_pat_…"
            className="w-full px-3 py-2 rounded-lg border border-border bg-[var(--surface-solid)]text-sm font-mono"
          />
          <p className="text-2xs text-muted mt-2 leading-relaxed">
            Used <strong>only for this one fix request</strong>, never persisted,
            never logged. Generate one at{" "}
            <a
              href="https://github.com/settings/tokens/new?scopes=repo&description=GateTest+one-shot+fix"
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent-light hover:underline"
            >
              github.com/settings/tokens
            </a>{" "}
            (classic, scope <code>repo</code>) or{" "}
            <a
              href="https://github.com/settings/personal-access-tokens/new"
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent-light hover:underline"
            >
              fine-grained
            </a>{" "}
            (Contents: write + Pull requests: write, scoped to this one repo).
            See <Link href="/trust" className="text-accent-light hover:underline">/trust</Link> for the privacy contract.
          </p>
        </div>
      )}
    </div>
    </>
  );
}
