export interface FormattableFinding {
  severity?: string | null;
  module?: string | null;
  file?: string | null;
  line?: number | null;
  message?: string | null;
}

export interface FormatFindingsOptions {
  findings: ReadonlyArray<FormattableFinding | null | undefined> | null | undefined;
  totalCount?: number | null;
  repoUrl?: string | null;
  title?: string | null;
}

export interface TranscriptLogEntry<TType extends string = string> {
  type: TType;
  message?: string | null;
}

export interface FormatScanTranscriptOptions<TType extends string = string> {
  logs: ReadonlyArray<TranscriptLogEntry<TType> | null | undefined> | null | undefined;
  command?: string | null;
  prefixFor?: (type: TType) => string;
}

export function formatFindingsAsMarkdown(opts?: FormatFindingsOptions | null): string;
export function formatFindingAsLine(finding?: FormattableFinding | null): string;
export function formatScanTranscript<TType extends string = string>(
  opts?: FormatScanTranscriptOptions<TType> | null,
): string;
export function defaultPrefixFor(type: string): string;
