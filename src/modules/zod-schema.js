/**
 * Zod Schema Presence — React components without runtime prop validation.
 *
 * In AI-generated codebases components often accept loose props with no
 * runtime validation. Adding Zod schemas provides:
 *   - Runtime validation at component boundaries.
 *   - Self-documenting prop shapes.
 *   - AI-generated props verified against the schema at runtime.
 *
 * Gate (KI #106, 2026-09-05): a file is judged when the manifest that
 * governs it — the workspace member containing it, or the root — declares
 * `zod` or `prop-types`. It used to be "zod in the ROOT package.json", which
 * skipped every monorepo whose members carry their own dependencies.
 *
 * This module flags React component files (.tsx) that:
 *   1. Export a function/const/class component (default or named, or listed in `export { A }`).
 *   2. Accept a props argument (not void/no-arg).
 *   3. Have no Zod schema import or schema variable present.
 *
 * "Schema present" means any of:
 *   - `import { z } from 'zod'` or `import * as z from 'zod'`
 *   - `z.object(`, `z.string(`, `z.infer`, `z.union(`
 *   - `PropTypes.` (React PropTypes as fallback)
 *   - A TypeScript interface/type for `Props` in the same file
 *     AND a runtime parse call (`schema.parse`, `schema.safeParse`)
 *
 * When ANTHROPIC_API_KEY is set and autoFix runs, Claude generates the
 * Zod schema for the component's props automatically.
 *
 * Suppression: `// zod-ok` anywhere in the file suppresses for that file.
 */

'use strict';

const fs   = require('fs');
const { honoured } = require('../core/inline-markers');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { makeAutoFix } = require('../core/ai-fix-engine');
const { listWorkspacePackages, manifestDeclares, nearestWorkspacePackage } = require('../core/workspaces');

// ─── patterns ─────────────────────────────────────────────────────────────

