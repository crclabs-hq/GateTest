'use strict';
/** Shared I/O and markdown formatting helpers for nightly flywheel trainers. */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Atomically write a trainer's latest JSON snapshot to ~/.gatetest/trainers/<filename>. */
function writeLatestTrainerJson(filename, reportOrJson, outDir = path.join(os.homedir(), '.gatetest', 'trainers')) {
  const target = path.join(outDir, filename);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload = typeof reportOrJson === 'string' ? reportOrJson : JSON.stringify(reportOrJson, null, 2);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, target);
    return true;
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (cleanupErr) { /* error-ok — best-effort cleanup after write failure */ void cleanupErr; }
    void err; /* error-ok — latest-report file is a convenience copy; the report is already returned */
    return false;
  }
}

/** Escape newlines and pipe characters for GFM table cells while preserving numeric 0. */
function mdCell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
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
