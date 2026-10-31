'use strict';

/**
 * pg-rls-dump-role (#17804, redesigned after review against real PG16).
 *
 * What PostgreSQL does: `pg_dump` runs with `row_security = off` unless told
 * otherwise, and a role without BYPASSRLS (that is not a superuser or the
 * table owner) gets an ERROR on the first table with row-level security:
 * "query would be affected by row-level security policy". It does NOT dump an
 * empty table. So the production hazard is a backup script that IGNORES
 * pg_dump's exit status: no `set -e`, no `|| handler`, no `$?` test. The
 * failure is then invisible and the night's backup is missing.
 *
 * The rule fires only when ALL hold: the repo's SQL enables row-level
 * security; a non-schema-only `pg_dump` runs in a shell script; the role it
 * runs as is KNOWN to lack BYPASSRLS / superuser / (non-FORCE) ownership; and
 * the script does not check the exit status. A role it cannot resolve is NOT
 * CHECKED, never clean.
 *
 * Role precedence, as libpq applies it: a connection URI / conninfo argument
 * on the command wins; then `-U`/`--username`; then `PGUSER`; then the OS user
 * the script runs as (a systemd `User=` whose ExecStart names the script),
 * which only counts when the command names no URI. A URI whose user is not a
 * literal (`"$BACKUP_DATABASE_URL"`) is unresolved, not the unit's User=.
 */

const path = require('path');
const { isSuperuser, stripSqlComments, lineOf } = require('./pg-privileges');

