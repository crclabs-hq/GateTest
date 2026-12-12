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

/**
 * One value as the web unit sees it. The app runs under systemd with EnvironmentFile=
 * .env.local (infra/systemd/gatetest-web.service), and a variable already in the process
 * environment is never overridden by Next's dotenv, so systemd's reading is the app's:
 *   "..."  or  '...'   the quoted text; anything after the closing quote (a comment) is dropped;
 *                      inside double quotes \" and \\ unescape, so a # in a password is kept
 *   unquoted           the whole text; a # NOT preceded by whitespace is part of the value (a
 *                      password with # works unquoted, as in systemd), while whitespace then #
 *                      starts a trailing comment (a URL holds no whitespace).
 * Not implemented: systemd's backslash line continuation. A value split that way fails to connect, loudly.
 */
function parseValue(rest) {
  const q = rest[0];
  if (q === '"' || q === "'") {
    let out = '';
    for (let i = 1; i < rest.length; i++) {
      const c = rest[i];
      if (q === '"' && c === '\\' && (rest[i + 1] === '"' || rest[i + 1] === '\\')) { out += rest[++i]; continue; }
      if (c === q) return out;
      out += c;
    }
    return rest.slice(1).trim(); // unterminated: take the text, never a throw
  }
  return rest.replace(/\s+#.*$/, '').trim();
}

/** The value of NAME in dotenv text (last assignment wins, as in the web unit), or ''. */
function extractDatabaseUrl(text) {
  let value = '';
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  for (const raw of lines) {
    const m = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*)$/.exec(raw);
    if (m) value = parseValue(m[1].trim());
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
