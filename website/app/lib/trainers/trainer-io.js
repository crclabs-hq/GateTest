'use strict';
/** Shared I/O and markdown formatting helpers for nightly flywheel trainers. */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Write a trainer's latest JSON snapshot to ~/.gatetest/trainers/<filename>. */
function writeLatestTrainerJson(filename, reportOrJson) {
  const outDir = path.join(os.homedir(), '.gatetest', 'trainers');
  const payload = typeof reportOrJson === 'string' ? reportOrJson : JSON.stringify(reportOrJson, null, 2);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, filename), payload);
    return true;
  } catch { /* error-ok — latest-report file is a convenience copy; the report is already returned */ }
  return false;
}

/** Escape pipe characters for markdown table cells. */
function mdCell(value) {
  return String(value || '').replace(/\|/g, '\\|');
}

/** Format a markdown table from headers and row cell arrays. */
function mdTable(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((cells) => `| ${cells.join(' | ')} |`),
  ];
}

/** Escape regex metacharacters in a literal string. */
function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { writeLatestTrainerJson, mdCell, mdTable, escapeRegex };