const RLS_RE = /\b(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\b|\bCREATE\s+POLICY\b/i;
const FORCE_RLS_RE = /\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i;
const DUMP_RE = /(?:(?:^|[;&|(`]|\$\()\s*|^\s*ExecStart\s*=\s*-?\s*)(?:(?:if|elif|while|until|then|do)\s+)?(?:!\s*)?(?:(?:sudo|exec|env|time|nice|command)(?:\s+-\S+(?:\s+[\w.-]+)?)*\s+|[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?pg_dump(?:all)?\b/;
const SCHEMA_ONLY_RE = /(?:\s|^)(?:-s|--schema-only)(?:\s|=|$)/;
const ERREXIT_RE = /^\s*set\s+(?:-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/m;
const PIPEFAIL_RE = /^\s*set\s+(?:-[a-zA-Z]*\s+)*-o\s+pipefail\b|^\s*set\s+-[a-zA-Z]*o\s+pipefail\b/m;

/** A shell line with quoted text and trailing comments blanked (so `echo "pg_dump"` is prose). */
function maskShellLine(line) {
  const blanked = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => `${m[0]}${' '.repeat(m.length - 2)}${m[0]}`);
  return blanked.replace(/(^|\s)#.*$/, '$1');
}

/** First RLS statement across SQL texts: { file, line, force } or null. */
function findRls(sources) {
  for (const { rel, text } of sources) {
    const stripped = stripSqlComments(text);
    const m = RLS_RE.exec(stripped);
    if (m) return { file: rel, line: lineOf(stripped, m.index), force: sources.some((x) => FORCE_RLS_RE.test(stripSqlComments(x.text))) };
  }
  return null;
}

/** The role one pg_dump command runs as: { role, how } | { unresolved: reason }. */
function roleOfCommand(cmdRaw, fileText, unitUser) {
  const uri = /postgres(?:ql)?:\/\/([^:@/\s'"${}]*)[:@]/.exec(cmdRaw);
  if (uri && uri[1]) return { role: uri[1], how: 'the connection URI' };
  const opaque = /(?:\s|=)["']?\$\{?\w*(?:URL|URI|DSN|CONN\w*)\}?["']?(?:\s|$)|\sdbname=|\bpostgres(?:ql)?:\/\//i.test(cmdRaw);
  if (opaque) return { unresolved: 'the command connects through a URI whose user is not a literal' };
  const flag = /(?:\s-U\s*|\s--username[=\s])["']?([\w.-]+)/.exec(cmdRaw);
  if (flag && !flag[1].startsWith('$')) return { role: flag[1], how: '-U' };
  const env = /\bPGUSER=["']?([\w.-]+)/.exec(`${cmdRaw}\n${fileText}`);
  if (env) return { role: env[1], how: 'PGUSER' };
  if (unitUser) return { role: unitUser, how: 'the systemd unit User= (peer authentication)' };
  return { unresolved: 'no -U, PGUSER, URI user or unit User=' };
}

/** `User=` of a unit whose ExecStart names this script's basename. */
function unitUserFor(scriptRel, units) {
  const base = path.basename(scriptRel).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const u of units) {
    if (!new RegExp(`ExecStart\\s*=[^\\n]*${base}`).test(u.text)) continue;
    const user = /^\s*User\s*=\s*(\S+)/m.exec(u.text);
    if (user) return user[1];
  }
  return null;
}

/** Is pg_dump's exit status observed? errexit, `||`/`&&`, an `if`, or a `$?` test soon after. */
function statusChecked(lines, at, text) {
  const line = maskShellLine(lines[at]);
  const piped = /\|(?!\|)/.test(line);
  if (/\|\||&&|^\s*(?:if|!|while|until)\b/.test(line)) return true;
  if (ERREXIT_RE.test(lines.slice(0, at + 1).join('\n')) && (!piped || PIPEFAIL_RE.test(text))) return true;
  return lines.slice(at + 1, at + 4).some((l) => /\$\?|PIPESTATUS/.test(maskShellLine(l)));
}

function verdict(role, rls, roleIndex) {
  const key = role.toLowerCase();
  const known = roleIndex.roles.get(key);
  if (isSuperuser(roleIndex, role) || (known && known.bypassrls)) return 'ok';
  const owns = roleIndex.owners.has(key);
  if (owns && !rls.force) return 'ok';
  return (known && known.defined) || (owns && rls.force) ? 'lacks' : 'unknown';
}

/**
 * @param {{rls:object, scripts:Array<{rel,text}>, units:Array<{rel,text}>, roleIndex:object}} args
 * @returns findings { id, file, line, severity, message, suggestion }
 */
function backupRoleFindings({ rls, scripts, units, roleIndex }) {
  const out = [];
  for (const f of scripts) {
    const lines = f.text.split(/\r?\n/);
    lines.forEach((l, at) => {
      if (!DUMP_RE.test(maskShellLine(l)) || SCHEMA_ONLY_RE.test(l)) return;
      const who = roleOfCommand(l, f.text, unitUserFor(f.rel, units));
      const where = `${rls.file}:${rls.line}`;
      if (who.unresolved) {
        out.push({ id: 'pg-rls-dump-role-unchecked', file: f.rel, line: at + 1, severity: 'info', message: `NOT CHECKED: the repo enables row-level security (${where}) and this script runs pg_dump, but its role cannot be resolved (${who.unresolved})`, suggestion: 'Pass the role as `-U name` so GateTest can verify it has BYPASSRLS.' });
        return;
      }
      const v = verdict(who.role, rls, roleIndex);
      if (v === 'ok') return;
      if (v === 'unknown') {
        out.push({ id: 'pg-rls-dump-role-unchecked', file: f.rel, line: at + 1, severity: 'info', message: `NOT CHECKED: row-level security is on (${where}) and pg_dump runs as \`${who.role}\` (${who.how}), but the repo never defines that role, so BYPASSRLS cannot be read`, suggestion: 'Define the role in SQL the repo carries (`CREATE ROLE ... BYPASSRLS`).' });
        return;
      }
      const checked = statusChecked(lines, at, f.text);
      out.push({
        id: 'pg-rls-dump-role', file: f.rel, line: at + 1, severity: checked ? 'info' : 'warning',
        message: `pg_dump runs as \`${who.role}\` (${who.how}); row-level security is on (${where}) and that role has no BYPASSRLS, is not a superuser${rls.force ? ' and FORCE ROW LEVEL SECURITY applies to owners too' : ' and does not own the tables'}: pg_dump will fail on the first protected table. ${checked ? 'The script checks the exit status, so the failure is visible.' : 'The script ignores pg_dump\'s exit status (no `set -e`, no `||` handler, no `$?` test), so the backup is silently missing.'}`,
        suggestion: `\`ALTER ROLE ${who.role} BYPASSRLS;\` (or dump as a superuser), and fail the script on a non-zero pg_dump (\`set -euo pipefail\`).`,
      });
    });
  }
  return out;
}

module.exports = { backupRoleFindings, findRls, maskShellLine, DUMP_RE };
