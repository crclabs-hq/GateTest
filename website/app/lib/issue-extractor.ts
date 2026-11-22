/**
 * Shared issue-extraction helpers for the customer scan-status page and the
 * admin Command Center.
 *
 * The extractor turns a raw module finding string (`details[]` entry) into a
 * structured `{ file, issue, line?, module }` shape that the auto-fixer at
 * `/api/scan/fix` can act on.
 *
 * Why this lives here (not inlined per-page):
 *   - Two surfaces parsed findings the same way and drifted apart.
 *   - The original regexes silently dropped 39% of findings because they:
 *       1. Required an extension on the filename (so `Dockerfile` failed).
 *       2. Anchored on the first character (so a leading `error: ` /
 *          `warning: ` prefix from the infra/security modules broke them).
 *       3. Had no path through for `package.json scripts.postinstall:` style
 *          findings where the filename is followed by a sub-key before the
 *          first `:`.
 *   - The filter `.filter((i) => i.file)` then quietly threw the unparseable
 *     ones on the floor instead of surfacing them to the customer.
 *
 * This helper:
 *   - Strips a leading severity prefix.
 *   - Recognises a curated allowlist of conventional extensionless filenames
 *     that scan-modules emit (`Dockerfile`, `Makefile`, `package.json`, etc.).
 *   - Splits on the first `:` after a recognised filename so sub-keys like
 *     `scripts.postinstall` stay attached to the issue text rather than being
 *     mistaken for the file boundary.
 *   - Returns BOTH the parsed issues AND the unparseable raw findings so the
 *     UI can honestly show "X issues need manual review" instead of dropping
 *     them on the floor.
 *
 * The helper is pure (no DOM, no React) so it tests cleanly under
 * `node:test`.
 */

export interface FixableIssue {
  file: string;
  issue: string;
  module: string;
  line?: number;
}

export interface UnparseableIssue {
  detail: string;
  module: string;
}

export interface ExtractionResult {
  fixable: FixableIssue[];
  unparseable: UnparseableIssue[];
  /** Info-severity findings: notes, not defects. Neither fixable nor "manual review"; counted so nothing vanishes. */
  informational: number;
}

/** What the engine serialiser (cli-engine-runner.js `structuredFindingOf`) carries beside `details`. */
export interface StructuredFinding {
  rule?: string;
  severity?: string;
  message?: string;
  file?: string | null;
  line?: number | null;
}

export interface ModuleLike {
  name: string;
  status?: string;
  details?: string[];
  /** Present on rows stored after the serialiser began carrying it; older rows fall back to `details`. */
  findings?: StructuredFinding[];
}

/**
 * Conventional filenames that scan-modules emit findings against without an
 * extension, OR with a non-`.ext` shape that the original regexes wouldn't
 * recognise. Built by inspecting `website/app/lib/scan-modules/` —
 * iac.ts emits `Dockerfile:N`, supply-chain.ts emits `package.json scripts.X:`,
 * security-data.ts and infra.ts both reference `.env`/`.env.example`, etc.
 *
 * Match is case-insensitive on the basename for `Dockerfile`/`Makefile` style
 * names, exact for the dotfile family.
 */
const EXTENSIONLESS_FILENAMES = [
  // Container / infra
  "Dockerfile",
  "Containerfile",
  "Makefile",
  "Procfile",
  "Vagrantfile",
  "Brewfile",
  "Justfile",
  "Rakefile",
  "Gemfile",
  "Berksfile",
  "Pipfile",
  "Caddyfile",
  // Common dotfiles surfaced by infra / config scans
  ".gitignore",
  ".dockerignore",
  ".eslintrc",
  ".prettierrc",
  ".babelrc",
  ".npmrc",
  ".nvmrc",
  ".editorconfig",
  ".env",
  ".env.example",
  ".env.sample",
  ".env.local",
  ".env.production",
  ".env.development",
  ".env.test",
  // License / readme family (no extension)
  "LICENSE",
  "LICENCE",
  "COPYING",
  "NOTICE",
  "README",
  "CHANGELOG",
  "CONTRIBUTING",
  "AUTHORS",
];

/**
 * Returns true if `name` is a conventional extensionless filename emitted by
 * the scan modules. Case-insensitive for the Dockerfile/Makefile family,
 * permits `Dockerfile.dev`, `Dockerfile.prod`, etc. via the `.` suffix rule.
 */
