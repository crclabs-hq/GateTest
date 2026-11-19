// Turns a scan result's module detail lines into findings (file, line,
// message, a heuristic severity). One definition: FindingsPanel and
// ForensicFindingsTable both read it. No imports, so a test can load it.

export interface ModuleResult {
  name: string;
  status: "passed" | "failed" | "skipped" | "pending" | "running";
  checks: number;
  issues: number;
  duration: number;
  details?: string[];
  skipped?: string;
}

export interface Finding {
  id: string;
  module: string;
  moduleLabel: string;
  severity: "error" | "warning" | "info";
  file: string | null;
  line: number | null;
  message: string;
  raw: string;
}

export const MODULE_LABELS: Record<string, string> = {
  syntax: "Syntax",
  lint: "Lint",
  secrets: "Secrets",
  codeQuality: "Code quality",
  security: "Security",
  accessibility: "Accessibility",
  seo: "SEO",
  links: "Links",
  compatibility: "Compatibility",
  dataIntegrity: "Data integrity",
  documentation: "Documentation",
  performance: "Performance",
  aiReview: "AI review",
  fakeFixDetector: "Fake-fix detector",
};

const WARNING_HINTS = /\b(warning|warn|should|consider|prefer|outdated|stale|deprecat|missing|unused|aging)\b/i;
const INFO_HINTS = /\b(summary|ok|note|scanned|info|library-ok)\b/i;
const ERROR_HINTS = /\b(error|fail|vulnerab|exploit|injection|unsafe|critical|leak|exposed|disabled|bypass|impossible|catastrophic|unbounded|never|race|toctou|secret|credential|password|api[_-]?key|token)\b/i;

export function classifySeverity(raw: string): Finding["severity"] {
  const lower = raw.toLowerCase();
  // Explicit prefix wins
  if (/^(error|err|critical|high)\b[:]/i.test(raw)) return "error";
  if (/^(warning|warn|medium)\b[:]/i.test(raw)) return "warning";
  if (/^(info|note|low|summary)\b[:]/i.test(raw)) return "info";
  if (ERROR_HINTS.test(lower)) return "error";
  if (WARNING_HINTS.test(lower)) return "warning";
  if (INFO_HINTS.test(lower)) return "info";
  return "warning";
}

function splitLocation(rest: string): { file: string | null; line: number | null; message: string } {
  // Match patterns like "path/to/file.ts:42" or "path/to/file.ts:42:7"
  const fileLine = rest.match(/^([A-Za-z0-9_./\-@+]+?\.[A-Za-z0-9]{1,8}):(\d+)(?::\d+)?(?:\s*[-—:]\s*|\s+)(.+)$/);
  if (fileLine) return { file: fileLine[1], line: Number(fileLine[2]), message: fileLine[3] };
  // Match "path/to/file.ts: message" (no line)
  const fileOnly = rest.match(/^([A-Za-z0-9_./\-@+]+?\.[A-Za-z0-9]{1,8})\s*[:—-]\s*(.+)$/);
  if (fileOnly) return { file: fileOnly[1], line: null, message: fileOnly[2] };
  return { file: null, line: null, message: rest };
}

function parseFinding(raw: string, moduleName: string, index: number): Finding {
  // Strip leading severity/tag prefixes like "error:" or "[warning]"
  const rest = raw.replace(/^(?:\[[^\]]+\]\s*|(?:error|warn(?:ing)?|info|note|summary)\s*:\s*)/i, "").trim();
  const { file, line, message } = splitLocation(rest);
  return {
    id: `${moduleName}-${index}`,
    module: moduleName,
    moduleLabel: MODULE_LABELS[moduleName] || moduleName,
    severity: classifySeverity(raw),
    file,
    line,
    message: message.trim(),
    raw,
  };
}

export function buildFindings(modules: ModuleResult[]): Finding[] {
  const out: Finding[] = [];
  for (const m of modules) {
    if (!m.details || m.details.length === 0) continue;
    m.details.forEach((d, idx) => {
      out.push(parseFinding(d, m.name, idx));
    });
  }
  return out;
}
