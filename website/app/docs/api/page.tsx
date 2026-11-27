import type { Metadata } from "next";
import { SITE_URL, siteUrl } from "@/app/lib/site-url";
import { appInstallUrl } from "@/app/lib/github-app-permissions";
import { HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { FREE_SCAN_MODULES } from "@/app/lib/public-facts";
import PageHero from "../../components/site/PageHero";
import Section from "../../components/site/Section";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/docs/api") },
  title: "API Reference — GateTest",
  description:
    "GateTest public API v1 — scan any repo or upload files directly. Bearer auth, JSON response, idempotency support.",
};

const curlQuick = `curl -X POST ${SITE_URL}/api/v1/scan \\
  -H "Authorization: Bearer gt_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "repo_url": "https://github.com/owner/repo",
    "tier": "quick"
  }'`;

const curlDirect = `curl -X POST ${SITE_URL}/api/v1/scan \\
  -H "Authorization: Bearer gt_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "files": [
      { "path": "src/index.ts", "content": "import express..." },
      { "path": "src/auth.ts", "content": "const secret = ..." }
    ],
    "tier": "full",
    "project": "owner/repo"
  }'`;

const curlFullIdem = `curl -X POST ${SITE_URL}/api/v1/scan \\
  -H "Authorization: Bearer gt_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: scan-20260415-build-847" \\
  -d '{
    "repo_url": "https://github.com/owner/repo",
    "tier": "full"
  }'`;

// An illustrative partial run: the suite size is the generated Full suite, 28 of
// them deferred by the budget. Nothing here is a measurement.
const EXAMPLE_DEFERRED = 28;
const EXAMPLE_RAN = HOSTED_FULL_SCAN_MODULES - EXAMPLE_DEFERRED;

const scanReadExample = `{
  "id": "scn_abc123",
  "status": "completed",
  "url": "https://github.com/owner/repo",
  "suite": "full",
  "completedAt": "2026-10-27T12:34:56.789Z",
  "findings": [],
  "checked": "partial",
  "partial": {
    "status": "PARTIAL",
    "ran": ${EXAMPLE_RAN},
    "intended": ${HOSTED_FULL_SCAN_MODULES},
    "deferred": ${EXAMPLE_DEFERRED},
    "seconds": 240,
    "sentence": "◐ Partial: ${EXAMPLE_RAN} of ${HOSTED_FULL_SCAN_MODULES} modules ran and none blocked; ${EXAMPLE_DEFERRED} never started before the 240s budget ran out — this is not a pass."
  }
}`;

const responseExample = `{
  "status": "complete",
  "repo_url": "https://github.com/owner/repo",
  "tier": "quick",
  "modules": [
    {
      "name": "syntax",
      "status": "passed",
      "checks": 18,
      "issues": 0,
      "duration": 42
    },
    {
      "name": "secrets",
      "status": "failed",
      "checks": 24,
      "issues": 1,
      "duration": 31,
      "details": ["src/config.js: AWS access key"]
    },
    {
      "name": "aiReview",
      "status": "skipped",
      "checks": 0,
      "issues": 0,
      "duration": 2,
      "skipped": "AI provider key not set — AI review skipped"
    }
  ],
  "totalModules": 22,
  "completedModules": 22,
  "totalIssues": 1,
  "duration": 8421,
  "authSource": "app",
  "partial": null,
  "checked": "full",
  "engine": "cli",
  "key": { "name": "Platform A prod", "prefix": "gt_live_abcd" }
}`;

const nodeExample = `// Requires Node 18+ (built-in fetch)
const res = await fetch("${SITE_URL}/api/v1/scan", {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.GATETEST_API_KEY}\`,
    "Content-Type": "application/json",
    "Idempotency-Key": \`ci-\${process.env.GITHUB_SHA}\`,
  },
  body: JSON.stringify({
    repo_url: "https://github.com/owner/repo",
    tier: "full",
  }),
});
const result = await res.json();
if (result.totalIssues > 0) process.exit(1);`;

// Code samples are what the terminal shows, so they stay dark panels.
const CODE = "term text-xs overflow-x-auto p-4";
const H2 = "v2-h2 !text-2xl mb-3";
const H3 = "text-lg font-semibold text-[var(--v2-fg)] mb-2";

