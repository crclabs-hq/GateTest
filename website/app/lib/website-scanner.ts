import { detectPlatform } from "./platform-detector";
import { generatePlatformFix } from "./platform-fix-generator";
import { matchTitleTag, matchMetaDescriptionTag } from "./html-extract";

// Every hop is SSRF-validated (src/core/guarded-fetch.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { guardedFetch } = require("./guarded-fetch") as {
  guardedFetch: (
    url: string,
    init?: RequestInit,
    opts?: { allowPrivateNetwork?: boolean },
  ) => Promise<{ response: Response; url: string; hops: number }>;
};

export interface WebFinding {
  severity: "critical" | "warning" | "info" | "pass";
  category: string;
  title: string;
  detail: string;
  fix?: string;
}

export interface PageContentStatus {
  status: "checked" | "not_checked";
  mode: "static_sufficient" | "headless_worker" | "not_checked";
  renderedInWorker: boolean;
  shellKind: string | null;
  code?: "worker_required" | "worker_unavailable" | null;
}

export interface RenderShellVerdict {
  status: string;
  mode?: string;
  html?: string;
  renderedInWorker?: boolean;
  refused?: boolean;
  shellDetection?: { shellKind?: string | null };
}

export interface ScanWebsiteOptions {
  renderShell?: (targetUrl: string, staticHtml: string) => Promise<RenderShellVerdict>;
}

export interface WebScanResult {
  url: string;
  finalUrl: string;
  ok: boolean;
  responseMs: number;
  statusCode: number;
  findings: WebFinding[];
  summary: { critical: number; warnings: number; passed: number; score: number };
  pageContent?: PageContentStatus;
  platform?: {
    name: string;
    canAutoFix: boolean;
    fixFiles?: Array<{ filename: string; language: string; content: string; instructions: string }>;
    manualSteps?: string[];
  };
  error?: string;
}

const FETCH_TIMEOUT_MS = 15_000;

const SECURITY_HEADERS: ReadonlyArray<{ header: string; label: string; why: string; fix: string }> = [
  { header: "content-security-policy", label: "Content Security Policy", why: "Without it, attackers can inject malicious scripts into your pages (XSS attacks).", fix: "Add a Content-Security-Policy HTTP header. Start with: Content-Security-Policy: default-src 'self'" },
  { header: "strict-transport-security", label: "HTTPS Enforcement (HSTS)", why: "Without it, browsers can be tricked into loading your site over HTTP — exposing passwords and data.", fix: "Add: Strict-Transport-Security: max-age=31536000; includeSubDomains" },
  { header: "x-frame-options", label: "Clickjacking Protection", why: "Without it, attackers can embed your site invisibly inside another page to steal clicks.", fix: "Add: X-Frame-Options: SAMEORIGIN  (or use Content-Security-Policy: frame-ancestors 'self')" },
  { header: "x-content-type-options", label: "MIME Sniffing Protection", why: "Without it, browsers may misinterpret uploaded files as executable scripts.", fix: "Add: X-Content-Type-Options: nosniff" },
  { header: "referrer-policy", label: "Referrer Privacy", why: "Without it, your full URL (including paths and query strings) is shared with every third-party site you link to.", fix: "Add: Referrer-Policy: strict-origin-when-cross-origin" },
];

function summarizeFindings(findings: WebFinding[]): WebScanResult["summary"] {
  let critical = 0, warnings = 0, passed = 0;
  for (const f of findings) {
    if (f.severity === "critical") critical++;
    else if (f.severity === "warning") warnings++;
    else if (f.severity === "pass") passed++;
  }
  const total = critical + warnings + passed;
  const score = total === 0 ? 50 : Math.max(0, Math.min(100, Math.round((passed / total) * 100 - (critical * 12 + warnings * 4))));
  return { critical, warnings, passed, score };
}

