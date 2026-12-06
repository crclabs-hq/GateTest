#!/usr/bin/env node
'use strict';

// ============================================================================
// Off-GitHub inventory check — docs/ops/off-github.md against the workflow tree
// ============================================================================
// Why (2026-10-16): the inventory written on 2026-10-11 named 20 of the 28
// files in .github/workflows/. action-dogfood, ai-ci-fixer, ai-ci-fixer-remote,
// holden-mercer-gate, holden-mercer-task, reliability-corpus and work-claims
// had no row at all — reliability-corpus is the false-positive gate, and
// nothing said it had not moved. A hand-kept list drifts the day a workflow is
// added, so the list is checked against the directory it describes.
//
// One definition: the doc's "Workflow inventory" table is the inventory; this
// file only reads it. tests/off-github-inventory.test.js runs it on the real
// tree and on control documents.
//
// CLI: `node scripts/ops/off-github-inventory.js` prints every problem and
// exits 1, or prints the row count and exits 0.
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const { workflowDir } = require('./workflow-dir');

const DOC_PATH = 'docs/ops/off-github.md';
const GITHUB_DIR = '.github/workflows';
const GLUECRON_DIR = workflowDir(); // retired-ok: existing constant name

const INVENTORY_HEADING = /^##\s+Workflow inventory\s*$/;
const CAPABILITY_HEADING = /^##\s+Gluecron capabilities still missing\s*$/;
const TALLRIG_HEADING = /^##\s+Tallrig\b/;
// A repo file cited with a line, in backticks: `website/app/lib/db.ts:9`.
const FILE_REF = /`([A-Za-z0-9_.\-[\]/]+\.[A-Za-z]+):(\d+)`/g;

/**
 * The only statuses a row may carry. Each one says what happens next, so a
 * reader never has to guess whether "not ported" means "cannot" or "nobody
 * did it yet".
 */
const STATUSES = Object.freeze({
  moved: 'runs on Gluecron from the named .gluecron/workflows file',
  portable: 'every Gluecron capability it needs exists; the port is not written',
  blocked: 'needs a Gluecron capability from the capability table',
  stays: 'stays on GitHub by design (a GitHub product or distribution channel)',
  retire: 'no longer needed; delete with Craig\'s OK',
  native: 'born on Gluecron from the named .gluecron/workflows file; there is no GitHub file and never was',
});

const CAPABILITY_ID = /\bG-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g;
const WORKFLOW_FILE = /^[A-Za-z0-9._-]+\.ya?ml$/;

/** @param {string} cell */
function unwrap(cell) {
  return cell.trim().replace(/^`(.*)`$/, '$1').trim();
}

/**
 * Split one markdown table line into trimmed cells. Escaped pipes (`\|`) stay
 * inside their cell.
 * @param {string} line
 * @returns {string[] | null}
 */
function tableCells(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const inner = trimmed.slice(1, -1);
  return inner.split(/(?<!\\)\|/).map((c) => c.trim());
}

/** @param {string[]} cells */
function isDivider(cells) {
  return cells.every((c) => /^:?-{3,}:?$/.test(c));
}

/**
 * The body rows of the first table after `heading`, each with its 1-based
 * line number. Returns null when the heading is absent.
 * @param {string[]} lines
 * @param {RegExp} heading
 * @returns {{ cells: string[], line: number }[] | null}
 */
function tableAfter(lines, heading) {
  const start = lines.findIndex((l) => heading.test(l));
  if (start === -1) return null;
  const rows = [];
  let seenHeader = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break;
    const cells = tableCells(lines[i]);
    if (!cells) {
      if (seenHeader && rows.length > 0) break;
      continue;
    }
    if (!seenHeader) { seenHeader = true; continue; }
    if (isDivider(cells)) continue;
    rows.push({ cells, line: i + 1 });
  }
  return rows;
}

/**
 * @typedef {{ workflow: string, status: string, gluecron: string | null,
 *   needs: string[], line: number }} InventoryRow
 */

/**
 * Rows of the "Workflow inventory" table: GitHub workflow | Status |
 * Gluecron file | Needs | What it does and what is left.
 * @param {string} markdown
 * @returns {InventoryRow[] | null}
 */
function parseInventory(markdown) {
  const rows = tableAfter(markdown.split(/\r?\n/), INVENTORY_HEADING);
  if (!rows) return null;
  return rows.map(({ cells, line }) => {
    const gluecron = unwrap(cells[2] || '');
    return {
      workflow: unwrap(cells[0] || ''),
      status: unwrap(cells[1] || '').replace(/\*/g, '').toLowerCase(),
      gluecron: gluecron && gluecron !== '—' && gluecron !== '-' ? gluecron : null,
      needs: (cells[3] || '').match(CAPABILITY_ID) || [],
      line,
    };
  });
}