export default function ApiDocs() {
  return (
    <main>
      <PageHero
        eyebrow="API Reference · v1"
        title="GateTest Public API"
        lede={<>
          Scan any GitHub repo programmatically. Every module advertised runs real
          analysis or returns an honest <code className="font-mono text-base">skipped</code>{" "}
          reason — we never fake-pass.
        </>}
      />

      <Section narrow>
        <section className="mb-12">
          <h2 className={H2}>Authentication</h2>
          <p className="text-muted mb-4">
            Every request requires a GateTest API key. Pass it via{" "}
            <code className="font-mono text-sm">Authorization: Bearer &lt;key&gt;</code>{" "}
            or the <code className="font-mono text-sm">X-API-Key</code> header. Keys start
            with <code className="font-mono text-sm">gt_live_</code> and are issued from
            the admin console. Only the hash is stored — keep the plaintext safe.
          </p>
          <div className="v2-callout text-xs">
            Request a key: email <a className="text-accent hover:underline" href="mailto:support@gatetest.io">support@gatetest.io</a>
            {" "}with your platform name and expected scan volume.
          </div>
        </section>

        <section className="mb-12">
          <h2 className={H2}>POST /api/v1/scan</h2>
          <p className="text-muted mb-4">
            Two input modes: provide a <code className="font-mono text-sm">repo_url</code>{" "}
            (GitHub) or upload <code className="font-mono text-sm">files[]</code> directly
            (any platform — no GitHub required). Same in-memory scan engine, same response format.
            Typical latency: 5–15 s for <code className="font-mono text-sm">quick</code>,
            20–60 s for <code className="font-mono text-sm">full</code>.
          </p>

          <h3 className={H3}>Request body</h3>
          <div className="overflow-x-auto mb-6">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Field</th>
                  <th>Type</th>
                  <th>Required</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="v2-mono text-xs">repo_url</td>
                  <td className="text-xs">string</td>
                  <td className="text-xs">mode A</td>
                  <td className="text-xs text-[var(--v2-muted)]">github.com URL — GateTest reads the repo via API</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">files</td>
                  <td className="text-xs">{`{path, content}[]`}</td>
                  <td className="text-xs">mode B</td>
                  <td className="text-xs text-[var(--v2-muted)]">Direct upload — send file contents inline (max 100 files, 500 KB each)</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">project</td>
                  <td className="text-xs">string</td>
                  <td className="text-xs">no</td>
                  <td className="text-xs text-[var(--v2-muted)]">Label for direct uploads (e.g. &quot;owner/repo&quot;)</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">tier</td>
                  <td className="text-xs">string</td>
                  <td className="text-xs">no</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    <code className="font-mono">quick</code> (default, the {FREE_SCAN_MODULES}-module free scan) or{" "}
                    <code className="font-mono">full</code> (the {HOSTED_FULL_SCAN_MODULES}-module repository suite). Both run on the hosted engine, which does not execute your test suite, mutation or chaos passes (those run in your CI). Key must be
                    entitled.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <h3 className={H3}>Mode A — GitHub repo</h3>
          <pre className={`${CODE} mb-6`}>{curlQuick}</pre>

          <h3 className={H3}>Mode B — Direct file upload</h3>
          <p className="text-muted text-sm mb-3">
            No GitHub required. Send file paths and contents inline — works for any
            platform, any language, any framework.
          </p>
          <pre className={`${CODE} mb-6`}>{curlDirect}</pre>

          <h3 className={H3}>Full scan with idempotency</h3>
          <p className="text-muted text-sm mb-3">
            Pass an <code className="font-mono">Idempotency-Key</code> header to deduplicate
            retries within 24 hours. Useful from CI where a build may retry. A replayed
            call answers <code>replayed: true</code> with <code>totalIssues</code> from the first call
            and <code>checked: &quot;not_checked&quot;</code>, <code>partial: null</code>: the replay stores only
            the issue count, so it cannot say whether the first scan was cut short. Read <code>checked</code>{" "}
            and <code>partial</code> from the first response; a replayed <code>totalIssues: 0</code> is not a pass.
          </p>
          <pre className={`${CODE} mb-6`}>{curlFullIdem}</pre>

          <h3 className={H3}>Example response</h3>
          <pre className={CODE}>{responseExample}</pre>

          <h3 className={H3}>Response fields</h3>
          <div className="overflow-x-auto mb-6">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Field</th>
                  <th>Type</th>
                  <th>Meaning</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="v2-mono text-xs">status</td>
                  <td className="text-xs">{'"complete" | "failed"'}</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    <code>complete</code> means the scan stopped, not that it covered everything: read <code>partial</code> and <code>engine</code> before treating <code>totalIssues: 0</code> as a pass.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">repo_url</td>
                  <td className="text-xs">string</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Mode A only: the repository scanned.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">project</td>
                  <td className="text-xs">string</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Mode B only: the label you sent, or <code>direct-upload</code>.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">mode</td>
                  <td className="text-xs">{'"direct"'}</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Mode B only.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">tier</td>
                  <td className="text-xs">string</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    The tier that ran.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">modules</td>
                  <td className="text-xs">array</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    One entry per module that ran.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">totalModules</td>
                  <td className="text-xs">number</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Length of <code>modules</code>.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">completedModules</td>
                  <td className="text-xs">number</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Same as <code>totalModules</code> today.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">totalIssues</td>
                  <td className="text-xs">number</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Issues found by the modules that ran.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">duration</td>
                  <td className="text-xs">number</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Milliseconds.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">authSource</td>
                  <td className="text-xs">string | null</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    How the repository was read.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">error</td>
                  <td className="text-xs">string</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Present only when <code>status</code> is <code>failed</code>.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">partial</td>
                  <td className="text-xs">null | object</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Reported by both Mode A (<code>repo_url</code>) and Mode B (<code>files[]</code>): <code>null</code> when neither the scan-time budget nor a module that failed to complete cut the run, and always <code>null</code> when <code>engine</code> is <code>runTier</code> (that engine reports no budget). Otherwise <code>{`{status, ran, intended, deferred, seconds, crashed?, sentence}`}</code>: the modules that ran (completed), the modules intended, those that never started, the budget in seconds (<code>null</code> if unknown), and the one sentence GateTest prints everywhere for this state (<code>status</code> is <code>PARTIAL</code> or <code>NOT_CHECKED</code>). When a module threw or timed out and recorded no finding, <code>crashed</code> lists its name(s) (an array of names, absent when none did): a run cut only by such a module has <code>deferred: 0</code> and <code>seconds: null</code>, since the budget did not run out. The same object <code>GET /api/v1/scans/:id</code> returns. A non-null <code>partial</code> is never a pass, and its <code>totalIssues: 0</code> is not one either.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">checked</td>
                  <td className="text-xs">{'"full" | "partial" | "not_checked"'}</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    How much of the intended suite this result vouches for, the same three states <code>GET /api/v1/scans/:id</code> returns: <code>full</code> (nothing was cut), <code>partial</code> (the scan-time budget ran out and some modules never started, or some modules did not complete), <code>not_checked</code> (the budget ran out before any module started, or no module completed). Never <code>full</code> when <code>partial</code> is non-null. It reports the budget cut and modules that did not complete only: a <code>runTier</code> fallback result reads <code>full</code> here, so read <code>engine</code> as well. Mode A (<code>repo_url</code>) and Mode B (<code>files[]</code>) both report it.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">engine</td>
                  <td className="text-xs">cli | runTier</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Which engine ran. <code>cli</code>: the full engine. <code>runTier</code>: the in-memory engine, which runs a subset of the modules; when the full engine was expected, a <code>runTier</code> result is a partial scan, not a pass. The key is absent (not <code>null</code>) when the scan failed before an engine ran. Mode A (<code>repo_url</code>) and Mode B (<code>files[]</code>) both report it.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">key</td>
                  <td className="text-xs">{"{name, prefix}"}</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    The API key used.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section className="mb-12">
          <h2 className={H2}>GET /api/v1/scans/:id</h2>
          <p className="text-muted mb-4">
            Read a queued scan (created with <code className="font-mono text-sm">POST /api/v1/scans</code>).
            A scan that finished answers <code className="font-mono text-sm">status: &quot;completed&quot;</code>,
            which means it stopped, not that it covered the whole suite. Two fields say how much it
            checked:
          </p>
          <div className="overflow-x-auto mb-6">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Field</th>
                  <th>Value</th>
                  <th>Meaning</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="v2-mono text-xs">checked</td>
                  <td className="text-xs">full | partial | not_checked</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    <code>full</code>: nothing was cut. <code>partial</code>: the scan-time budget ran
                    out and some modules never started, or some modules did not complete.{" "}
                    <code>not_checked</code>: it ran out before any module started, or no module
                    completed. A partial or not-checked scan is never a pass, and its empty
                    <code> findings</code> list is not one either.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">partial</td>
                  <td className="text-xs">null | object</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    <code>null</code> for a full run. Otherwise <code>{`{status, ran, intended, deferred, seconds, crashed?, sentence}`}</code>:
                    the modules that ran, the modules intended, those that never started, the budget in
                    seconds, and the one sentence GateTest prints everywhere for this state. When a
                    module did not complete, <code>crashed</code> lists its name(s); a run cut only by
                    such a module has <code>deferred: 0</code> and <code>seconds: null</code>.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="text-muted text-sm mb-3">
            <code>healthScore</code> is absent from a scan response today: no run stores one yet. It
            will also stay absent on a cut run, because a score over modules that never started would
            grade a scan that did not happen.
          </p>
          <p className="text-muted text-sm mb-3">
            A client that reads only <code>status: &quot;completed&quot;</code> and{" "}
            <code>findings: []</code> cannot tell a partial or not-checked scan from a clean one. Read{" "}
            <code>checked</code> before treating an empty <code>findings</code> list as a pass.
          </p>
          <p className="text-muted text-sm mb-3">
            Both fields are additive: a client that ignores them still reads the same response it did
            before. Example of a scan the budget cut short:
          </p>
          <pre className={CODE}>{scanReadExample}</pre>
        </section>

        <section className="mb-12">
          <h2 className={H2}>Module statuses</h2>
          <div className="overflow-x-auto">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Meaning</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="v2-mono text-xs text-[var(--v2-ok)]">passed</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Module ran, performed at least 1 check, found 0 issues.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs text-[var(--v2-bad)]">failed</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Module found ≥ 1 issue (see <code>details</code>) or threw during
                    execution.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs text-[var(--v2-muted)]">skipped</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Module could not run honestly (e.g. missing config, nothing to
                    inspect). <code>skipped</code> field explains why. Never treated as a
                    pass.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section className="mb-12">
          <h2 className={H2}>Errors</h2>
          <div className="overflow-x-auto">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>HTTP</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="v2-mono text-xs">400</td>
                  <td className="text-xs text-[var(--v2-muted)]">Missing or malformed body / repo_url / tier.</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">401</td>
                  <td className="text-xs text-[var(--v2-muted)]">Missing or invalid API key.</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">403</td>
                  <td className="text-xs text-[var(--v2-muted)]">Key revoked, or tier not entitled on this key.</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">429</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Rate limit exceeded. Response body includes{" "}
                    <code className="font-mono">rate_limit_per_hour</code>. Respect{" "}
                    <code className="font-mono">Retry-After</code>.
                  </td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">500</td>
                  <td className="text-xs text-[var(--v2-muted)]">Scan crashed — retry with the same idempotency key is safe.</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">502</td>
                  <td className="text-xs text-[var(--v2-muted)]">
                    Could not access the GitHub repo. Usually means private repo without
                    a GateTest GitHub App install.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section className="mb-12">
          <h2 className={H2}>Node.js example (CI gate)</h2>
          <pre className={CODE}>{nodeExample}</pre>
        </section>

        <section className="mb-12">
          <h2 className={H2}>Private repos</h2>
          <p className="text-muted leading-relaxed">
            Install the{" "}
            <a
              href={appInstallUrl()}
              className="text-accent hover:underline"
            >
              GateTest GitHub App
            </a>{" "}
            on your repo or organisation. GateTest will mint a short-lived installation
            token at scan time — your API key stays untouched by GitHub.
          </p>
        </section>

        <div className="text-xs text-muted border-t border-border pt-6">
          Support: <a className="text-accent hover:underline" href="mailto:support@gatetest.io">support@gatetest.io</a> ·{" "}
          <a className="text-accent hover:underline" href="/legal/terms">Terms</a> ·{" "}
          <a className="text-accent hover:underline" href="/legal/privacy">Privacy</a>
        </div>
      </Section>
    </main>
  );
}
