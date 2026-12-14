/**
 * Server Fix Generator — produce ready-to-paste configs for server scan issues.
 *
 * POST /api/scan/server-fix
 * Body: { hostname: string, modules: ModuleResult[] }
 *
 * Returns config snippets the user can paste into their server setup.
 * Covers: security headers, HSTS, CSP, DMARC, SPF, compression, redirects.
 *
 * Model output here is NOT put through lib/fix-path-screening: this route
 * commits nothing to a repository. Its config snippets are deterministic
 * templates; its only model text is the Forensic executive summary, correlation
 * and diagnosis, returned to an admin-authenticated, same-origin caller (an
 * operator, not a customer artifact). Those prompts are built by modules that
 * wrap their input and run scanOutputForLeaks on the reply (critical hits are
 * suppressed). If this route ever returns model text to a customer or writes
 * it to a repository, it must call screenGeneratedArtifact first.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { isAdminRequestSameOriginAsync } from "@/app/lib/admin-auth-origin";
import { dbLimiter } from "@/app/lib/db-rate-limit";
const _serverFixLimiter = dbLimiter({ namespace: "scan-server-fix", preset: "scanFix", failMode: "closed" });

// Resolved through engine-models so GATETEST_CHEAP_MODEL reaches this
// route — it was an inline literal, invisible to the override (KI #78).
const { CHEAP_MODEL } = require("@/app/lib/engine-models") as { CHEAP_MODEL: string };
const { callModel, untrusted, scrubError } = require("../../../../../src/core/ai-gateway") as {
  callModel: (opts: Record<string, unknown>) => Promise<{ ok: boolean; status: string; code?: string; httpStatus?: number; reason?: string; data?: Record<string, unknown>; text?: string }>;
  untrusted: (label: string, value: unknown) => unknown;
  scrubError: (raw: unknown, apiKey?: string) => string;
};

// Usage Doctrine Meter 3 (CLAUDE.md, Craig 2026-09-16) — the Forensic branch
// below runs on OUR Anthropic key with no per-request payment (Quick/Full
// use free templates and never call Claude). One daily ceiling shared by
// every automatic caller; see website/app/lib/server-spend-guard.js.
const { checkServerSpend, recordServerSpend } = require("@/app/lib/server-spend-guard") as {
  checkServerSpend: (opts: { sql?: unknown; now?: Date }) => Promise<{ allowed: boolean; spentMicros: number; ceilingMicros: number | null; reason: string }>;
  recordServerSpend: (opts: { sql?: unknown; route: string; model: string; inputTokens: number; outputTokens: number; now?: Date; isCustomerKey?: boolean }) => Promise<{ recorded: boolean; reason?: string }>;
};

type FindingInput = { detail: string; module?: string; severity?: string };
type ChainItem = { title: string; severity: string; findingNumbers: number[]; findingsInvolved: string[]; impact: string; fixOrder: string };
type DiagItem = { finding: FindingInput; ok: boolean; diagnosis: { explanation: string; rootCause: string; recommendation: string; platformNotes: Record<string, string> } | null; reason: string | null };
type ExecRes = { ok: boolean; sections: { headline: string; posture: string; topActions: string; workingWell: string; recommendedNext: string } | null; reason: string | null };

const { composeExecutiveSummary, renderExecutiveSummary } = require("@/app/lib/executive-summary") as {
  composeExecutiveSummary: (opts: { scanStats?: ServerFixBody["scanStats"]; topFindings?: FindingInput[]; chains?: ChainItem[]; hostname?: string; askClaudeForSummary: (p: string) => Promise<string> }) => Promise<ExecRes>;
  renderExecutiveSummary: (result: ExecRes | null, opts?: { hostname?: string }) => string;
};
const { correlateFindings, renderCorrelationReport } = require("@/app/lib/cross-finding-correlator") as {
  correlateFindings: (opts: { findings: FindingInput[]; hostname?: string; askClaudeForCorrelation: (p: string) => Promise<string>; maxFindings?: number }) => Promise<{ ok: boolean; chains: ChainItem[]; summary: string; reason: string | null }>;
  renderCorrelationReport: (result: { ok: boolean; chains: ChainItem[]; summary?: string; reason?: string | null } | null) => string;
};
const { screenDiagnoses } = require("@/app/lib/fix-security-regression") as { screenDiagnoses: (d: unknown[]) => Promise<void> };
const { diagnoseFindings, renderDiagnosesReport } = require("@/app/lib/nuclear-diagnoser") as {
  diagnoseFindings: (opts: { findings: FindingInput[]; hostname?: string; scanContext?: { platform?: string; stack?: string[] }; askClaudeForDiagnosis: (p: string) => Promise<string>; maxFindings?: number }) => Promise<{ diagnoses: DiagItem[]; summary: string }>;
  renderDiagnosesReport: (diagnoses: DiagItem[], summary: string) => string;
};

const ANTHROPIC_API_KEY = (process.env.ANTHROPIC_API_KEY || "").trim();
const MAX_BODY_BYTES = 1024 * 1024; // full multi-module forensic finding payloads (1 MiB)

type ServerFixBody = { hostname?: string; modules?: ModResult[]; tier?: string; scanContext?: { platform?: string; stack?: string[] }; scanStats?: { modulesPassed?: number; modulesTotal?: number; errors?: number; warnings?: number; checksPerformed?: number; durationMs?: number } };

interface ModResult {
  name: string;
  label?: string;
  status: string;
  details: string[];
}

interface FixSnippet {
  platform: string;
  title: string;
  code: string;
  instructions: string;
}

// 'unsafe-inline' is an intentional, disclosed tradeoff for starter CSP templates (web-headers-ok).
const CSP_STARTER = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; object-src 'none';"; // web-headers-ok
const CSP_CAVEAT = " Note: the generated Content-Security-Policy allows inline scripts and styles (needed so it won't break existing inline <script>/<style>/onclick= code on your site). Once you've confirmed nothing relies on inline scripts, tighten it to a nonce or hash-based policy for stronger XSS protection.";

const HEADER_RULES: Array<[string, string, (d: string) => boolean]> = [
  ["Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload", (d) => d.includes("Missing HSTS") || d.toLowerCase().includes("missing strict-transport") || d.includes("HSTS missing includeSubDomains")],
  ["X-Content-Type-Options", "nosniff", (d) => d.includes("Missing X-Content-Type-Options")],
  ["X-Frame-Options", "SAMEORIGIN", (d) => d.includes("Missing X-Frame-Options")],
  ["Content-Security-Policy", CSP_STARTER, (d) => d.includes("Missing CSP") || d.includes("Missing Content-Security-Policy")],
  ["Referrer-Policy", "strict-origin-when-cross-origin", (d) => d.includes("Missing Referrer-Policy")],
  ["Permissions-Policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()", (d) => d.includes("Missing Permissions-Policy")],
];

function generateHeaderFixes(details: string[]): FixSnippet[] {
  const active = HEADER_RULES.filter(([, , match]) => details.some(match));
  if (active.length === 0) return [];
  const nextHeaders = active.map(([key, value]) => `        { key: "${key}", value: "${value}" },`).join("\n");
  const vercelHeaders = active.map(([key, value]) => ({ key, value }));
  const nginxLines = active.map(([key, value]) => `add_header ${key} "${value}" always;`).join("\n");
  const netlifyLines = active.map(([key, value]) => `  ${key}: ${value}`).join("\n");
  const cspCaveat = active.some(([k]) => k === "Content-Security-Policy") ? CSP_CAVEAT : "";
  return [
    {
      platform: "Next.js (next.config.ts)", title: "Add to next.config.ts headers() function",
      code: `async headers() {\n  return [\n    {\n      source: "/:path*",\n      headers: [\n${nextHeaders}\n      ],\n    },\n  ];\n},`,
      instructions: `Add this headers() function inside your nextConfig object, then redeploy.${cspCaveat}`,
    },
    {
      platform: "Vercel (vercel.json)", title: "Add to vercel.json",
      code: JSON.stringify({ headers: [{ source: "/(.*)", headers: vercelHeaders }] }, null, 2),
      instructions: `Add this to vercel.json in your project root, commit, and redeploy.${cspCaveat}`,
    },
    {
      platform: "Nginx", title: "Add to your nginx server block", code: nginxLines,
      instructions: `Add these lines inside your server { } block, then run: sudo nginx -t && sudo systemctl reload nginx${cspCaveat}`,
    },
    {
      platform: "Netlify (_headers file)", title: "Create/update public/_headers", code: `/*\n${netlifyLines}`,
      instructions: `Create a file at public/_headers (or your publish directory) with this content.${cspCaveat}`,
    },
  ];
}

function generateDnsFixes(details: string[], hostname: string): FixSnippet[] {
  const fixes: FixSnippet[] = [];

  if (details.some(d => d.includes("No SPF"))) {
    fixes.push({
      platform: "DNS (SPF)",
      title: `Add TXT record for ${hostname}`,
      code: `Type:  TXT\nHost:  @ (or ${hostname})\nValue: "v=spf1 -all"\nTTL:   3600`,
      instructions: "Add this TXT record to your DNS. 'v=spf1 -all' rejects all email forgeries (use if you don't send email from this domain). If you DO send email, replace -all with include:yourprovider.com -all.",
    });
  }

  if (details.some(d => d.includes("No DMARC"))) {
    fixes.push({
      platform: "DNS (DMARC)",
      title: `Add TXT record for _dmarc.${hostname}`,
      code: `Type:  TXT\nHost:  _dmarc (or _dmarc.${hostname})\nValue: "v=DMARC1; p=reject; rua=mailto:dmarc@${hostname}"\nTTL:   3600`,
      instructions: "Add this TXT record at the _dmarc subdomain. This rejects all unauthenticated email claiming to be from your domain.",
    });
  }

  return fixes;
}

function generatePerformanceFixes(details: string[]): FixSnippet[] {
  const fixes: FixSnippet[] = [];

  if (details.some(d => d.includes("No compression"))) {
    fixes.push({
      platform: "Nginx (gzip)",
      title: "Enable gzip compression",
      code: `gzip on;
gzip_vary on;
gzip_min_length 1024;
gzip_proxied any;
gzip_comp_level 6;
gzip_types text/plain text/css text/xml text/javascript
           application/x-javascript application/javascript
           application/json application/xml+rss
           application/atom+xml image/svg+xml;`,
      instructions: "Add to your nginx.conf http { } block, then run: sudo nginx -t && sudo systemctl reload nginx",
    });

    fixes.push({
      platform: "Vercel / Next.js",
      title: "Already handled automatically",
      code: "// Vercel enables gzip + brotli automatically for all responses.\n// If you're seeing 'No compression' on Vercel, check your next.config headers() isn't overriding Content-Encoding.",
      instructions: "No action needed on Vercel. If deployed and still missing, this is a Vercel-side issue to report.",
    });

    fixes.push({
      platform: "Apache (mod_deflate)",
      title: "Enable compression in .htaccess",
      code: `<IfModule mod_deflate.c>
  AddOutputFilterByType DEFLATE text/html text/plain text/xml text/css
  AddOutputFilterByType DEFLATE application/javascript application/json
  AddOutputFilterByType DEFLATE image/svg+xml
</IfModule>`,
      instructions: "Add to your .htaccess or Apache config. Ensure mod_deflate is enabled: sudo a2enmod deflate",
    });
  }

  if (details.some(d => d.includes("TTFB"))) {
    fixes.push({
      platform: "Server-side optimization",
      title: "TTFB optimization checklist",
      code: `# TTFB > 800ms means your server is slow to start responding.
# Common causes and fixes:

1. Cold starts (serverless)
   → Use Edge runtime where possible (Next.js: export const runtime = 'edge')
   → Keep functions warm with a cron ping every 5 min

2. Slow database queries
   → Add indexes on frequently queried columns
   → Use a connection pool (don't create new DB connections per request)
   → Cache read-heavy queries (Redis, Vercel KV)

3. Unoptimized rendering
   → Convert to Static Generation (getStaticProps / generateStaticParams)
   → Use ISR with revalidate for semi-static content

4. Geographic distance
   → Use a CDN in front of your origin
   → Deploy to multiple regions`,
      instructions: "These are systemic optimizations, not config snippets. Review each area.",
    });
  }

  return fixes;
}

function generateAvailabilityFixes(details: string[], hostname: string): FixSnippet[] {
  const fixes: FixSnippet[] = [];

  if (details.some(d => d.includes("HTTP does not redirect to HTTPS"))) {
    fixes.push({
      platform: "Nginx",
      title: "Force HTTPS redirect",
      code: `server {
    listen 80;
    server_name ${hostname};
    return 301 https://$host$request_uri;
}`,
      instructions: "Add this server block to your nginx config. All HTTP traffic will 301 to HTTPS.",
    });

    fixes.push({
      platform: "Apache (.htaccess)",
      title: "Force HTTPS redirect",
      code: `RewriteEngine On
RewriteCond %{HTTPS} off
RewriteRule ^(.*)$ https://%{HTTP_HOST}%{REQUEST_URI} [L,R=301]`,
      instructions: "Add to your .htaccess file.",
    });
  }

  return fixes;
}

/**
 * Phase 3.1 — minimal Claude wrapper for the Nuclear diagnoser path.
 * Inline rather than imported because this route was previously
 * synchronous-template-only. Mirrors the retry behaviour of
 * /api/scan/fix's anthropicCallWithRetry (jittered exp backoff,
 * 6 attempts) without duplicating the full helper.
 */
