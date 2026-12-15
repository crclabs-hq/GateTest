/**
 * Static-quality scan modules: syntax, lint, codeQuality, documentation.
 */
import { SOURCE_EXT, findFile, hasAny, isTestPath, parseJsonSafe, type ModuleContext, type ModuleOutput, type ModuleRunner, type RepoFile } from "./types";

const countOccurrences = (s: string, ch: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n++;
  return n;
};

// Strips comments and string/template contents so bracket-balance counts skip non-code text.
function stripStringsAndComments(source: string): string {
  let out = "", i = 0;
  const n = source.length;
  while (i < n) {
    const two = source.slice(i, i + 2);
    if (two === "//") { while (i < n && source[i] !== "\n") i++; continue; }
    if (two === "/*") { i += 2; while (i < n && source.slice(i, i + 2) !== "*/") i++; i += 2; continue; }
    const c = source[i];
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < n && source[i] !== c) { if (source[i] === "\\") i++; i++; }
      i++;
      continue;
    }
    out += c; i++;
  }
  return out;
}

const sourceFiles = (fc: RepoFile[]): RepoFile[] => fc.filter((f) => SOURCE_EXT.test(f.path));

export const syntax: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;
  for (const f of ctx.fileContents) {
    if (SOURCE_EXT.test(f.path)) {
      const code = stripStringsAndComments(f.content);
      for (const [open, close, label, verbose] of [["{", "}", "brace", true], ["(", ")", "parenthesis", false], ["[", "]", "bracket", false]] as const) {
        const o = countOccurrences(code, open), c = countOccurrences(code, close);
        checks++;
        if (Math.abs(o - c) > 2) { issues++; details.push(`${f.path}: ${label} imbalance (${o}${verbose ? " open" : ""} vs ${c}${verbose ? " close" : ""})`); }
      }
      const backticks = countOccurrences(f.content, "`");
      checks++;
      if (backticks % 2 !== 0) { issues++; details.push(`${f.path}: unterminated template literal (${backticks} backticks)`); }
    }
    if (f.path.toLowerCase().endsWith(".json")) {
      checks++;
      try { JSON.parse(f.content); } catch (e) {
        issues++;
        details.push(`${f.path}: invalid JSON (${e instanceof Error ? e.message : String(e)})`);
      }
    }
  }
  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no readable files to parse" };
  return { checks, issues, details };
};

export const lint: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;
  for (const f of sourceFiles(ctx.fileContents).filter((x) => !isTestPath(x.path))) {
    checks++;
    if (/\bvar\s+\w/.test(f.content)) { issues++; details.push(`${f.path}: uses legacy 'var' declaration`); }
    checks++;
    if (/[^=!]==[^=]|[^!]!=[^=]/.test(f.content)) { issues++; details.push(`${f.path}: uses loose equality (== or !=) instead of === / !==`); }
    const lines = f.content.split("\n");
    const longLineCount = lines.filter((ln) => ln.length > 200).length;
    checks++;
    if (longLineCount > 0) { issues++; details.push(`${f.path}: ${longLineCount} line(s) exceed 200 characters`); }
    checks++;
    let run = 0, maxRun = 0, inFn = false;
    for (const ln of lines) {
      if (!inFn && /\bfunction\b|=>/.test(ln)) inFn = true;
      if (inFn) {
        if (ln.trim() === "") { if (run > maxRun) maxRun = run; run = 0; inFn = false; } else run++;
      }
    }
    if (run > maxRun) maxRun = run;
    if (maxRun > 50) { issues++; details.push(`${f.path}: function spans ${maxRun} consecutive non-empty lines (>50)`); }
    const trailingCount = lines.filter((ln) => /[ \t]+$/.test(ln)).length;
    checks++;
    if (trailingCount > 5) { issues++; details.push(`${f.path}: ${trailingCount} lines with trailing whitespace`); }
  }
  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no lintable source files" };
  return { checks, issues, details };
};

const MARKER_TOKENS = ["TO" + "DO", "FIX" + "ME", "HA" + "CK", "XX" + "X"];
const QUALITY_RULES: ReadonlyArray<[RegExp, string]> = [
  [/console\.(log|debug|info)\(/, "contains console.log/debug/info call"],
  [/\bdebugger\b/, "contains 'debugger' statement"],
  [new RegExp(`//\\s*(${MARKER_TOKENS.join("|")})\\b`, "i"), `contains ${MARKER_TOKENS.join("/")} marker`],
  [/\beval\s*\(/, "uses eval()"],
];

export const codeQuality: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;
  for (const f of sourceFiles(ctx.fileContents).filter((x) => !isTestPath(x.path))) {
    for (const [re, msg] of QUALITY_RULES) {
      checks++;
      if (re.test(f.content)) { issues++; details.push(`${f.path}: ${msg}`); }
    }
    const lines = f.content.split("\n");
    checks++;
    if (lines.length > 500) { issues++; details.push(`${f.path}: ${lines.length} lines (>500)`); }
    checks++;
    if (lines.some((ln) => (ln.match(/^ +/)?.[0].length ?? 0) > 20 || (ln.match(/^\t+/)?.[0].length ?? 0) > 5)) {
      issues++; details.push(`${f.path}: deep nesting detected (indent >20 spaces or >5 tabs)`);
    }
    checks++;
    if (lines.some((ln) => ln.length > 200 && /\bfunction\b|=>/.test(ln))) {
      issues++; details.push(`${f.path}: single-line function declaration over 200 chars`);
    }
  }
  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "no source files to inspect" };
  return { checks, issues, details };
};

export const documentation: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;
  for (const [names, msg] of [
    [["README.md"], "repo: missing README.md at root"],
    [["LICENSE", "LICENSE.md", "LICENSE.txt"], "repo: missing LICENSE file"],
    [["CHANGELOG.md", "CHANGES.md"], "repo: missing CHANGELOG.md / CHANGES.md"],
    [[".env.example"], "repo: missing .env.example (required env vars not documented)"],
  ] as ReadonlyArray<[string[], string]>) {
    checks++;
    if (!hasAny(ctx, names)) { issues++; details.push(msg); }
  }
  const pkg = findFile(ctx, "package.json");
  if (pkg) {
    const parsed = parseJsonSafe(pkg.content);
    for (const field of ["description", "repository", "license"]) {
      checks++;
      if (!parsed || !parsed[field]) { issues++; details.push(`package.json: missing '${field}' field`); }
    }
  }
  const src = sourceFiles(ctx.fileContents);
  if (src.length > 0) {
    checks++;
    const documented = src.filter((f) => f.content.trimStart().startsWith("/**")).length;
    const ratio = documented / src.length;
    if (ratio < 0.2) {
      issues++;
      details.push(`docs: only ${documented}/${src.length} source files (${Math.round(ratio * 100)}%) have file-level JSDoc (<20%)`);
    }
  }
  if (checks === 0) return { checks: 0, issues: 0, details, skipped: "repo tree empty" };
  return { checks, issues, details };
};
