export type HandoffFormat =
  | "claude-code"
  | "cursor"
  | "cline-aider"
  | "github-issue"
  | "json"
  | "markdown";
export type HandoffSeverity = "error" | "warning" | "info";
export interface HandoffModuleInput { name: string; status?: string; details?: readonly string[]; }
export interface HandoffFinding {
  id: string;
  module: string;
  severity: HandoffSeverity;
  file: string | null;
  line: number | null;
  message: string;
  raw: string;
}
export interface HandoffCounts { total: number; error: number; warning: number; info: number; }
export interface HandoffFilterOptions { severity?: HandoffSeverity | "all"; module?: string; query?: string; }
export interface HandoffFormatOptions { repoUrl?: string; tier?: string; }
export interface HandoffResult { content: string; filename: string; mimeType: "application/json" | "text/markdown"; }

export const SUPPORTED_FORMATS: readonly HandoffFormat[];
export const FORMAT_LABELS: Readonly<Record<HandoffFormat, string>>;
export const FORMAT_FILENAMES: Readonly<Record<HandoffFormat, string>>;

export function buildFindings(modules?: readonly HandoffModuleInput[] | null): HandoffFinding[];
export function parseFinding(raw: unknown, moduleName: string, index: number): HandoffFinding;
export function classifySeverity(raw: string): HandoffSeverity;
export function groupByFile(findings: readonly HandoffFinding[]): Array<[string, HandoffFinding[]]>;
export function counts(findings: readonly HandoffFinding[]): HandoffCounts;
export function filterFindings(findings: readonly HandoffFinding[], opts?: HandoffFilterOptions): HandoffFinding[];
export function formatForClaudeCode(findings: readonly HandoffFinding[], opts?: HandoffFormatOptions): string;
export function formatForCursor(findings: readonly HandoffFinding[], opts?: HandoffFormatOptions): string;
export function formatForClineAider(findings: readonly HandoffFinding[], opts?: HandoffFormatOptions): string;
export function formatForGitHubIssue(findings: readonly HandoffFinding[], opts?: HandoffFormatOptions): string;
export function formatAsJson(findings: readonly HandoffFinding[], opts?: HandoffFormatOptions): string;
export function formatAsMarkdown(findings: readonly HandoffFinding[], opts?: HandoffFormatOptions): string;
export function formatHandoff(
  format: HandoffFormat,
  findings?: readonly HandoffFinding[] | null,
  opts?: HandoffFormatOptions,
): HandoffResult;