async function askClaudeForDiagnosis(prompt: string, onUsage?: (u: { inputTokens: number; outputTokens: number }) => void): Promise<string> {
  const apiKey = ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
  const meter = { check: () => checkServerSpend({}) };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 500)));
    }
    const gw = await callModel({
      model: CHEAP_MODEL, maxTokens: 2048, timeoutMs: 60_000, apiKey, keySource: "server", meter,
      messages: [{ role: "user", content: untrusted("server_fix_diagnosis", prompt) }],
    });
    if (gw.ok) {
      if (gw.data && gw.data.error) throw new Error(`AI provider error: ${scrubError(JSON.stringify(gw.data.error), apiKey)}`);
      const usage = gw.data?.usage as { input_tokens?: number; output_tokens?: number } | undefined;
      if (onUsage) onUsage({ inputTokens: usage?.input_tokens || 0, outputTokens: usage?.output_tokens || 0 });
      return gw.text || "";
    }
    if (gw.code === "PROVIDER_ERROR") {
      const status = gw.httpStatus ?? 0;
      const err = new Error(`AI provider error ${status}: ${scrubError(gw.reason || "", apiKey).slice(0, 200)}`);
      if ((status !== 429 && status < 500) || attempt === 3) throw err;
      continue;
    }
    if (gw.code !== "NETWORK_ERROR" && gw.code !== "TIMEOUT") {
      throw new Error(`AI gateway ${gw.code}: ${scrubError(gw.reason || gw.code, apiKey)}`);
    }
    if (attempt === 3) throw new Error(scrubError(gw.reason || gw.code, apiKey));
  }
  throw new Error("AI provider unreachable after retries");
}