function isKnownExtensionlessFilename(name: string): boolean {
  for (const known of EXTENSIONLESS_FILENAMES) {
    if (name === known) return true;
    // Case-insensitive for the file-style ones (`Dockerfile`, `Makefile`).
    if (!known.startsWith(".") && name.toLowerCase() === known.toLowerCase()) {
      return true;
    }
    // `Dockerfile.dev`, `.env.staging`, etc.
    if (name.startsWith(known + ".")) return true;
    if (
      !known.startsWith(".") &&
      name.toLowerCase().startsWith(known.toLowerCase() + ".")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strip a leading severity prefix that infra.ts and friends prepend
 * (`error: `, `warning: `, `info: `). Case-insensitive, optional whitespace.
 */
function stripSeverityPrefix(detail: string): string {
  return detail.replace(/^(?:error|warning|info)\s*:\s*/i, "");
}

/**
 * Try to extract a leading filename from `text`. Returns the matched filename
 * and the remainder after the first `:` (or `—`/` - `) separator, or `null`
 * if no recognisable file is present.
 *
 * Recognises in order:
 *   1. Extensionless conventional filename (Dockerfile, package.json sub-key
 *      shape, etc.).
 *   2. Path with extension (the original `[\w./\-@+]+?\.[\w]{1,8}` shape,
 *      anchored after severity-strip).
 */
function matchLeadingFile(
  text: string
): { file: string; line?: number; rest: string } | null {
  // Pattern A: extensionless filename — `Dockerfile`, `Makefile`,
  // `package.json scripts.postinstall:`, `.env.example`, etc.
  // Match a candidate token first and then verify against the allowlist OR
  // against the with-extension shape.
  //
  // We accept these head shapes:
  //   <token>:<line>: <rest>            (e.g. Dockerfile:15: ...)
  //   <token>:<line> <rest>             (e.g. Dockerfile:15 ...)
  //   <token>: <rest>                   (e.g. Dockerfile: ...)
  //   <token> <subkey>: <rest>          (e.g. package.json scripts.postinstall: ...)
  //   <token>: <rest> with embedded `—`/`-` separator (legacy shape)
  //
  // The token character class allows path separators, dots, dashes, scopes:
  const TOKEN = /^([\w./@+\-\u0080-\uFFFF]+)/; // \u0080+: a non-ASCII file name (lib/unicode-日本.js) is a file name
  const m = TOKEN.exec(text);
  if (!m) return null;
  const candidate = m[1];

  // Has an extension? (.ts, .json, .yaml, etc.) — original behaviour.
  const hasExtension = /\.[\w]{1,8}$/.test(candidate);
  // Or a known extensionless name?
  const isKnown = isKnownExtensionlessFilename(candidate);
  if (!hasExtension && !isKnown) return null;

  // Now consume the trailing structure.
  const after = text.slice(candidate.length);

  // a) `:NN: rest`  or  `:NN  rest`
  const lineMatch = /^:(\d+)(?::\d+)?(?:\s*[-—:]\s*|\s+)(.+)$/.exec(after);
  if (lineMatch) {
    return { file: candidate, line: Number(lineMatch[1]), rest: lineMatch[2] };
  }

  // b) ` subkey.path: rest`  (e.g. "package.json scripts.postinstall: ...")
  //    The "subkey" piece is consumed back into `rest` so the customer keeps
  //    the context that says WHICH field in package.json broke.
  const subkeyMatch = /^\s+([\w.\-]+)\s*:\s*(.+)$/.exec(after);
  if (subkeyMatch && (hasExtension || isKnown)) {
    return { file: candidate, rest: `${subkeyMatch[1]}: ${subkeyMatch[2]}` };
  }

  // c) `: rest`  or  ` — rest`  or  ` - rest`
  const colonOnly = /^\s*[:—-]\s*(.+)$/.exec(after);
  if (colonOnly) {
    return { file: candidate, rest: colonOnly[1] };
  }

  return null;
}

/** `[error] <check name>`: the line shape the engine serialiser (cli-engine-runner.js) has stored for every hosted row. */
const BRACKETED = /^\[(error|warning|info)\]\s+([\s\S]*)$/i;

/** A repository-relative path a fix may be applied to: no absolute path, drive, `~`, URL, backslash, `..` segment, control character, surrounding space or trailing `:`. */
export function isRepoRelativePath(file: string): boolean {
  if (!file || file.length > 400 || file !== file.trim() || file.endsWith(":")) return false;
  if (/[\u0000-\u001f\\]/.test(file) || file.includes("://")) return false;
  if (file.startsWith("/") || file.startsWith("~") || /^[A-Za-z]:/.test(file)) return false;
  return !file.split("/").includes("..");
}

/**
 * Old stored rows: `[sev] module:rule:file[:line][:more]`, where the module prefix and the rule hold
 * no file. The file is the first `:`-segment (after the module) that looks like a path with an extension or a
 * known extensionless name AND is followed by the end, or by a line number. Anything else (a rule that names a
 * symbol, a check with no file) is NOT located: never guessed, it stays manual review.
 */
function parseBracketedName(name: string, moduleName: string): FixableIssue | null {
  const segs = name.split(":");
  for (let i = 1; i < segs.length; i++) {
    const cand = segs[i].replace(/\\/g, "/").trim();
    const shaped = /^[\w./@+\- \u0080-\uFFFF]+$/.test(cand) && (/\.[A-Za-z0-9]{1,8}$/.test(cand) || isKnownExtensionlessFilename(cand.split("/").pop() || ""));
    if (!shaped || !isRepoRelativePath(cand)) continue;
    // `rule:lib/a:b.js` cannot be told from a path that holds a colon: the name alone does not say, so it is not guessed.
    if (i >= 2 && /^[^\s:]*\/[^\s:]*$/.test(segs[i - 1])) return null;
    const next = segs[i + 1];
    if (next !== undefined && !/^\d+$/.test(next)) continue;
    const rule = segs.slice(0, i).join(":");
    const line = next !== undefined ? Number(next) : undefined;
    return { file: cand, issue: rule, module: moduleName, ...(line ? { line } : {}) };
  }
  return null;
}

/**
 * Extract a single fixable issue from a raw detail string. Returns `null`
 * when the detail can't be parsed — caller is responsible for surfacing
 * unparseable entries to the UI rather than dropping them.
 */
export function parseDetail(
  detail: string,
  moduleName: string
): FixableIssue | null {
  const bracketed = BRACKETED.exec(detail.trim());
  // The bracketed shape is parsed by its own rule and nothing else: the looser heuristics below would read a
  // module label such as `dockerfile:` as a file name.
  if (bracketed) return parseBracketedName(bracketed[2], moduleName);
  const stripped = stripSeverityPrefix(detail).trim();
  const head = matchLeadingFile(stripped);
  if (head) {
    return {
      file: head.file,
      issue: head.rest,
      module: moduleName,
      ...(head.line !== undefined ? { line: head.line } : {}),
    };
  }

  // Fallback: "missing X.json" / "no Y.yml" / "needs Z.toml" — older modules
  // emit these as advisory text. Keep the original CREATE_FILE pathway so
  // the auto-fixer can still act on them.
  const missingMatch = stripped.match(
    /(?:missing|no|needs)\s+([.\w/\-]+\.(?:md|json|yml|yaml|toml|gitignore|env|example))/i
  );
  if (missingMatch) {
    const file =
      missingMatch[1].toLowerCase() === "gitignore"
        ? ".gitignore"
        : missingMatch[1];
    return { file, issue: `CREATE_FILE: ${detail}`, module: moduleName };
  }

  return null;
}

/**
 * Walk a list of failed modules and return both the parseable issues
 * (eligible for `/api/scan/fix`) and the unparseable findings that need
 * manual review.
 *
 * `failedOnly` defaults to `true` — callers that already pre-filter to
 * failed modules can pass `false` to extract from anything in the list.
 */
export function extractIssuesFromModules(
  modules: ModuleLike[],
  options: { failedOnly?: boolean } = {}
): ExtractionResult {
  const { failedOnly = true } = options;
  const fixable: FixableIssue[] = [];
  const unparseable: UnparseableIssue[] = [];
  let informational = 0;
  const seen = new Set<string>();

  const targets = failedOnly
    ? modules.filter((m) => m.status === "failed")
    : modules;

  for (const m of targets) {
    if (Array.isArray(m.findings)) {
      // Structured: the engine's own file, line and message. Exact, so no parsing and no guessing.
      for (const f of m.findings) {
        const message = typeof f?.message === "string" ? f.message : "";
        const sev = String(f?.severity || "").toLowerCase();
        if (sev === "info") {
          informational++;
        } else if (typeof f?.file === "string" && isRepoRelativePath(f.file) && message) {
          const line = Number.isSafeInteger(f.line) && (f.line as number) > 0 ? (f.line as number) : undefined;
          const key = `${m.name}\u0000${f.file}\u0000${line ?? ""}\u0000${message}`;
          if (seen.has(key)) continue;
          seen.add(key);
          fixable.push({ file: f.file, issue: message, module: m.name, ...(line ? { line } : {}) });
        } else {
          unparseable.push({ detail: `[${sev || "error"}] ${message || f?.rule || "(no message)"}`, module: m.name });
        }
      }
      continue;
    }
    for (const d of m.details || []) {
      const bracketed = BRACKETED.exec(String(d).trim());
      if (bracketed && bracketed[1].toLowerCase() === "info") {
        informational++;
        continue;
      }
      const parsed = parseDetail(d, m.name);
      if (parsed && parsed.file) {
        fixable.push(parsed);
      } else {
        unparseable.push({ detail: d, module: m.name });
      }
    }
  }

  return { fixable, unparseable, informational };
}
