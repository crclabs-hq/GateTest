/**
 * Static content for the page next to it. Moved out of page.tsx unchanged so the
 * page stays under the 500-line file limit.
 */

export const CASCADE_RULES = [
  {
    n: 1,
    label: "No source signal",
    condition: "Source stage failed to return a usable commit SHA",
    verdict: "UNKNOWN (low) — trace blocked at stage 1",
  },
  {
    n: 2,
    label: "CI hasn't built HEAD yet",
    condition: "Source HEAD is at SHA X, but the latest CI run was against an older SHA",
    verdict: "CI (high) — ci-not-built",
  },
  {
    n: 3,
    label: "CI failed on HEAD",
    condition: "CI ran on HEAD and its conclusion is failure / cancelled / timed_out / action_required",
    verdict: "CI (high) — ci-failed",
  },
  {
    n: 4,
    label: "CI still running on HEAD",
    condition: "CI is in_progress / queued / waiting on the latest commit",
    verdict: "CI (medium) — ci-not-built",
  },
  {
    n: 5,
    label: "Deploy is behind CI",
    condition: "CI succeeded on HEAD, but the latest registered deploy is for an older commit",
    verdict: "DEPLOY (high) — deploy-behind",
  },
  {
    n: 6,
    label: "Deploy failed on HEAD",
    condition: "Deploy registered for HEAD but its state is error / failure / inactive",
    verdict: "DEPLOY (high) — deploy-failed",
  },
  {
    n: 7,
    label: "Live is serving an older deploy",
    condition: "Live URL embeds an older SHA than the latest successful deploy",
    verdict: "LIVE (high) — live-stale",
  },
  {
    n: 8,
    label: "Edge cache stale",
    condition: "Live SHA matches deploy, but the cached response Age header is above 30 minutes",
    verdict: "EDGE (medium) — edge-cache",
  },
  {
    n: 9,
    label: "All four in sync",
    condition: "Source HEAD, CI, deploy, and live all share the same commit SHA",
    verdict: "SYNCED (high) — application-level issue if updates still missing",
  },
  {
    n: 10,
    label: "Fallback",
    condition: "No rule matched — at least one stage's signal is incomplete or contradictory",
    verdict: "UNKNOWN (low)",
  },
];

export const LIMITATIONS = [
  {
    title: "Reads GitHub APIs",
    body:
      "Pipeline trace reads the GitHub REST API for the source, CI, and deploy stages. Your repo must be public or your GitHub token must have repo + actions:read scope. We do not run code in your CI; we read its conclusion.",
  },
  {
    title: "Sees deploy registrations, not build logs",
    body:
      "The deploy stage reads the GitHub Deployments API — Netlify, Render, and anything else that registers there is visible. We see the conclusion / state of a deploy, not the contents of the build log. If your host doesn't register deployments, the deploy stage will be empty.",
  },
  {
    title: "Live stage probes via HTTP",
    body:
      "We fetch the live URL and look at the response — headers, Age, embedded commit hash if your build inlines one. We cannot see inside service-worker caches, browser localStorage, or anything else that lives below the network layer.",
  },
  {
    title: "Deterministic, not predictive",
    body:
      "The cascade reports the state right now. It does not predict when a stuck stage will unstick itself, and it does not retry on your behalf. Re-run after taking the recommended action to confirm the trace moves on.",
  },
];

export const USE_CASES = [
  {
    title: "I pushed a fix 4 hours ago and it's not live",
    body:
      "Run pipeline trace. The cascade tells you whether CI hasn't built it, the deploy is behind, the live URL is serving an older deploy, or the edge cache is stale — in seconds.",
  },
  {
    title: "An AI assistant searched the code and found nothing",
    body:
      "Because the bug isn't in the code — it's in the pipeline. The current commit is fine; the deployed bundle is from yesterday. Pipeline trace catches the cases that code-only tools can't.",
  },
  {
    title: "Customer says 'still broken' but it works locally",
    body:
      "Either your local matches HEAD and the deploy chain is stuck, or the deploy is fine and the customer's edge node is cached. The cascade tells you which.",
  },
];

export const STEPS = [
  {
    n: "01",
    t: "Fetch four signals",
    d: "Source HEAD, latest GitHub Actions run, latest deployment registration, and a probe of the live URL.",
  },
  {
    n: "02",
    t: "Normalise each stage",
    d: "safeStage() reduces each to {ok, sha, shortSha, timestamp, ageMinutes, conclusion, state, details}.",
  },
  {
    n: "03",
    t: "10-rule cascade",
    d: "Pure-logic correlator walks the rules top-down; first matching rule wins. Deterministic — no model call.",
  },
  {
    n: "04",
    t: "Localised verdict",
    d: "Returns {layer, confidence, headline, rationale, recommendedNext, divergencePoint} plus per-stage status.",
  },
];

/**
 * Stage accents. `text` reads on the light page, `panelText` on the dark
 * diagram panels; the tint and border work on both.
 */
export const STAGES = [
  {
    name: "SOURCE",
    role: "git HEAD on the default branch",
    detail: "Read via GitHub API. This is the baseline every other stage compares against.",
    color: "from-blue-500/15 to-blue-500/5",
    border: "border-blue-500/30",
    text: "text-blue-700",
    panelText: "text-blue-300",
  },
  {
    name: "CI",
    role: "Latest workflow run",
    detail: "Last GitHub Actions run on default branch — SHA, conclusion, age.",
    color: "from-purple-500/15 to-purple-500/5",
    border: "border-purple-500/30",
    text: "text-purple-700",
    panelText: "text-purple-300",
  },
  {
    name: "DEPLOY",
    role: "Latest deployment registration",
    detail: "GitHub Deployments API — Netlify / Render / Cloudflare and other hosts register here.",
    color: "from-orange-500/15 to-orange-500/5",
    border: "border-orange-500/30",
    text: "text-orange-700",
    panelText: "text-orange-300",
  },
  {
    name: "LIVE",
    role: "What the live URL is serving",
    detail: "HTTP probe — embedded commit SHA, Cache-Control, Age header, response time.",
    color: "from-pink-500/15 to-pink-500/5",
    border: "border-pink-500/30",
    text: "text-pink-700",
    panelText: "text-pink-300",
  },
];
