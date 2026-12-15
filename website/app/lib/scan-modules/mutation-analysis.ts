/**
 * Mutation analysis — static coverage-gap detection for untested mutation surfaces.
 */
import { SOURCE_EXT, type ModuleContext, type ModuleOutput } from "./types";

const TEST_PATH = /(^|\/)(test|tests|__tests__|spec)(\/|$)/i;
const TEST_FILE = /\.(test|spec)\.(ts|tsx|js|jsx|mjs)$/i;

const MUTATION_PATTERNS: Array<{ re: RegExp; label: string; severity: "error" | "warning" }> = [
  { re: /[^=!<>]=== *\d|[^=!<>]!== *\d/, label: "strict-equality-check on numeric literal", severity: "warning" },
  { re: /(?<![<>=!])[<>](?![<>=])/, label: "boundary comparison (</>)", severity: "warning" },
  { re: /(?<![<>=!])[<>]=(?![=])/, label: "boundary comparison (<=/>= )", severity: "warning" },
  { re: /[\w\s][+\-][=\s]*[\w(]/, label: "arithmetic operator (+/-)", severity: "warning" },
  { re: /[\w\s][*\/][=\s]*[\w(]/, label: "arithmetic operator (*//)", severity: "warning" },
  { re: /return\s+true\b/, label: "return-true (could silently become return-false)", severity: "error" },
  { re: /return\s+false\b/, label: "return-false (could silently become return-true)", severity: "error" },
  { re: /return\s+0\b/, label: "return-zero literal", severity: "warning" },
  { re: /&&/, label: "logical-AND (&&)", severity: "warning" },
  { re: /\|\|/, label: "logical-OR (||)", severity: "warning" },
];

const CRITICAL_PATH_RE = /(payment|charge|stripe|price|amount|balance|auth|login|token|password|secret|crypto|hash|sign|verify|encrypt|decrypt|permission|role|admin|sql|query|insert|update|delete|transaction)/i;

const isTestFile = (path: string): boolean => TEST_PATH.test(path) || TEST_FILE.test(path);
const isSourceFile = (path: string): boolean => SOURCE_EXT.test(path) && !isTestFile(path);

function extractExportedNames(content: string): string[] {
  const names = new Set<string>();
  const patterns = [
    /export\s+(?:async\s+)?function\s+(\w+)/g,
    /export\s+const\s+(\w+)\s*=/g,
    /export\s+default\s+(?:async\s+)?function\s+(\w+)/g,
    /exports\.(\w+)\s*=/g,
    /module\.exports\.(\w+)\s*=/g,
    /module\.exports\s*=\s*\{([^}]+)\}/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (!m[1]) continue;
      if (m[0].startsWith("module.exports")) {
        for (const k of m[1].split(",")) {
          const kn = k.trim().split(":")[0].trim();
          if (kn && /^\w+$/.test(kn)) names.add(kn);
        }
      } else names.add(m[1]);
    }
  }
  return Array.from(names);
}

function countMutationCandidates(content: string): { count: number; samples: string[] } {
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
  let count = 0;
  const samples: string[] = [];
  for (const { re, label } of MUTATION_PATTERNS) {
    const hits = stripped.match(new RegExp(re.source, "g"));
    if (hits && hits.length > 0) {
      count += hits.length;
      if (samples.length < 3) samples.push(`${hits.length}× ${label}`);
    }
  }
  return { count, samples };
}

export async function mutationAnalysis(ctx: ModuleContext): Promise<ModuleOutput> {
  const details: string[] = [];
  let checks = 0;
  let issues = 0;
  const sourceFiles = ctx.fileContents.filter((f) => isSourceFile(f.path));
  const testFiles = ctx.fileContents.filter((f) => isTestFile(f.path));
  if (sourceFiles.length === 0) return { checks: 1, issues: 0, details: [], skipped: "no source files to analyse" };
  checks++;
  const testCoverage = new Set<string>();
  for (const tf of testFiles) {
    for (const imp of tf.content.match(/(?:from|require)\s*\(['"]([^'"]+)['"]\)/g) || []) {
      const m = imp.match(/['"]([^'"]+)['"]/);
      if (m) testCoverage.add(m[1].replace(/^\.\//, "").replace(/\.[^.]+$/, ""));
    }
    for (const id of tf.content.match(/\b([A-Za-z_]\w{3,})\b/g) || []) testCoverage.add(id);
  }
  for (const f of sourceFiles) {
    checks++;
    const { count, samples } = countMutationCandidates(f.content);
    if (count === 0) continue;
    const noExt = f.path.replace(/\.[^.]+$/, "");
    const baseName = noExt.replace(/^.*\//, "");
    const isCovered = testCoverage.has(baseName) || testCoverage.has(f.path) || testCoverage.has(noExt);
    const isCritical = CRITICAL_PATH_RE.test(f.path) || CRITICAL_PATH_RE.test(f.content.slice(0, 2000));
    if (!isCovered) {
      issues++;
      details.push(`${f.path}: ${isCritical ? "error" : "warning"}: ${isCritical ? "CRITICAL-PATH" : "untested"} mutation surface — ${count} mutation candidate${count > 1 ? "s" : ""} (${samples.join("; ")}) with no test coverage. Risk: logic bugs here would pass your test suite undetected.`);
    } else if (isCritical && count > 5) {
      const uncoveredFns = extractExportedNames(f.content).filter((n) => !testCoverage.has(n));
      if (uncoveredFns.length > 0) {
        issues++;
        details.push(`${f.path}: warning: critical-path file has ${count} mutation candidates — exported functions not found in any test: ${uncoveredFns.slice(0, 5).join(", ")}. Add targeted tests for ${samples[0] || "boundary conditions"}.`);
      }
    }
  }
  details.push(`info: mutation-surface analysis — ${sourceFiles.length} source files, ${testFiles.length} test files, ${issues} file${issues !== 1 ? "s" : ""} with untested mutation candidates identified`);
  return { checks, issues, details };
}
