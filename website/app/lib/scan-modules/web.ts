/** Web-surface scan modules: accessibility, seo, links, performance, compatibility. */
import type { ModuleContext, ModuleOutput, ModuleRunner, RepoFile } from "./types";

// CommonJS, required relatively: node:test loads this file outside webpack.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { guardedFetch } = require("../guarded-fetch") as {
  guardedFetch: (url: string, init?: RequestInit, opts?: { allowPrivateNetwork?: boolean }) => Promise<{ response: Response; url: string; hops: number }>;
};

const JSX_EXT = /\.(tsx|jsx)$/i;
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;
const SERVER_SAFE_EXCLUDE = /(\.config\.|^scripts\/|\/scripts\/|^build\/|\/build\/|^test|\/test|\.test\.|\.spec\.)/i;

const isTestPath = (p: string): boolean => /(^|\/)(test|tests|__tests__|spec)(\/|$)|\.(test|spec)\./i.test(p);
const hasFile = (ctx: ModuleContext, needle: string): boolean => ctx.files.some((p) => p.toLowerCase() === needle.toLowerCase());
const hasAny = (ctx: ModuleContext, names: string[]): boolean => names.some((n) => hasFile(ctx, n));
const findFile = (ctx: ModuleContext, path: string): RepoFile | undefined => ctx.fileContents.find((f) => f.path === path);
const parseJson = (s: string): Record<string, unknown> | null => { try { return JSON.parse(s) as Record<string, unknown>; } catch { return null; } };

