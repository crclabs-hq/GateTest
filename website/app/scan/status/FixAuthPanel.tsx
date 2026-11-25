"use client";

import Link from "next/link";
import { isGithubRepo } from "./scan-state";

interface FixAuthPanelProps {
  repoUrl: string;
  signedInUser: { login: string; email?: string } | null;
  showPatInput: boolean;
  setShowPatInput: (v: boolean) => void;
  customerPat: string;
  setCustomerPat: (v: string) => void;
}

/**
 * How the fix PR gets write access, as the code really works. Sign-in asks GitHub for `read:user user:email`
 * only, so it proves who you are but cannot write to a repository. The write goes through the GateTest GitHub
 * App installed on the repository (the signed-in owner's installation) or a one-shot token you paste. Fix PRs
 * are opened on GitHub repositories; for a repository on another git host the integration installed on that
 * repository is the path.
 */
export function FixAuthPanel({ repoUrl, signedInUser, showPatInput, setShowPatInput, customerPat, setCustomerPat }: FixAuthPanelProps) {
  const github = isGithubRepo(repoUrl);
  return (
    <>
    <div className="mt-5 pt-5 border-t border-[var(--rp-hair)]">
      {!github && repoUrl && (
        <p role="note" className="rp-help" style={{ marginTop: 0, marginBottom: 12 }}>
          The fix PR is opened on GitHub repositories from this page. For a repository on another git host, use the GateTest
          integration installed on that repository.
        </p>
      )}
      {signedInUser ? (
        <div className="rp-note" style={{ marginTop: 0 }} role="status">
          <span className="sg-mark sg-orb" aria-hidden="true" style={{ marginTop: 2 }} />
          <div>
            <p><strong>Signed in as <code className="cp-mono">{signedInUser.login}</code></strong></p>
            <p>
              Signing in proves who you are; it does not give GateTest write access to your repositories. The fix PR is opened through
              the GateTest GitHub App installed on this repository. If it is not installed, the run says so before it changes anything.{" "}
              <Link href="/github/setup">Install the GitHub App</Link>.
            </p>
          </div>
        </div>
      ) : !showPatInput ? (
        <div className="space-y-2">
          <p className="rp-label">To get the auto-fix PR on your repo:</p>
          <ol className="rp-help" style={{ listStyle: "decimal", paddingLeft: 20 }}>
            <li><Link href="/github/setup">Install the GateTest GitHub App</Link> on the repository.</li>
            <li>Sign in as the repository owner, so we can see that the installation is yours.</li>
          </ol>
          <div className="flex flex-col sm:flex-row gap-2">
            <a
              href={`/api/auth/github?next=${encodeURIComponent(typeof window !== "undefined" ? window.location.pathname + window.location.search : "/")}`}
              className="btn-cta rp-btn gap-2"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
              </svg>
              Sign in with GitHub
            </a>
            <button
              type="button"
              onClick={() => setShowPatInput(true)}
              className="cp-link cp-link-quiet sm:self-center"
            >
              or paste a one-shot token instead
            </button>
          </div>
          <p className="rp-help">
            Sign-in reads your GitHub profile and e-mail address only. See <Link href="/trust">/trust</Link>.
          </p>
        </div>
      ) : (
        <div>
          <label htmlFor="customer-pat" className="rp-label">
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
            className="rp-field"
          />
          <p className="rp-help">
            Used <strong>only for this one fix request</strong>, never persisted,
            never logged. Generate one at{" "}
            <a
              href="https://github.com/settings/tokens/new?scopes=repo&description=GateTest+one-shot+fix"
              target="_blank"
              rel="noopener noreferrer"
             
            >
              github.com/settings/tokens
            </a>{" "}
            (classic, scope <code>repo</code>) or{" "}
            <a
              href="https://github.com/settings/personal-access-tokens/new"
              target="_blank"
              rel="noopener noreferrer"
             
            >
              fine-grained
            </a>{" "}
            (Contents: write + Pull requests: write, scoped to this one repo).
            See <Link href="/trust">/trust</Link> for the privacy contract.
          </p>
        </div>
      )}
    </div>
    </>
  );
}