/**
 * Capability ids defined in the "Gluecron capabilities still missing" table
 * (first column, e.g. `G-DOCKER`).
 * @param {string} markdown
 * @returns {string[] | null}
 */
function parseCapabilities(markdown) {
  const rows = tableAfter(markdown.split(/\r?\n/), CAPABILITY_HEADING);
  if (!rows) return null;
  return rows.flatMap(({ cells }) => (cells[0] || '').match(CAPABILITY_ID) || []);
}

/**
 * `file:line` references in the Tallrig section, each with the doc line it
 * sits on. Null when the section is absent.
 * @param {string} markdown
 * @returns {{ file: string, line: number, docLine: number }[] | null}
 */
function tallrigFileRefs(markdown) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => TALLRIG_HEADING.test(l));
  if (start === -1) return null;
  const refs = [];
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i += 1) {
    for (const m of lines[i].matchAll(FILE_REF)) {
      refs.push({ file: m[1], line: Number(m[2]), docLine: i + 1 });
    }
  }
  return refs;
}

/**
 * A Tallrig citation is stale when its file is gone or shorter than the line
 * it names. `lineCountOf` returns null for a missing file.
 * @param {string} markdown
 * @param {(file: string) => number | null} lineCountOf
 * @returns {string[]}
 */
function tallrigProblems(markdown, lineCountOf) {
  const refs = tallrigFileRefs(markdown);
  if (!refs) return [`${DOC_PATH} has no "## Tallrig" section`];
  if (refs.length === 0) return [`${DOC_PATH} "Tallrig" section cites no file:line`];
  const out = [];
  for (const ref of refs) {
    const count = lineCountOf(ref.file);
    if (count === null) out.push(`${DOC_PATH}:${ref.docLine}: cites ${ref.file}, which does not exist`);
    else if (ref.line > count) out.push(`${DOC_PATH}:${ref.docLine}: cites ${ref.file}:${ref.line}, but the file has ${count} lines`);
  }
  return out;
}

/**
 * Row-level problems: an unknown status, a moved row without its file, a
 * blocked row without a named capability, an id the capability table lacks.
 * @param {InventoryRow} row
 * @param {Set<string>} wfSet
 * @param {Set<string>} capabilities
 * @param {string} wfDir
 * @returns {string[]}
 */
function rowProblems(row, wfSet, capabilities, wfDir) {
  const at = `${DOC_PATH}:${row.line} (${row.workflow})`;
  const out = [];
  if (!Object.hasOwn(STATUSES, row.status)) {
    out.push(`${at}: status "${row.status}" is not one of ${Object.keys(STATUSES).join(', ')}`);
  }
  if (row.status === 'moved' || row.status === 'native') {
    const base = row.gluecron ? path.posix.basename(row.gluecron) : '';
    if (!base) out.push(`${at}: status ${row.status} but the Gluecron file column is empty`);
    else if (!wfSet.has(base)) out.push(`${at}: names ${wfDir}/${base}, which does not exist`);
    // A native row IS the Gluecron file's row: its first cell must be that
    // file's own name, or the row describes nothing on disk.
    else if (row.status === 'native' && base !== row.workflow) out.push(`${at}: status native but the first cell is not the Gluecron file's own name (${base})`);
  }
  if (row.status === 'blocked' && row.needs.length === 0) {
    out.push(`${at}: status blocked but no Gluecron capability (G-…) is named`);
  }
  for (const id of row.needs) {
    if (!capabilities.has(id)) out.push(`${at}: ${id} is not defined in the capability table`);
  }
  return out;
}

/**
 * Every problem with the inventory, as one human-readable line each. An empty
 * array is the only passing answer; a missing table is a problem, never a pass.
 * `lineCountOf` (file → line count, null when missing) turns on the Tallrig
 * citation check; the repo check always passes it.
 * @param {{ markdown: string, githubWorkflows: string[], gluecronWorkflows: string[],
 *   lineCountOf?: (file: string) => number | null, wfDir?: string }} input
 * @returns {string[]}
 */
function checkInventory(input) {
  const { markdown, lineCountOf, wfDir = GLUECRON_DIR } = input; // retired-ok: existing default dir constant
  const tallrig = lineCountOf ? tallrigProblems(markdown, lineCountOf) : [];
  return [...inventoryProblems(input, wfDir), ...tallrig];
}

/**
 * @param {{ markdown: string, githubWorkflows: string[], gluecronWorkflows: string[] }} input
 * @param {string} wfDir
 * @returns {string[]}
 */
