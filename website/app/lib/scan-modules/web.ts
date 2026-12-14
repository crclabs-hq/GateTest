/**
 * Web-surface scan modules: accessibility, seo, links, performance, compatibility.
 */

import type { ModuleContext, ModuleOutput, ModuleRunner, RepoFile } from "./types";

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;
const isTestPath = (p: string): boolean => /(^|\/)(test|tests|__tests__|spec)(\/|$)|\.(test|spec)\./i.test(p);
const hasFile = (ctx: ModuleContext, needle: string): boolean => {
  const n = needle.toLowerCase();
  return ctx.files.some((p) => p.toLowerCase() === n);
};
const hasAny = (ctx: ModuleContext, names: string[]): boolean => names.some((n) => hasFile(ctx, n));
const findFile = (ctx: ModuleContext, path: string): RepoFile | undefined => ctx.fileContents.find((f) => f.path === path);
const parseJsonSafe = (text: string): Record<string, unknown> | null => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; } };

// Every fetched repo URL goes through the SSRF validator (src/core/guarded-fetch.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { guardedFetch } = require("../guarded-fetch") as {
  guardedFetch: (
    url: string,
    init?: RequestInit,
    opts?: { allowPrivateNetwork?: boolean },
  ) => Promise<{ response: Response; url: string; hops: number }>;
};

const JSX_EXT = /\.(tsx|jsx)$/i;
const SERVER_SAFE_EXCLUDE = /(\.config\.|^scripts\/|\/scripts\/|^build\/|\/build\/|^test|\/test|\.test\.|\.spec\.)/i;