const SPEND_BLOCK_MESSAGES: Record<string, string> = {
  "daily-budget-reached": "AI assistance is paused for today: daily budget reached",
  "ceiling-unset": "AI assistance is unavailable: daily spend ceiling is not configured",
  misconfigured: "AI assistance is unavailable: daily spend ceiling is misconfigured",
  "ledger-unavailable": "AI assistance is temporarily unavailable: daily spend check could not be read",
};

export async function POST(req: NextRequest) {
  const parsedBody = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.status === 413 ? "Request body too large" : "Invalid request" }, { status: parsedBody.status });
  }
  const body = parsedBody.body as ServerFixBody;
  const hostname = typeof body.hostname === "string" && body.hostname ? body.hostname : "your-domain.com";
  const modules = Array.isArray(body.modules) ? body.modules : [];

  const rl = await _serverFixLimiter.guard(req);
  if (!rl.allowed) return NextResponse.json(rl.body || { error: "Too many requests — try again in a minute" }, { status: rl.status || 429, headers: rl.headers });

  const forensicAllowed = body.tier === "nuclear" && await isAdminRequestSameOriginAsync(req);

  if (forensicAllowed && ANTHROPIC_API_KEY) {
    const spendCheck = await checkServerSpend({});
    if (!spendCheck.allowed) {
      const error = SPEND_BLOCK_MESSAGES[spendCheck.reason] || "AI assistance is temporarily unavailable: daily spend check could not be verified";
      return NextResponse.json({ error, reason: spendCheck.reason }, { status: 503 });
    }
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    const askClaudeMetered = (prompt: string) => askClaudeForDiagnosis(prompt, (u) => { totalInputTokens += u.inputTokens; totalOutputTokens += u.outputTokens; });
    const recordForensicSpend = async () => {
      if (totalInputTokens > 0 || totalOutputTokens > 0) {
        await recordServerSpend({ route: "/api/scan/server-fix", model: CHEAP_MODEL, inputTokens: totalInputTokens, outputTokens: totalOutputTokens });
      }
    };

    const findings: Array<{ detail: string; module: string; severity: string }> = [];
    for (const mod of modules) {
      if (mod.status === "passed") continue;
      for (const detail of (mod.details || [])) findings.push({ detail, module: mod.name, severity: mod.status });
    }
    if (findings.length === 0) {
      return NextResponse.json({
        hostname, tier: "nuclear", categories: 0, totalFixes: 0, diagnoses: [],
        summary: "Nuclear diagnoser: 0 findings (all modules passed)",
        report: "## GateTest Forensic Diagnosis Report\n\nNo error or warning findings to diagnose. All scanned modules passed.",
      });
    }
    try {
      const [diagResult, corrResult] = await Promise.all([
        diagnoseFindings({ findings, hostname, scanContext: body.scanContext, askClaudeForDiagnosis: askClaudeMetered }),
        correlateFindings({ findings, hostname, askClaudeForCorrelation: askClaudeMetered }),
      ]);
      await screenDiagnoses(diagResult.diagnoses);
      let execResult: ExecRes | null = null;
      try {
        execResult = await composeExecutiveSummary({ scanStats: body.scanStats, topFindings: findings.slice(0, 10), chains: corrResult.chains, hostname, askClaudeForSummary: askClaudeMetered });
      } catch (err) {
        console.error("[scan/server-fix] executive summary failed:", err instanceof Error ? err.message : String(err));
        execResult = { ok: false, sections: null, reason: "the executive summary did not complete" };
      }
      await recordForensicSpend();
      return NextResponse.json({
        hostname, tier: "nuclear", totalFindings: findings.length,
        diagnosed: diagResult.diagnoses.filter((d) => d.ok).length,
        skipped: diagResult.diagnoses.filter((d) => !d.ok).length,
        chainsIdentified: corrResult.chains.length,
        executiveSummary: execResult?.ok ? execResult.sections : null,
        summary: `${diagResult.summary} · ${corrResult.summary}${execResult?.ok ? " · executive summary generated" : ""}`,
        diagnoses: diagResult.diagnoses,
        chains: corrResult.chains,
        report: `${renderExecutiveSummary(execResult, { hostname })}\n\n${renderDiagnosesReport(diagResult.diagnoses, diagResult.summary)}\n\n${renderCorrelationReport(corrResult)}`,
      });
    } catch (err) {
      await recordForensicSpend();
      console.error("[scan/server-fix] diagnosis failed:", err instanceof Error ? err.message : String(err));
      return NextResponse.json({ error: "Nuclear diagnosis failed: the diagnosis did not complete", hostname, tier: "nuclear" }, { status: 500 });
    }
  }

  // Quick / Full tier path — legacy templates. Kept because they're
  // useful free starter snippets at lower tiers; the dishonest
  // pattern only existed at Nuclear, which now branches above.
  const allFixes: Record<string, FixSnippet[]> = {};

  for (const mod of modules) {
    const details = mod.details || [];
    if (mod.status === "passed") continue;

    if (mod.name === "headers") {
      const headerFixes = generateHeaderFixes(details);
      if (headerFixes.length > 0) allFixes["Security Headers"] = headerFixes;
    } else if (mod.name === "dns") {
      const dnsFixes = generateDnsFixes(details, hostname);
      if (dnsFixes.length > 0) allFixes["DNS / Email Security"] = dnsFixes;
    } else if (mod.name === "performance") {
      const perfFixes = generatePerformanceFixes(details);
      if (perfFixes.length > 0) allFixes["Performance"] = perfFixes;
    } else if (mod.name === "availability") {
      const availFixes = generateAvailabilityFixes(details, hostname);
      if (availFixes.length > 0) allFixes["Availability"] = availFixes;
    } else if (mod.name === "ssl") {
      allFixes["SSL / TLS"] = [{
        platform: "Let's Encrypt (certbot)",
        title: "Install/renew SSL certificate",
        code: `sudo apt-get install certbot python3-certbot-nginx
sudo certbot --nginx -d ${hostname} -d www.${hostname}
sudo systemctl enable certbot.timer`,
        instructions: "Free SSL via Let's Encrypt. Auto-renews every 90 days. Requires nginx to already be running.",
      }];
    }
  }

  return NextResponse.json({
    hostname,
    categories: Object.keys(allFixes).length,
    totalFixes: Object.values(allFixes).reduce((s, f) => s + f.length, 0),
    fixes: allFixes,
    ...(forensicAllowed ? { notChecked: "AI diagnosis was not run: no server AI key. These are the standard fixes." } : {}),
  });
}