const ZOD_IMPORT_RE      = /import\s+(?:\*\s+as\s+z|\{[^}]*\bz\b[^}]*\})\s+from\s+['"]zod['"]/;
const ZOD_USAGE_RE       = /\bz\s*\.\s*(?:object|string|number|boolean|array|union|enum|literal|optional|nullable|infer|parse|safeParse|discriminatedUnion|record|tuple|function|lazy|any|unknown)\s*[([]/;
const PROPTYPES_RE       = /\bPropTypes\s*\./;
const PARSE_CALL_RE      = /\.\s*(?:parse|safeParse|parseAsync)\s*\(/;

// ---- Which exported components take props ----
//
// A component is a capitalised function / arrow / class the file EXPORTS: a
// default export, a named export (`export function Button`, `export const Card =`),
// or a name listed in `export { A, B as C }` / `export default A`. The ones that
// accept props are judged. This used to look at `export default` only, so a file
// of named-export components with zod installed reported "no components".
const EXPORT_DECL_RES = [
  /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\s*\*?|class)\s+([A-Z][A-Za-z0-9]*)/g,
  /\bexport\s+(?:default\s+)?(?:const|let)\s+([A-Z][A-Za-z0-9]*)\b/g,
  /\bexport\s+default\s+([A-Z][A-Za-z0-9]*)\s*;?\s*$/gm,
];
const EXPORT_LIST_RE = /\bexport\s*\{([^}]*)\}(?!\s*from)/g;

function exportedComponentNames(content) {
  const names = new Set();
  for (const re of EXPORT_DECL_RES) for (const m of content.matchAll(re)) names.add(m[1]);
  for (const m of content.matchAll(EXPORT_LIST_RE)) {
    for (const part of m[1].split(',')) {
      const local = part.trim().split(/\s+as\s+/)[0].trim();
      if (/^[A-Z][A-Za-z0-9]*$/.test(local)) names.add(local);
    }
  }
  return [...names];
}

/**
 * A component returns JSX, builds its element with `createElement`, or is typed as one;
 * `export function Helper(x: number) { return x + 1 }` is not.
 */
function rendersJsx(content, name) {
  const decl = new RegExp(String.raw`\b(?:function\s*\*?\s+|(?:const|let)\s+|class\s+)${name}\b`).exec(content);
  if (!decl) return false;
  const rest = content.slice(decl.index);
  const next = rest.slice(1).search(/\n(?:export\s|function\s|const\s|class\s)/);
  const region = next === -1 ? rest.slice(0, 8000) : rest.slice(0, Math.min(next + 1, 8000));
  return /(?:\breturn|=>|[(?:&|])\s*\(?\s*<\s*(?:[A-Za-z][\w.:-]*|>)/.test(region)
    || /\b(?:React\s*\.\s*)?createElement\s*\(/.test(region)
    || /\b(?:JSX\.Element|ReactElement|ReactNode|FC|FunctionComponent)\b/.test(region.slice(0, 300));
}

/** Does the component `name` declared in `content` accept props? Function, arrow, FC-typed or class form. */
function acceptsProps(content, name) {
  const fn = new RegExp(String.raw`\bfunction\s*\*?\s+${name}\s*(?:<[^>(]*>)?\s*\(([^)]*)\)`).exec(content);
  if (fn) return fn[1].trim() !== '';
  const arrow = new RegExp(String.raw`\b(?:const|let)\s+${name}\s*(?::\s*([^=]+?))?\s*=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*(?:<[^>(]*>)?\s*\(\s*)?(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::[^=]+?)?=>`).exec(content);
  if (arrow) return (arrow[2] !== undefined ? arrow[2].trim() !== '' : arrow[3] !== undefined) || /\bFC\s*<|FunctionComponent\s*</.test(arrow[1] || '');
  if (new RegExp(String.raw`\b(?:const|let)\s+${name}\s*:\s*(?:React\.)?(?:FC|FunctionComponent)\s*<`).test(content)) return true;
  return new RegExp(String.raw`\bclass\s+${name}\s+extends\s+(?:React\.)?(?:Pure)?Component\s*<`).test(content);
}

// main's component shape (a default or FC-typed export, and a function taking `({` or `props: Type`), kept as a second
// way in: the rule never judges fewer files than main did (review 34ddfe45, F3).
const LEGACY_EXPORT_RE = /export\s+default\s+(?:(?:async\s+)?function|class)\s+([A-Z][a-zA-Z0-9]*)/;
const LEGACY_CONST_RE  = /export\s+(?:default\s+)?(?:const|let)\s+([A-Z][a-zA-Z0-9]*)\s*(?::\s*(?:React\.)?FC|=\s*(?:\([^)]*\)\s*=>|\([^)]*\):\s*(?:React\.)?(?:JSX\.Element|ReactElement|ReactNode)))/;
const LEGACY_PROPS_RE  = /(?:function\s+[A-Z][a-zA-Z0-9]*|=\s*(?:async\s*)?\(|=>\s*\{)\s*\(\s*\{/;
const LEGACY_TYPED_RE  = /(?:function|const)\s+[A-Z][a-zA-Z0-9]*\s*(?::\s*(?:React\.)?FC\s*<|=\s*\(\s*props\s*:\s*[A-Z])/;
const legacyComponent = (content) => (LEGACY_EXPORT_RE.test(content) || LEGACY_CONST_RE.test(content))
  && (LEGACY_PROPS_RE.test(content) || LEGACY_TYPED_RE.test(content));

// ─── module ────────────────────────────────────────────────────────────────


/**
 * Is `name` a whole path SEGMENT of `rel`? `rel.includes('node_modules')`
 * is a substring test — it also matches a directory merely CONTAINING the
 * word. Same mistake as `.includes('.git')` matching `.github`.
 */
function hasSegment(rel, name) {
  return typeof rel === 'string' && rel.split(/[\\/]+/).includes(name);
}

// ─── which manifest governs a file ─────────────────────────────────────────
//
// KI #106: the gate used to be "zod in the ROOT package.json". In a
// workspace the dependency lives in the member's manifest (trpc:
// `packages/*`, `www`; prisma: `packages/**`), so every component in a
// monorepo whose root did not happen to list zod was never read. The
// decision is now per file: the manifest that governs it — the workspace
// member containing it, else the root — must declare a validation
// library the rule accepts. Root deps are hoisted in npm/yarn workspaces,
// so a root declaration still covers every member (the pre-fix behaviour
// is a strict subset of this one).

/** The rule accepts a Zod schema OR PropTypes as validation, so either one opens it. */
const VALIDATION_LIBS = new Set(['zod', 'prop-types']);

class ZodSchemaPresence extends BaseModule {
  constructor() {
    super('zodSchemaPresence', 'Zod Schema Presence — flags React components without runtime prop validation');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;

    // Which manifests declare a validation library the rule accepts?
    const rootHasLib = manifestDeclares(projectRoot, VALIDATION_LIBS);
    const members    = listWorkspacePackages(projectRoot);
    const memberHasLib = new Map(members.map((m) => [m.rel, manifestDeclares(m.dir, VALIDATION_LIBS)]));

    if (!rootHasLib && ![...memberHasLib.values()].some(Boolean)) {
      result.addCheck('zod-schema:not-installed', true, {
        severity: 'info',
        notApplicable: true,
        message: 'Zod is not installed (root or any workspace member) — schema presence check skipped. Consider adding zod for runtime prop validation.',
      });
      return;
    }

    const files = this._collectFiles(projectRoot, ['.tsx', '.jsx']);
    let checked = 0;
    let missing  = 0;

    for (const file of files) {
      const rel = repoRelative(projectRoot, file);

      // Skip test files, stories, pages (they often don't export reusable components)
      if (
        this._isTestPath(rel) ||
        rel.endsWith('/page.tsx') || rel.endsWith('/layout.tsx') ||
        rel.endsWith('/loading.tsx') || rel.endsWith('/error.tsx') ||
        hasSegment(rel, 'node_modules') || hasSegment(rel, '.next')
      ) continue;

      // The manifest governing this file must declare the library: the
      // member containing it, or the root (hoisted).
      const member = nearestWorkspacePackage(members, rel.split(path.sep).join('/'));
      if (!rootHasLib && !(member && memberHasLib.get(member.rel))) continue;

      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }

      if (honoured('zod-ok', content.includes('// zod-ok'))) continue;

      // Must export a component that accepts props (not a no-arg component)
      const judged = exportedComponentNames(content).some((name) => acceptsProps(content, name) && rendersJsx(content, name));
      if (!judged && !legacyComponent(content)) continue;

      checked++;

      // Check for schema presence
      const hasZod       = ZOD_IMPORT_RE.test(content) && ZOD_USAGE_RE.test(content);
      const hasPropTypes = PROPTYPES_RE.test(content);
      const hasParsing   = PARSE_CALL_RE.test(content);

      if (hasZod || hasPropTypes || hasParsing) continue;

      missing++;
      result.addCheck(`zod-schema:missing:${rel}`, false, {
        severity: 'warning',
        message: `Component in \`${rel}\` accepts props but has no Zod schema or PropTypes validation`,
        file: rel,
        fix: `Import zod (\`import { z } from 'zod'\`) and define a \`PropsSchema = z.object({ ... })\` for this component's props. Parse incoming props with \`PropsSchema.parse(props)\`.`,
        autoFix: makeAutoFix(
          file,
          'zod-schema:missing',
          `React component accepts props but has no Zod schema`,
          undefined,
          `Add a Zod schema: import { z } from 'zod'; then define const PropsSchema = z.object({...}) and use it to validate props`
        ),
      });
    }

    if (missing === 0 && checked > 0) {
      result.addCheck('zod-schema:all-validated', true, {
        severity: 'info',
        message: `All ${checked} props-accepting component(s) have schema validation`,
      });
    } else if (checked === 0) {
      // Nothing applicable was read: that is "not checked", never a pass.
      this._notChecked(result, `no props-accepting exported React component found in ${files.length} .tsx/.jsx file(s) — the schema-presence rule had nothing to judge`);
    }
  }
}

module.exports = ZodSchemaPresence;