const A11Y_COUNT_RULES: ReadonlyArray<{ re: RegExp; msg: (n: number) => string; filter?: (m: string) => boolean }> = [
  { re: /<img\s(?![^>]*\balt\s*=)/gi, msg: (n) => `${n} <img> tag(s) missing alt attribute` },
  { re: /<input(?![^>]*\b(?:aria-label|aria-labelledby|id)\s*=)/gi, msg: (n) => `${n} <input> without aria-label/aria-labelledby/id` },
  { re: /<button[^>]*>\s*<\/button>/g, filter: (m) => !/\baria-label\s*=/.test(m), msg: (n) => `${n} empty <button> without text or aria-label` },
  { re: /tabIndex\s*=\s*\{?\s*['"]?[1-9]/g, msg: (n) => `${n} positive tabIndex value(s) — disrupts natural tab order` },
  { re: /<a\s[^>]*\bhref\s*=\s*['"]#['"][^>]*>/g, msg: (n) => `${n} anchor(s) with href="#" used as button substitute` },
  { re: /\bautoFocus\b/g, msg: (n) => `${n} autoFocus usage(s) — breaks focus expectations for AT users` },
];

export const accessibility: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const f of ctx.fileContents.filter((x) => JSX_EXT.test(x.path) && !isTestPath(x.path))) {
    for (const rule of A11Y_COUNT_RULES) {
      checks++;
      const raw = f.content.match(rule.re);
      const count = raw ? (rule.filter ? raw.filter(rule.filter).length : raw.length) : 0;
      if (count > 0) {
        issues++;
        details.push(`${f.path}: ${rule.msg(count)}`);
      }
    }

    checks++;
    let badClick = 0;
    for (const tag of f.content.match(/<([a-zA-Z][a-zA-Z0-9]*)[^>]*\bonClick\s*=[^>]*>/g) ?? []) {
      const name = (tag.match(/^<([a-zA-Z][a-zA-Z0-9]*)/)?.[1] ?? "").toLowerCase();
      if (name !== "button" && name !== "a" && !/\bonKey(Down|Up|Press)\s*=/.test(tag) && !/\brole\s*=\s*['"]button['"]/.test(tag)) {
        badClick++;
      }
    }
    if (badClick > 0) {
      issues++;
      details.push(`${f.path}: ${badClick} non-button element(s) with onClick but no keyboard handler or role="button"`);
    }

    if (/<html\b/i.test(f.content)) {
      checks++;
      if (/<html(?![^>]*\blang\s*=)/i.test(f.content)) {
        issues++;
        details.push(`${f.path}: <html> tag missing lang attribute`);
      }
    }
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no JSX/TSX files to inspect" } : { checks, issues, details };
};

const SEO_REPO_FILES: ReadonlyArray<{ names: string[]; msg: string }> = [
  { names: ["robots.txt", "public/robots.txt", "app/robots.ts", "app/robots.txt"], msg: "repo: missing robots.txt (or app/robots.ts route)" },
  { names: ["sitemap.xml", "public/sitemap.xml", "app/sitemap.ts", "app/sitemap.xml"], msg: "repo: missing sitemap.xml (or app/sitemap.ts route)" },
  { names: ["app/layout.tsx", "app/layout.js", "pages/_app.tsx", "pages/_app.js"], msg: "repo: missing root layout (app/layout.* or pages/_app.*)" },
];
const LAYOUT_PATHS = new Set([
  "app/layout.tsx", "app/layout.js", "app/page.tsx", "app/page.js",
  "pages/_app.tsx", "pages/_app.js", "pages/index.tsx", "pages/index.js",
]);

export const seo: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const req of SEO_REPO_FILES) {
    checks++;
    if (!hasAny(ctx, req.names)) { issues++; details.push(req.msg); }
  }

  const layoutFiles = ctx.fileContents.filter((f) => LAYOUT_PATHS.has(f.path));
  for (const f of layoutFiles) {
    checks++;
    if (!/export\s+(const|let|var)\s+metadata\b/.test(f.content) && !/<title\b/i.test(f.content)) {
      issues++;
      details.push(`${f.path}: no 'metadata' export or <title> tag`);
    }
  }

  const combined = layoutFiles.map((f) => f.content).join("\n");
  checks++;
  if (layoutFiles.length > 0 && !/\bdescription\s*:/i.test(combined) && !/name\s*=\s*['"]description['"]/i.test(combined)) {
    issues++;
    details.push("layout/page: no description meta tag or metadata.description found");
  }

  const metaTagChecks: Array<{ tag: string; block: string; label: string }> = [
    { tag: "og:title", block: "openGraph", label: "Open Graph" },
    { tag: "og:description", block: "openGraph", label: "Open Graph" },
    { tag: "og:image", block: "openGraph", label: "Open Graph" },
    { tag: "twitter:card", block: "twitter", label: "Twitter card" },
    { tag: "twitter:title", block: "twitter", label: "Twitter card" },
  ];
  for (const { tag, block, label } of metaTagChecks) {
    checks++;
    const key = tag.split(":")[1];
    const present = combined.includes(tag) || (block === "openGraph" && combined.includes(tag.replace("og:", "openGraph")));
    const inBlock = new RegExp(`${block}[\\s\\S]{0,400}${key}\\s*:`, "i").test(combined);
    if (!present && !inBlock) { issues++; details.push(`layout/page: missing ${label} tag ${tag}`); }
  }

  checks++;
  if (!ctx.fileContents.some((f) => /application\/ld\+json/i.test(f.content))) {
    issues++;
    details.push("repo: no application/ld+json structured data found (informational)");
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no files to inspect" } : { checks, issues, details };
};

function resolveRelative(fromDir: string, rel: string): string {
  const parts = (fromDir ? fromDir.split("/") : []).filter(Boolean);
  for (const seg of rel.split("#")[0].split("?")[0].split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

const HREF_CHECKS: ReadonlyArray<{ pred: (h: string) => boolean; msg: (n: number) => string }> = [
  { pred: (h) => h === "" || h === "#", msg: (n) => `${n} empty/# href value(s)` },
  { pred: (h) => /^javascript:/i.test(h), msg: (n) => `${n} javascript: href value(s)` },
  { pred: (h) => (h.match(/\.\.\//g) ?? []).length >= 3, msg: (n) => `${n} href(s) traverse 3+ parent directories` },
  { pred: (h) => /^http:\/\//i.test(h) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(h), msg: (n) => `${n} insecure http:// link(s)` },
];

export const links: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;
  const fileSet = new Set(ctx.files);
  const allExternalUrls = new Set<string>();

  for (const f of ctx.fileContents) {
    const hrefs = Array.from(f.content.matchAll(/href\s*=\s*["']([^"']*)["']/gi), (m) => m[1]);
    if (hrefs.length > 0) {
      for (const hc of HREF_CHECKS) {
        checks++;
        const n = hrefs.filter(hc.pred).length;
        if (n > 0) { issues++; details.push(`${f.path}: ${hc.msg(n)}`); }
      }
      for (const h of hrefs) {
        if (/^https?:\/\//i.test(h) && !h.includes("localhost") && !h.includes("127.0.0.1")) allExternalUrls.add(h);
      }
    }
    for (const m of f.content.matchAll(/\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) allExternalUrls.add(m[1]);

    if (f.path.toLowerCase().endsWith(".md")) {
      for (const [re, label] of [[/\[[^\]]*\]\(\s*\)/g, "markdown link(s) with empty target"], [/!\[\s*\]\(/g, "markdown image(s) without alt text"]] as const) {
        checks++;
        const m = f.content.match(re);
        if (m) { issues++; details.push(`${f.path}: ${m.length} ${label}`); }
      }
      const relLinks = Array.from(f.content.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g), (m) => m[1])
        .filter((l) => !/^[a-z]+:\/\//i.test(l) && !l.startsWith("#") && !l.startsWith("mailto:") && l.length > 0);
      if (relLinks.length > 0) {
        checks++;
        const dir = f.path.split("/").slice(0, -1).join("/");
        const broken = relLinks.filter((rel) => { const r = resolveRelative(dir, rel); return r && !fileSet.has(r); }).length;
        if (broken > 0) { issues++; details.push(`${f.path}: ${broken} broken relative markdown link(s)`); }
      }
    }
  }

  const urlsToCheck = Array.from(allExternalUrls).slice(0, 50);
  if (urlsToCheck.length > 0) {
    const urlResults = await Promise.allSettled(urlsToCheck.map(async (url) => {
      const verify = async (method: "HEAD" | "GET") => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          const { response } = await guardedFetch(url, { method, signal: controller.signal, headers: { "User-Agent": "GateTest/LinkChecker" } });
          return { url, status: response.status, ok: response.ok };
        } finally { clearTimeout(timeout); }
      };
      try {
        return await verify("HEAD");
      } catch (err) {
        if ((err as { blocked?: boolean }).blocked === true) return { url, status: 0, ok: false, blocked: true };
        try { return await verify("GET"); } catch { return { url, status: 0, ok: false, error: (err as Error).message }; }
      }
    }));

    for (const r of urlResults) {
      checks++;
      if (r.status === "fulfilled" && !r.value.ok) {
        issues++;
        const { url, status } = r.value;
        if ("blocked" in r.value && r.value.blocked === true) details.push(`warning: Link not checked (points at a private or internal address, so it was not requested): ${url}`);
        else if (status === 404) details.push(`error: BROKEN LINK (404): ${url}`);
        else if (status === 0) details.push(`warning: Link unreachable: ${url}`);
        else details.push(`warning: Link returned HTTP ${status}: ${url}`);
      }
    }
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no link-bearing files found" } : { checks, issues, details };
};

const HEAVY_LIBS = ["lodash", "moment", "rxjs", "antd", "material-ui", "@mui/material"];

export const performance: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  const pkg = findFile(ctx, "package.json");
  if (pkg) {
    const parsed = parseJsonSafe(pkg.content);
    for (const key of ["dependencies", "devDependencies"]) {
      checks++;
      const count = parsed?.[key] ? Object.keys(parsed[key] as Record<string, string>).length : 0;
      if (count > 50) { issues++; details.push(`package.json: ${key} has ${count} entries (>50) — large install surface`); }
    }
    checks++;
    if (parsed && parsed.main !== undefined && parsed.sideEffects === undefined) {
      issues++;
      details.push("package.json: library-like (has 'main') but no 'sideEffects' declared — hurts tree-shaking");
    }
  }

  const syncFsRe = /\bfs\.(readFileSync|statSync|existsSync|readdirSync|writeFileSync)\b/g;
  for (const f of ctx.fileContents) {
    const lines = f.content.split("\n");
    if (lines.length > 5000) { checks++; issues++; details.push(`${f.path}: ${lines.length} lines — extremely large file`); }
    if (!SOURCE_EXT.test(f.path)) continue;
    if (!SERVER_SAFE_EXCLUDE.test(f.path)) {
      const sync = f.content.match(syncFsRe);
      if (sync) { checks++; issues++; details.push(`${f.path}: ${sync.length} synchronous fs call(s) — blocks event loop`); }
    }
    for (let i = 0; i < lines.length; i++) {
      if (/while\s*\(\s*true\s*\)/.test(lines[i]) && !/\b(break|return|throw)\b/.test(lines.slice(i, Math.min(lines.length, i + 20)).join("\n"))) {
        checks++; issues++; details.push(`${f.path}:${i + 1}: while(true) without visible break/return within 20 lines`);
      }
    }
    for (const lib of HEAVY_LIBS) {
      if (new RegExp(`import\\s+(?:\\w+|\\*\\s+as\\s+\\w+)\\s+from\\s+['"]${lib}['"]`).test(f.content)) {
        checks++; issues++; details.push(`${f.path}: full-package import of '${lib}' — use cherry-picked imports`);
      }
    }
  }

  const publicImgs = ctx.files.filter((p) => /^public\//.test(p) && /\.(png|jpe?g|gif)$/i.test(p));
  checks++;
  if (publicImgs.length > 30) { issues++; details.push(`public/: ${publicImgs.length} raster images — consider next/image optimization`); }

  if (pkg) {
    checks++;
    if (!hasAny(ctx, ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"])) {
      issues++;
      details.push("repo: package.json present but no lockfile — non-reproducible installs");
    }
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no files to analyse" } : { checks, issues, details };
};

const COMPAT_FEATURES: ReadonlyArray<{ re: RegExp; name: string; note: string }> = [
  { re: /\bPromise\.allSettled\s*\(/g, name: "Promise.allSettled", note: "ES2020+" },
  { re: /\bPromise\.any\s*\(/g, name: "Promise.any", note: "ES2021+" },
  { re: /\.at\s*\(\s*-?\d+\s*\)/g, name: "Array.prototype.at", note: "ES2022+" },
  { re: /\bstructuredClone\s*\(/g, name: "structuredClone", note: "Node 17+/ES2022+" },
  { re: /\.replaceAll\s*\(/g, name: "String.prototype.replaceAll", note: "ES2021+" },
  { re: /\b\d+n\b/g, name: "BigInt literal", note: "ES2020+" },
];

export const compatibility: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  const pkg = findFile(ctx, "package.json");
  const parsed = pkg ? parseJsonSafe(pkg.content) : null;

  checks++;
  if (!hasFile(ctx, ".browserslistrc") && !(parsed !== null && parsed.browserslist !== undefined)) {
    issues++;
    details.push("repo: no browserslist configuration (.browserslistrc or package.json#browserslist)");
  }
  checks++;
  const engines = parsed?.engines as Record<string, string> | undefined;
  if (!engines?.node) { issues++; details.push("package.json: missing 'engines.node' field"); }

  for (const f of ctx.fileContents.filter((x) => SOURCE_EXT.test(x.path) && !isTestPath(x.path))) {
    let depth = 0, inAsyncFn = false, fnDepth = 0, topLevelAwaits = 0;
    for (const ln of f.content.split("\n")) {
      if (/\basync\s+function\b|async\s*\([^)]*\)\s*=>|async\s+\w+\s*\(/.test(ln)) { inAsyncFn = true; fnDepth = depth; }
      depth += (ln.match(/\{/g) ?? []).length - (ln.match(/\}/g) ?? []).length;
      if (inAsyncFn && depth <= fnDepth) inAsyncFn = false;
      if (!inAsyncFn && depth === 0 && /^\s*await\b/.test(ln)) topLevelAwaits++;
    }
    if (topLevelAwaits > 0) { checks++; issues++; details.push(`${f.path}: ${topLevelAwaits} top-level await(s) — requires ESM target`); }

    for (const { re, name, note } of COMPAT_FEATURES) {
      const m = f.content.match(re);
      if (m) { checks++; issues++; details.push(`${f.path}: ${m.length} use(s) of ${name} — ${note} required`); }
    }
    if (/class\s+\w+[^{]*\{[\s\S]*?#\w+/.test(f.content)) {
      checks++; issues++; details.push(`${f.path}: private class fields (#field) — ES2022 required`);
    }
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no source files to inspect" } : { checks, issues, details };
};
