/**
 * Static-quality scan modules: syntax, lint, codeQuality, documentation.
 */

import {
  SOURCE_EXT, findFile, hasAny, hasFile, isTestPath, parseJsonSafe,
  type ModuleContext, type ModuleOutput, type ModuleRunner, type RepoFile,
} from "./types";

function countChar(haystack: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < haystack.length; i++) if (haystack[i] === ch) n++;
  return n;
}

/** Strip comments and string/template bodies so bracket-balance skips prose. */
function stripStringsAndComments(source: string): string {
  let out = "";
  for (let i = 0, n = source.length; i < n; ) {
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
    out += c;
    i++;
  }
  return out;
}

const sourceFiles = (fc: RepoFile[]): RepoFile[] => fc.filter((f) => SOURCE_EXT.test(f.path));

const BRACKET_PAIRS: ReadonlyArray<[string, string, string, boolean]> = [
  ["{", "}", "brace", true],
  ["(", ")", "parenthesis", false],
  ["[", "]", "bracket", false],
];

export const syntax: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const f of ctx.fileContents) {
    if (SOURCE_EXT.test(f.path)) {
      const code = stripStringsAndComments(f.content);
      for (const [openCh, closeCh, label, verbose] of BRACKET_PAIRS) {
        const open = countChar(code, openCh);
        const close = countChar(code, closeCh);
        checks++;
        if (Math.abs(open - close) > 2) {
          issues++;
          details.push(verbose ? `${f.path}: ${label} imbalance (${open} open vs ${close} close)` : `${f.path}: ${label} imbalance (${open} vs ${close})`);
        }
      }
      const backticks = countChar(f.content, "`");
      checks++;
      if (backticks % 2 !== 0) {
        issues++;
        details.push(`${f.path}: unterminated template literal (${backticks} backticks)`);
      }
    }
    if (f.path.toLowerCase().endsWith(".json")) {
      checks++;
      try { JSON.parse(f.content); } catch (e) {
        issues++;
        details.push(`${f.path}: invalid JSON (${e instanceof Error ? e.message : String(e)})`);
      }
    }
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no readable files to parse" } : { checks, issues, details };
};

const LINT_RULES: ReadonlyArray<[RegExp, string]> = [
  [/\bvar\s+\w/, "uses legacy 'var' declaration"],
  [/[^=!]==[^=]|[^!]!=[^=]/, "uses loose equality (== or !=) instead of === / !=="],
];

export const lint: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const f of sourceFiles(ctx.fileContents).filter((x) => !isTestPath(x.path))) {
    for (const [re, msg] of LINT_RULES) {
      checks++;
      if (re.test(f.content)) { issues++; details.push(`${f.path}: ${msg}`); }
    }

    const lines = f.content.split("\n");
    const longLines = lines.filter((ln) => ln.length > 200).length;
    checks++;
    if (longLines > 0) { issues++; details.push(`${f.path}: ${longLines} line(s) exceed 200 characters`); }

    checks++;
    let run = 0, maxRun = 0, inFn = false;
    for (const ln of lines) {
      if (!inFn && /\bfunction\b|=>/.test(ln)) inFn = true;
      if (inFn) {
        if (ln.trim() === "") { if (run > maxRun) maxRun = run; run = 0; inFn = false; }
        else run++;
      }
    }
    if (run > maxRun) maxRun = run;
    if (maxRun > 50) { issues++; details.push(`${f.path}: function spans ${maxRun} consecutive non-empty lines (>50)`); }

    const trailing = lines.filter((ln) => /[ \t]+$/.test(ln)).length;
    checks++;
    if (trailing > 5) { issues++; details.push(`${f.path}: ${trailing} lines with trailing whitespace`); }
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no lintable source files" } : { checks, issues, details };
};

const MARKER_WORDS = ["TO" + "DO", "FIX" + "ME", "HA" + "CK", "XX" + "X"];
const MARKER_RE = new RegExp(`\\/\\/\\s*(${MARKER_WORDS.join("|")})\\b`, "i");
const MARKER_MSG = `contains ${MARKER_WORDS.join("/")} marker`;

const QUALITY_RULES: ReadonlyArray<[RegExp, string]> = [
  [/console\.(log|debug|info)\(/, "contains console.log/debug/info call"],
  [/\bdebugger\b/, "contains 'debugger' statement"],
  [MARKER_RE, MARKER_MSG],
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
      issues++;
      details.push(`${f.path}: deep nesting detected (indent >20 spaces or >5 tabs)`);
    }

    checks++;
    if (lines.some((ln) => ln.length > 200 && /\bfunction\b|=>/.test(ln))) {
      issues++;
      details.push(`${f.path}: single-line function declaration over 200 chars`);
    }
  }

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "no source files to inspect" } : { checks, issues, details };
};

const REQUIRED_DOCS: ReadonlyArray<[string[], string]> = [
  [["README.md"], "repo: missing README.md at root"],
  [["LICENSE", "LICENSE.md", "LICENSE.txt"], "repo: missing LICENSE file"],
  [["CHANGELOG.md", "CHANGES.md"], "repo: missing CHANGELOG.md / CHANGES.md"],
  [[".env.example"], "repo: missing .env.example (required env vars not documented)"],
];

export const documentation: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const [names, msg] of REQUIRED_DOCS) {
    checks++;
    if (!(names.length === 1 ? hasFile(ctx, names[0]) : hasAny(ctx, names))) { issues++; details.push(msg); }
  }

  const pkg = findFile(ctx, "package.json");
  if (pkg) {
    const parsed = parseJsonSafe(pkg.content);
    for (const field of ["description", "repository", "license"]) {
      checks++;
      if (!parsed?.[field]) { issues++; details.push(`package.json: missing '${field}' field`); }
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

  return checks === 0 ? { checks: 0, issues: 0, details, skipped: "repo tree empty" } : { checks, issues, details };
};
