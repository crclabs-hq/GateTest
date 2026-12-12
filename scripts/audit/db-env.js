'use strict';

/**
 * The auditor's database connection, least privilege (ADR-037). The audit unit
 * loads /etc/gatetest/audit.env, a root-made file nothing in the repo creates;
 * on a box where it was never made (or lost in a move) every database probe read
 * not_checked for days (measured 2026-12-12). When DATABASE_URL is not in the
 * environment the auditor reads that ONE name from the web unit's bootstrap env
 * file (reserved name, owned by the same OS user), and never any other line:
 * the rest of that file (master key, CRON_SECRET) is not loaded, not held and
 * not printed. The platform vault file (unit-env) stays inaccessible to the unit.
 */

const fs = require('fs');

const APP_ENV_FILE = '/opt/gatetest/website/.env.local';
const NAME = 'DATABASE_URL';

/** The value of NAME in dotenv text (last assignment wins, as in the web unit), or ''. */
function extractDatabaseUrl(text) {
  let value = '';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let v = m[1];
    const q = v[0];
    if ((q === '"' || q === "'") && v.length > 1 && v.endsWith(q)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    value = v;
  }
  return value;
}

/**
 * @returns {{url: string, source: 'env'|'app-env-file'|'none'}} never throws; the value is never logged.
 */
function resolveDatabaseUrl(env = process.env, readFile = fs.readFileSync) {
  if (env[NAME]) return { url: env[NAME], source: 'env' };
  try {
    const url = extractDatabaseUrl(readFile(env.GATETEST_AUDIT_APP_ENV_FILE || APP_ENV_FILE, 'utf8'));
    if (url) return { url, source: 'app-env-file' };
  } catch {
    // unreadable: the caller reports DB_UNCONFIGURED, never a quiet pass
  }
  return { url: '', source: 'none' };
}

module.exports = { APP_ENV_FILE, extractDatabaseUrl, resolveDatabaseUrl };