export const accessibility: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  const targets = ctx.fileContents.filter((f) => JSX_EXT.test(f.path) && !isTestPath(f.path));

  const countRe = (f: RepoFile, re: RegExp, suffix: string) => {
    checks++;
    const m = f.content.match(re);
    if (m) { issues++; details.push(`${f.path}: ${m.length} ${suffix}`); }
  };
  for (const f of targets) {
    countRe(f, /<img\s(?![^>]*\balt\s*=)/gi, "<img> tag(s) missing alt attribute");
    countRe(f, /<input(?![^>]*\b(?:aria-label|aria-labelledby|id)\s*=)/gi, "<input> without aria-label/aria-labelledby/id");
    checks++;
    const unlabeled = (f.content.match(/<button[^>]*>\s*<\/button>/g) ?? []).filter((m) => !/\baria-label\s*=/.test(m));
    if (unlabeled.length > 0) { issues++; details.push(`${f.path}: ${unlabeled.length} empty <button> without text or aria-label`); }
    checks++;
    const badClick = (f.content.match(/<([a-zA-Z][a-zA-Z0-9]*)[^>]*\bonClick\s*=[^>]*>/g) ?? []).filter((tag) => {
      const name = (tag.match(/^<([a-zA-Z][a-zA-Z0-9]*)/)?.[1] ?? "").toLowerCase();
      return name !== "button" && name !== "a" && !/\bonKey(Down|Up|Press)\s*=/.test(tag) && !/\brole\s*=\s*['"]button['"]/.test(tag);
    }).length;
    if (badClick > 0) { issues++; details.push(`${f.path}: ${badClick} non-button element(s) with onClick but no keyboard handler or role="button"`); }
    countRe(f, /tabIndex\s*=\s*\{?\s*['"]?[1-9]/g, "positive tabIndex value(s) — disrupts natural tab order");
    countRe(f, /<a\s[^>]*\bhref\s*=\s*['"]#['"][^>]*>/g, 'anchor(s) with href="#" used as button substitute');
    if (/<html\b/i.test(f.content)) {
      checks++;
      if (/<html(?![^>]*\blang\s*=)/i.test(f.content)) { issues++; details.push(`${f.path}: <html> tag missing lang attribute`); }
    }
    countRe(f, /\bautoFocus\b/g, "autoFocus usage(s) — breaks focus expectations for AT users");
  }

  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no JSX/TSX files to inspect" };
  return { checks, issues, details };
};

export const seo: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  const required: Array<[string[], string]> = [
    [["robots.txt", "public/robots.txt", "app/robots.ts", "app/robots.txt"], "repo: missing robots.txt (or app/robots.ts route)"],
    [["sitemap.xml", "public/sitemap.xml", "app/sitemap.ts", "app/sitemap.xml"], "repo: missing sitemap.xml (or app/sitemap.ts route)"],
    [["app/layout.tsx", "app/layout.js", "pages/_app.tsx", "pages/_app.js"], "repo: missing root layout (app/layout.* or pages/_app.*)"],
  ];
  for (const [paths, msg] of required) { checks++; if (!hasAny(ctx, paths)) { issues++; details.push(msg); } }

  const layoutPaths = ["app/layout.tsx", "app/layout.js", "app/page.tsx", "app/page.js", "pages/_app.tsx", "pages/_app.js", "pages/index.tsx", "pages/index.js"];
  const layoutFiles = ctx.fileContents.filter((f) => layoutPaths.includes(f.path));
  for (const f of layoutFiles) {
    checks++;
    if (!/export\s+(const|let|var)\s+metadata\b/.test(f.content) && !/<title\b/i.test(f.content)) {
      issues++; details.push(`${f.path}: no 'metadata' export or <title> tag`);
    }
  }

  const combined = layoutFiles.map((f) => f.content).join("\n");
  checks++;
  if (layoutFiles.length > 0 && !/\bdescription\s*:/i.test(combined) && !/name\s*=\s*['"]description['"]/i.test(combined)) {
    issues++; details.push("layout/page: no description meta tag or metadata.description found");
  }
  for (const tag of ["og:title", "og:description", "og:image"]) {
    checks++;
    const ok = combined.includes(tag) || combined.includes(tag.replace("og:", "openGraph")) || new RegExp(`openGraph[\\s\\S]{0,400}${tag.split(":")[1]}\\s*:`, "i").test(combined);
    if (!ok) { issues++; details.push(`layout/page: missing Open Graph tag ${tag}`); }
  }
  for (const tag of ["twitter:card", "twitter:title"]) {
    checks++;
    if (!combined.includes(tag) && !new RegExp(`twitter[\\s\\S]{0,400}${tag.split(":")[1]}\\s*:`, "i").test(combined)) {
      issues++; details.push(`layout/page: missing Twitter card tag ${tag}`);
    }
  }
  checks++;
  if (!ctx.fileContents.some((f) => /application\/ld\+json/i.test(f.content))) {
    issues++; details.push("repo: no application/ld+json structured data found (informational)");
  }

  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no files to inspect" };
  return { checks, issues, details };
};

function resolveRelative(fromDir: string, rel: string): string {
  const cleanRel = rel.split("#")[0].split("?")[0];
  const parts = (fromDir ? fromDir.split("/") : []).filter(Boolean);
  for (const seg of cleanRel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

export const links: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  const fileSet = new Set(ctx.files);

  const hrefRules: Array<[(h: string) => boolean, string]> = [
    [(h) => h === "" || h === "#", "empty/# href value(s)"],
    [(h) => /^javascript:/i.test(h), "javascript: href value(s)"],
    [(h) => (h.match(/\.\.\//g) ?? []).length >= 3, "href(s) traverse 3+ parent directories"],
    [(h) => /^http:\/\//i.test(h) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(h), "insecure http:// link(s)"],
  ];
  for (const f of ctx.fileContents) {
    const hrefs = Array.from(f.content.matchAll(/href\s*=\s*["']([^"']*)["']/gi)).map((m) => m[1]);
    if (hrefs.length > 0) {
      for (const [pred, msg] of hrefRules) {
        checks++;
        const n = hrefs.filter(pred).length;
        if (n > 0) { issues++; details.push(`${f.path}: ${n} ${msg}`); }
      }
    }
    if (f.path.toLowerCase().endsWith(".md")) {
      checks++;
      const emptyMd = f.content.match(/\[[^\]]*\]\(\s*\)/g);
      if (emptyMd) { issues++; details.push(`${f.path}: ${emptyMd.length} markdown link(s) with empty target`); }
      checks++;
      const noAltImg = f.content.match(/!\[\s*\]\(/g);
      if (noAltImg) { issues++; details.push(`${f.path}: ${noAltImg.length} markdown image(s) without alt text`); }
      const relLinks = Array.from(f.content.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g))
        .map((m) => m[1])
        .filter((l) => !/^[a-z]+:\/\//i.test(l) && !l.startsWith("#") && !l.startsWith("mailto:") && l.length > 0);
      if (relLinks.length > 0) {
        checks++;
        const dir = f.path.split("/").slice(0, -1).join("/");
        const broken = relLinks.filter((rel) => { const r = resolveRelative(dir, rel); return r && !fileSet.has(r); }).length;
        if (broken > 0) { issues++; details.push(`${f.path}: ${broken} broken relative markdown link(s)`); }
      }
    }
  }

  const allExternalUrls = new Set<string>();
  for (const f of ctx.fileContents) {
    for (const m of f.content.matchAll(/href\s*=\s*["'](https?:\/\/[^"']+)["']/gi)) {
      if (!m[1].includes("localhost") && !m[1].includes("127.0.0.1")) allExternalUrls.add(m[1]);
    }
    for (const m of f.content.matchAll(/\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) allExternalUrls.add(m[1]);
  }
  const urlsToCheck = Array.from(allExternalUrls).slice(0, 50);
  if (urlsToCheck.length > 0) {
    const urlResults = await Promise.allSettled(
      urlsToCheck.map(async (url) => {
        const verify = async (method: "HEAD" | "GET") => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 8000);
          try {
            const { response } = await guardedFetch(url, {
              method,
              signal: controller.signal,
              headers: { "User-Agent": "GateTest/LinkChecker" },
            });
            return { url, status: response.status, ok: response.ok };
          } finally {
            clearTimeout(timeout);
          }
        };
        try {
          return await verify("HEAD");
        } catch (err) {
          // A refused address is final: a GET would be refused the same way.
          if ((err as { blocked?: boolean }).blocked === true) return { url, status: 0, ok: false, blocked: true };
          // Try GET if HEAD fails (some servers reject HEAD)
          try {
            return await verify("GET");
          } catch {
            return { url, status: 0, ok: false, error: (err as Error).message };
          }
        }
      })
    );

    for (const r of urlResults) {
      checks++;
      if (r.status === "fulfilled" && !r.value.ok) {
        const { url, status } = r.value;
        issues++;
        if ("blocked" in r.value && r.value.blocked === true) details.push(`warning: Link not checked (points at a private or internal address, so it was not requested): ${url}`);
        else if (status === 404) details.push(`error: BROKEN LINK (404): ${url}`);
        else if (status === 0) details.push(`warning: Link unreachable: ${url}`);
        else details.push(`warning: Link returned HTTP ${status}: ${url}`);
      }
    }
  }

  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no link-bearing files found" };
  return { checks, issues, details };
};

export const performance: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  const pkg = findFile(ctx, "package.json");
  const parsed = pkg ? parseJson(pkg.content) : null;
  if (pkg) {
    for (const key of ["dependencies", "devDependencies"]) {
      checks++;
      const count = Object.keys((parsed?.[key] as Record<string, string> | undefined) ?? {}).length;
      if (count > 50) { issues++; details.push(`package.json: ${key} has ${count} entries (>50) — large install surface`); }
    }
    checks++;
    if (parsed && parsed.main !== undefined && parsed.sideEffects === undefined) {
      issues++; details.push("package.json: library-like (has 'main') but no 'sideEffects' declared — hurts tree-shaking");
    }
  }
  for (const f of ctx.fileContents) {
    const lineCount = f.content.split("\n").length;
    if (lineCount > 5000) { checks++; issues++; details.push(`${f.path}: ${lineCount} lines — extremely large file`); }
  }
  const syncFsRe = /\bfs\.(readFileSync|statSync|existsSync|readdirSync|writeFileSync)\b/g;
  for (const f of ctx.fileContents) {
    if (!SOURCE_EXT.test(f.path) || SERVER_SAFE_EXCLUDE.test(f.path)) continue;
    const sync = f.content.match(syncFsRe);
    if (sync) { checks++; issues++; details.push(`${f.path}: ${sync.length} synchronous fs call(s) — blocks event loop`); }
  }
  for (const f of ctx.fileContents) {
    if (!SOURCE_EXT.test(f.path)) continue;
    const lines = f.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (/while\s*\(\s*true\s*\)/.test(lines[i]) && !/\b(break|return|throw)\b/.test(lines.slice(i, i + 20).join("\n"))) {
        checks++; issues++; details.push(`${f.path}:${i + 1}: while(true) without visible break/return within 20 lines`);
      }
    }
  }
  for (const f of ctx.fileContents) {
    if (!SOURCE_EXT.test(f.path)) continue;
    for (const lib of ["lodash", "moment", "rxjs", "antd", "material-ui", "@mui/material"]) {
      if (new RegExp(`import\\s+(?:\\w+|\\*\\s+as\\s+\\w+)\\s+from\\s+['"]${lib}['"]`).test(f.content)) {
        checks++; issues++; details.push(`${f.path}: full-package import of '${lib}' — use cherry-picked imports`);
      }
    }
  }
  const publicImgs = ctx.files.filter((p) => /^public\/.*\.(png|jpe?g|gif)$/i.test(p));
  checks++;
  if (publicImgs.length > 30) { issues++; details.push(`public/: ${publicImgs.length} raster images — consider next/image optimization`); }
  if (pkg) {
    checks++;
    if (!hasAny(ctx, ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"])) {
      issues++; details.push("repo: package.json present but no lockfile — non-reproducible installs");
    }
  }

  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no files to analyse" };
  return { checks, issues, details };
};

export const compatibility: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  const pkg = findFile(ctx, "package.json");
  const parsed = pkg ? parseJson(pkg.content) : null;
  checks++;
  if (!hasFile(ctx, ".browserslistrc") && !(parsed !== null && parsed.browserslist !== undefined)) {
    issues++; details.push("repo: no browserslist configuration (.browserslistrc or package.json#browserslist)");
  }
  checks++;
  const engines = parsed?.engines as Record<string, string> | undefined;
  if (!engines || !engines.node) { issues++; details.push("package.json: missing 'engines.node' field"); }

  const sources = ctx.fileContents.filter((f) => SOURCE_EXT.test(f.path) && !isTestPath(f.path));

  for (const f of sources) {
    const lines = f.content.split("\n");
    let depth = 0;
    let inAsyncFn = false;
    let fnDepth = 0;
    let topLevelAwaits = 0;

    for (const raw of lines) {
      const ln = raw;
      if (/\basync\s+function\b/.test(ln) || /async\s*\([^)]*\)\s*=>/.test(ln) || /async\s+\w+\s*\(/.test(ln)) {
        inAsyncFn = true;
        fnDepth = depth;
      }
      const opens = (ln.match(/\{/g) ?? []).length;
      const closes = (ln.match(/\}/g) ?? []).length;
      depth += opens - closes;
      if (inAsyncFn && depth <= fnDepth) inAsyncFn = false;

      if (!inAsyncFn && depth === 0 && /^\s*await\b/.test(ln)) {
        topLevelAwaits++;
      }
    }

    if (topLevelAwaits > 0) { checks++; issues++; details.push(`${f.path}: ${topLevelAwaits} top-level await(s) — requires ESM target`); }
    const featurePatterns: Array<[RegExp, string, string]> = [
      [/\bPromise\.allSettled\s*\(/g, "Promise.allSettled", "ES2020+"],
      [/\bPromise\.any\s*\(/g, "Promise.any", "ES2021+"],
      [/\.at\s*\(\s*-?\d+\s*\)/g, "Array.prototype.at", "ES2022+"],
      [/\bstructuredClone\s*\(/g, "structuredClone", "Node 17+/ES2022+"],
      [/\.replaceAll\s*\(/g, "String.prototype.replaceAll", "ES2021+"],
      [/\b\d+n\b/g, "BigInt literal", "ES2020+"],
    ];
    for (const [re, name, note] of featurePatterns) {
      const m = f.content.match(re);
      if (m) { checks++; issues++; details.push(`${f.path}: ${m.length} use(s) of ${name} — ${note} required`); }
    }
    if (/class\s+\w+[^{]*\{[\s\S]*?#\w+/.test(f.content)) {
      checks++; issues++; details.push(`${f.path}: private class fields (#field) — ES2022 required`);
    }
  }

  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no source files to inspect" };
  return { checks, issues, details };
};
