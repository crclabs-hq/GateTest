'use strict';
/**
 * The anonymous install id (GT-D.1, adoption measurement).
 *
 * A random UUID stored at ~/.gatetest/install-id (the telemetry directory,
 * src/core/telemetry-home.js, so a test process never touches a real home).
 * It is the one thing that lets the weekly count say "this many installs"
 * instead of "this many scans". It is NOT derived from the machine, the user,
 * a path or a repository: crypto.randomUUID() and nothing else. Delete the
 * file and the next upload mints a new, unrelated one.
 *
 * CONSENT. There is no second gate. The id is created and read only when the
 * ONE telemetry decision (scan-telemetry.resolveTelemetry: GATETEST_TELEMETRY,
 * GATETEST_NO_TELEMETRY, .gatetest.json "telemetry", TELEMETRY_DEFAULT) says
 * on, and never in offline mode. With telemetry off the file is not created
 * and not read. The uploader asks for the id at upload time, after its own
 * consent and host checks, so the file exists only on a machine that has
 * actually been uploading. An id left from an earlier consent is not sent
 * once telemetry is off, because nothing asks for it.
 *
 * NEVER throws. Zero dependencies beyond Node built-ins and sibling core files.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { resolveTelemetry } = require('./scan-telemetry');
const { telemetryDir } = require('./telemetry-home');
const { isOffline } = require('./offline');

const INSTALL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where the id lives: <telemetry dir>/install-id, i.e. ~/.gatetest/install-id. */
function installIdFile(env = process.env) {
  return path.join(telemetryDir(env), 'install-id');
}

/** The id in `file`, lower-cased, or null when absent or not a UUID. */
function readInstallId(file) {
  try {
    const raw = fs.readFileSync(file, 'utf-8').trim();
    return INSTALL_ID_RE.test(raw) ? raw.toLowerCase() : null;
  } catch {
    return null; // error-ok: no file is the normal first-run state
  }
}

/**
 * The id to send with an upload, minted on first use. Returns
 * `{ id: null, reason }` and touches nothing when telemetry is off or the
 * client is offline; `reason: 'unwritable'` when the id could not be stored
 * (an id that cannot persist would be a new "install" on every run, so none
 * is sent).
 *
 * @param {{ projectRoot?: string, env?: Record<string,string|undefined>, file?: string }} [opts]
 * @returns {{ id: string|null, reason?: 'opted-out'|'offline'|'unwritable' }}
 */
function resolveInstallId(opts = {}) {
  const env = opts.env || process.env;
  try {
    if (isOffline(env)) return { id: null, reason: 'offline' };
    if (!resolveTelemetry(opts.projectRoot, env).enabled) return { id: null, reason: 'opted-out' };
    const file = opts.file || installIdFile(env);
    const existing = readInstallId(file);
    if (existing) return { id: existing };
    const id = crypto.randomUUID();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // 'wx' so two processes starting together cannot overwrite each other's id.
      fs.writeFileSync(file, `${id}\n`, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
      return { id };
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        const raced = readInstallId(file);
        if (raced) return { id: raced };
        // The file exists but is not a UUID: replace it rather than send nothing forever.
        fs.writeFileSync(file, `${id}\n`, { encoding: 'utf-8', mode: 0o600 });
        return { id };
      }
      return { id: null, reason: 'unwritable' };
    }
  } catch {
    return { id: null, reason: 'unwritable' }; // error-ok: an id problem must never fail a scan
  }
}

module.exports = { INSTALL_ID_RE, installIdFile, readInstallId, resolveInstallId };
