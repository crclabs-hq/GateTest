'use strict';

/**
 * Run dynamic or multi-statement SQL through the Neon driver.
 *
 * `sql.unsafe(text)` is NOT an executor: it builds a raw fragment to embed in
 * a tagged template, and awaiting it sends nothing (the audit log's table was
 * never created because of it). The executor for dynamic text is
 * `sql.query(text, params)`, which takes ONE statement (the extended protocol
 * refuses several), so a schema script is split and run in order. The scripts
 * passed here are static DDL with no `;` inside a literal.
 */

function splitStatements(script) {
  return String(script).split(';').map((s) => s.trim()).filter(Boolean);
}

async function runStatements(sql, script) {
  for (const statement of splitStatements(script)) {
    await sql.query(statement);
  }
}

module.exports = { splitStatements, runStatements };