function inventoryProblems({ markdown, githubWorkflows, gluecronWorkflows }, wfDir) { // retired-ok: existing checkInventory option key
  const rows = parseInventory(markdown);
  const capabilityList = parseCapabilities(markdown);
  if (!rows) return [`${DOC_PATH} has no "## Workflow inventory" section`];
  if (rows.length === 0) return [`${DOC_PATH} "Workflow inventory" has no rows`];
  if (!capabilityList) return [`${DOC_PATH} has no "## Gluecron capabilities still missing" section`];

  const problems = [];
  const capabilities = new Set(capabilityList);
  const wfSet = new Set(gluecronWorkflows); // retired-ok: existing checkInventory option key
  const seen = new Map();
  for (const row of rows) {
    if (!WORKFLOW_FILE.test(row.workflow)) {
      problems.push(`${DOC_PATH}:${row.line}: first cell "${row.workflow}" is not a workflow file name`);
      continue;
    }
    if (seen.has(row.workflow)) problems.push(`${DOC_PATH}:${row.line}: ${row.workflow} has a second row (first at line ${seen.get(row.workflow)})`);
    seen.set(row.workflow, row.line);
    problems.push(...rowProblems(row, wfSet, capabilities, wfDir));
  }
  for (const wf of githubWorkflows) {
    if (!seen.has(wf)) problems.push(`${GITHUB_DIR}/${wf} has no row in ${DOC_PATH} "Workflow inventory" — add one: moved, portable, blocked (name the G- capability), stays or retire`);
  }
  // A "native" row is a workflow born on Gluecron: its first cell is the
  // Gluecron file's own name and there is no GitHub file to look for. Every
  // other status describes a GitHub file, which must exist.
  const onDisk = new Set(githubWorkflows);
  const nativeRows = new Set(rows.filter((r) => r.status === 'native').map((r) => r.workflow));
  for (const [wf, line] of seen) {
    if (nativeRows.has(wf)) {
      if (onDisk.has(wf)) problems.push(`${DOC_PATH}:${line}: ${wf} is marked native but ${GITHUB_DIR}/${wf} exists — it has a GitHub file, so it is moved, portable, blocked, stays or retire`);
      continue;
    }
    if (!onDisk.has(wf)) problems.push(`${DOC_PATH}:${line}: row for ${wf}, which is not in ${GITHUB_DIR} — delete the row or restore the file`);
  }
  const named = new Set(rows.filter((r) => r.gluecron).map((r) => path.posix.basename(r.gluecron)));
  for (const wf of gluecronWorkflows) {
    if (!named.has(wf)) problems.push(`${wfDir}/${wf} is named by no inventory row`);
  }
  const used = new Set(rows.flatMap((r) => r.needs));
  for (const id of capabilities) {
    if (!used.has(id)) problems.push(`${DOC_PATH}: capability ${id} is named by no inventory row — remove it or name the row it blocks`);
  }
  return problems;
}

/**
 * Workflow file names in a directory, sorted; a missing directory is empty.
 * @param {string} dir
 * @returns {string[]}
 */
function listWorkflows(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  return names.filter((n) => WORKFLOW_FILE.test(n)).sort();
}

/**
 * Line count of a repo file, or null when it does not exist. Only paths that
 * stay inside `root` are read.
 * @param {string} root
 * @returns {(file: string) => number | null}
 */
function repoLineCounter(root) {
  const base = path.resolve(root);
  return (file) => {
    const abs = path.resolve(base, file);
    if (abs !== base && !abs.startsWith(base + path.sep)) return null;
    try {
      const text = fs.readFileSync(abs, 'utf8');
      return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EISDIR')) return null;
      throw err;
    }
  };
}

/** @param {string} root */
function checkRepo(root) {
  const wfDir = workflowDir(root);
  return checkInventory({
    markdown: fs.readFileSync(path.join(root, DOC_PATH), 'utf8'),
    githubWorkflows: listWorkflows(path.join(root, GITHUB_DIR)),
    gluecronWorkflows: listWorkflows(path.join(root, wfDir)), // retired-ok: existing checkInventory option key
    wfDir,
    lineCountOf: repoLineCounter(root),
  });
}

module.exports = {
  STATUSES,
  DOC_PATH,
  parseInventory,
  parseCapabilities,
  tallrigFileRefs,
  checkInventory,
  listWorkflows,
  checkRepo,
};

if (require.main === module) {
  const root = path.resolve(__dirname, '..', '..');
  const problems = checkRepo(root);
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    const rows = parseInventory(fs.readFileSync(path.join(root, DOC_PATH), 'utf8')) || [];
    process.stdout.write(`off-github inventory: ${rows.length} rows, every workflow accounted for\n`);
  }
}