export async function scanWebsite(rawUrl: string, options?: ScanWebsiteOptions): Promise<WebScanResult> {
  let url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;

  const findings: WebFinding[] = [];
  const add = (severity: WebFinding["severity"], category: string, title: string, detail: string, fix?: string) => {
    findings.push(fix === undefined ? { severity, category, title, detail } : { severity, category, title, detail, fix });
  };

  let responseMs = 0, statusCode = 0, finalUrl = url, html = "";
  let headers: Headers;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const start = Date.now();
    const got = await guardedFetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "GateTest/1.0 Site Scanner (gatetest.io)", Accept: "text/html,application/xhtml+xml" },
    });
    const res = got.response;
    clearTimeout(timer);
    responseMs = Date.now() - start;
    statusCode = res.status;
    finalUrl = res.url || got.url;
    headers = res.headers;
    html = await res.text().catch(() => "");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network error";
    return {
      url: rawUrl, finalUrl, ok: false, responseMs: 0, statusCode: 0, findings: [],
      summary: { critical: 0, warnings: 0, passed: 0, score: 0 },
      error: `Could not reach ${url}: ${msg}`,
    };
  }

  if (finalUrl.startsWith("http://")) {
    add("critical", "Security", "Your site does not use HTTPS", "All data — passwords, form submissions, personal details — is sent in plain text that anyone on the same network can read.", "Enable HTTPS through your hosting provider. Most modern hosts (Vercel, Netlify, Cloudflare) do this for free.");
  } else {
    add("pass", "Security", "HTTPS is enabled", "Traffic between your visitors and your site is encrypted.");
  }

  if (responseMs > 3000) {
    add("critical", "Performance", `Your site loads slowly (${(responseMs / 1000).toFixed(1)}s server response)`, "Studies show 40% of visitors leave if a page takes more than 3 seconds to load. Slow sites also rank lower on Google.", "Use a CDN (Cloudflare, Vercel, Netlify), enable caching, and compress images. Check Google PageSpeed Insights for a detailed breakdown.");
  } else if (responseMs > 1500) {
    add("warning", "Performance", `Server response time is ${(responseMs / 1000).toFixed(1)}s`, "This is acceptable but could be faster. Under 1 second is ideal.", "Enable caching headers, use a CDN, and optimise your server-side code.");
  } else {
    add("pass", "Performance", `Fast server response (${responseMs}ms)`, "Your server responds quickly.");
  }

  for (const { header, label, why, fix } of SECURITY_HEADERS) {
    const val = headers.get(header);
    if (!val) add(header === "content-security-policy" ? "critical" : "warning", "Security", `Missing: ${label}`, why, fix);
    else add("pass", "Security", `${label} is configured`, `Header present: ${val.slice(0, 80)}`);
  }

  const rawCookie = headers.get("set-cookie") || "";
  for (const cookie of rawCookie ? [rawCookie] : []) {
    const name = cookie.split("=")[0]?.trim() || "Cookie";
    if (!/\bHttpOnly\b/i.test(cookie)) {
      add("warning", "Security", `Cookie "${name}" is readable by JavaScript`, "If your site ever has an XSS vulnerability, attackers could steal this cookie and hijack user sessions.", "Add the HttpOnly flag to your cookie: Set-Cookie: name=value; HttpOnly; Secure; SameSite=Lax");
    }
    if (!/\bSecure\b/i.test(cookie) && finalUrl.startsWith("https://")) {
      add("warning", "Security", `Cookie "${name}" can be sent over HTTP`, "Even though your site uses HTTPS, this cookie could be sent over an insecure connection.", "Add the Secure flag: Set-Cookie: name=value; HttpOnly; Secure; SameSite=Lax");
    }
  }

  // Client-rendered shell & worker-only render gate (GT-F.140).
  let pageContent: PageContentStatus | undefined;
  let inspectHtml = Boolean(html);
  if (options?.renderShell) {
    const verdict = await options.renderShell(finalUrl, html);
    if (verdict.status === "rendered") {
      html = typeof verdict.html === "string" ? verdict.html : html;
      inspectHtml = Boolean(html);
      pageContent = {
        status: "checked",
        mode: verdict.mode === "headless_worker" ? "headless_worker" : "static_sufficient",
        renderedInWorker: Boolean(verdict.renderedInWorker),
        shellKind: verdict.shellDetection?.shellKind ?? null,
      };
    } else {
      inspectHtml = false;
      pageContent = {
        status: "not_checked", mode: "not_checked", renderedInWorker: false,
        shellKind: verdict.shellDetection?.shellKind ?? null,
        code: verdict.refused ? "worker_required" : "worker_unavailable",
      };
      add(
        "info", "Page Content", "Client-rendered page content not checked",
        verdict.refused
          ? "This page serves a client-rendered JavaScript or iframe shell. Headless rendering runs only inside the isolated scan worker, so page-content checks are reported as NOT CHECKED here."
          : "This page serves a client-rendered JavaScript or iframe shell, and the headless render worker was unavailable. Page-content checks are reported as NOT CHECKED.",
      );
    }
  }

  if (inspectHtml) {
    const title = (matchTitleTag(html) ?? "").trim();
    if (!title) {
      add("warning", "SEO", "Missing page title", "Your page has no <title> tag. Google uses this as the headline in search results.", "Add <title>Your Page Name | Your Brand</title> inside the <head> section.");
    } else if (title.length > 60) {
      add("warning", "SEO", `Page title is too long (${title.length} chars)`, `"${title.slice(0, 50)}…" — Google cuts off titles over 60 characters in search results.`, "Shorten your title to under 60 characters.");
    } else {
      add("pass", "SEO", "Page title present", `"${title}"`);
    }

    const desc = (matchMetaDescriptionTag(html) ?? "").trim();
    if (!desc) {
      add("warning", "SEO", "Missing meta description", "Google shows this text under your page title in search results. Without it, Google picks random text from your page.", 'Add <meta name="description" content="A clear 1-2 sentence description of this page."> in the <head>.');
    } else {
      add("pass", "SEO", "Meta description present", `"${desc.slice(0, 80)}"`);
    }

    const imgMatches = html.match(/<img\s[^>]*>/gi) || [];
    const imgsMissingAlt = imgMatches.filter((img) => !/\balt\s*=\s*["'][^"']*["']/i.test(img) && !/\balt\s*=\s*["']["']/i.test(img)).length;
    if (imgsMissingAlt > 0) {
      add("warning", "Accessibility", `${imgsMissingAlt} image${imgsMissingAlt > 1 ? "s are" : " is"} missing a description`, "Screen readers (used by blind and visually impaired visitors) can't interpret images without an alt attribute. This also hurts your Google Image ranking.", 'Add alt="description of the image" to every <img> tag.');
    } else if (imgMatches.length > 0) {
      add("pass", "Accessibility", "All images have descriptions", `${imgMatches.length} image(s) checked.`);
    }

    if (!/<meta\s[^>]*name=["']viewport["']/i.test(html)) {
      add("critical", "Mobile", "Your site is not mobile-friendly", "Without a viewport tag, your site renders at full desktop width on phones and is nearly unusable. 60%+ of web traffic is mobile.", 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> inside the <head>.');
    } else {
      add("pass", "Mobile", "Mobile viewport configured", "Site should scale correctly on phones and tablets.");
    }

    if (finalUrl.startsWith("https://")) {
      const httpResources = (html.match(/\bsrc\s*=\s*["']http:\/\//gi) || []).length
        + (html.match(/\bhref\s*=\s*["']http:\/\//gi) || []).filter((h) => !/nofollow|canonical|alternate/.test(h)).length;
      if (httpResources > 2) {
        add("warning", "Security", `${httpResources} insecure (HTTP) resources loaded on an HTTPS page`, "Loading HTTP resources on an HTTPS page is called 'mixed content'. Browsers block some of these, breaking your site silently.", "Change all src= and href= values to use https:// instead of http://.");
      }
    }

    const inlineScripts = (html.match(/<script(?!\s+src)[^>]*>/gi) || []).length;
    if (inlineScripts > 5) {
      add("info", "Security", `${inlineScripts} inline scripts detected`, "Inline scripts make it harder to enforce a Content Security Policy, which protects against XSS attacks.", "Move scripts to external .js files and reference them with <script src='...'> tags.");
    }
  }

  if (statusCode >= 400) {
    const detail = statusCode === 404 ? "The page was not found. Visitors and search engines will see an error."
      : statusCode === 403 ? "Access denied. The server is refusing to show this page."
      : `Your server returned an error code (${statusCode}).`;
    add("critical", "Availability", `Site returned HTTP ${statusCode}`, detail, "Check your hosting configuration and ensure the URL is correct.");
  }

  const platformInfo = detectPlatform(headers, html, finalUrl);
  const platformFix = generatePlatformFix(platformInfo.platform, findings);
  const platform = {
    name: platformInfo.label,
    canAutoFix: platformInfo.canAutoFix && platformFix.files.length > 0,
    ...(platformFix.files.length > 0 ? { fixFiles: platformFix.files } : {}),
    ...(platformFix.manualSteps && platformFix.manualSteps.length > 0 ? { manualSteps: platformFix.manualSteps } : {}),
  };

  return {
    url: rawUrl, finalUrl, ok: statusCode >= 200 && statusCode < 400, responseMs, statusCode, findings,
    summary: summarizeFindings(findings),
    ...(pageContent ? { pageContent } : {}),
    platform,
  };
}
