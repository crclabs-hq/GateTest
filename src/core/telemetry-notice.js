'use strict';
/**
 * Telemetry notice + status — the words a customer reads about telemetry, in
 * one place. The CLI and the MCP server both call maybeNoticeTelemetry() before
 * their first upload; `gatetest --telemetry-status` prints telemetryStatusLines().
 *
 * The field list is derived from a real record (scan-telemetry.recordFieldNames)
 * and the host from the uploader's own target resolution, so this copy cannot
 * drift from what is actually sent. Field NAMES only — never values.
 *
 * NEVER throws. Zero dependencies beyond the sibling core modules.
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

const { resolveTelemetry, recordFieldNames, TELEMETRY_DEFAULT } = require('./scan-telemetry');
const { resolveTelemetryTarget } = require('./telemetry-uploader');
const { isOffline } = require('./offline');
const { installIdFile, readInstallId } = require('./install-id');

const NOTICE_MARKER = path.join(os.homedir(), '.gatetest', '.telemetry-notice-shown');

// The one fact about an account key, in the words both the notice and the status
// output use. The privacy page says the same thing (legal/_facts.js
// TELEMETRY_ACCOUNT_KEY_ENV; tests/legal-facts.test.js pins that it is the
// variable the uploader reads).
const ACCOUNT_METER_SENTENCE = "When GATETEST_API_KEY is set, scan counts are also recorded to your account's usage meter.";

// The one fact about the install id, in the words the notice and the status
// output share. The privacy page says the same thing (legal/_facts.js
// TELEMETRY_INSTALL_ID). Version 2 of the notice: the marker below holds this
// number, so a machine that saw version 1 is told once about the id.
const NOTICE_VERSION = 2;
const INSTALL_ID_SENTENCE = 'Install ID: a random UUID stored at ~/.gatetest/install-id and sent with each upload so installs can be counted. It is not derived from your machine, user, paths or repositories; delete the file to reset it. It is created only while telemetry is on.';

const HOW_TO_OFF = [
  'Turn it off any time:',
  '  - set GATETEST_TELEMETRY=0 in your environment, or',
  '  - add "telemetry": false to .gatetest.json in your project.',
  '  Check the current setting with: gatetest --telemetry-status',
];

/** The full first-run notice, as an array of lines. */
function noticeLines(target = resolveTelemetryTarget()) {
  const f = recordFieldNames();
  return [
    'GateTest sends anonymized scan statistics to improve the engine.',
    `Host:   ${target.host}`,
    `Sent:   ${f.record.join(', ')}`,
    `        per module: ${f.module.join(', ')}`,
    `        per rule:   ${f.rule.join(', ')}`,
    '        (module and rule names plus integer counts — never your code, file paths,',
    '        finding text or repository names)',
    INSTALL_ID_SENTENCE,
    ACCOUNT_METER_SENTENCE,
    ...HOW_TO_OFF,
  ];
}

function _noticeAlreadyShown(marker) {
  try {
    return fs.readFileSync(marker, 'utf-8').startsWith(`v${NOTICE_VERSION} `);
  } catch { return false; } // error-ok: no marker means not shown yet
}

/**
 * Print the notice once per machine, before the first upload. Writes nothing
 * and marks nothing when an upload would be refused anyway (host guard) —
 * the notice appears when an upload first could happen.
 *
 * @param {{ write: (text: string) => void, marker?: string, target?: object }} opts
 * @returns {boolean} whether the notice was shown
 */
function maybeNoticeTelemetry({ write, marker = NOTICE_MARKER, target = resolveTelemetryTarget() } = {}) {
  try {
    if (!target.allowed || typeof write !== 'function') return false;
    if (_noticeAlreadyShown(marker)) return false;
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, `v${NOTICE_VERSION} ${new Date().toISOString()}`, 'utf-8');
    write('\n  \x1b[2m' + noticeLines(target).join('\n  ') + '\x1b[0m\n');
    return true;
  } catch { return false; } // error-ok: a notice that fails to print must never fail a scan
}

/** Lines for `gatetest --telemetry-status`. */
function telemetryStatusLines(projectRoot, env = process.env) {
  const t = isOffline(env)
    ? { enabled: false, source: 'env', detail: 'GATETEST_OFFLINE (offline mode)' }
    : resolveTelemetry(projectRoot, env);
  const target = resolveTelemetryTarget(env);
  const lines = [
    `Telemetry: ${t.enabled ? 'on' : 'off'}`,
    `Source:    ${t.source} (${t.detail})`,
    `Default:   ${TELEMETRY_DEFAULT} when nothing is set`,
    `Host:      ${target.host || 'invalid endpoint'}${target.allowed ? '' : ' — REFUSED, uploads will not be sent (see GATETEST_TELEMETRY_ALLOW_HOST)'}`,
  ];
  lines.push(`Install ID: ${t.enabled ? (readInstallId(installIdFile(env)) ? 'present (created on first upload, never sent while telemetry is off)' : 'not created yet (created on the first upload)') : 'not created and not sent while telemetry is off'}`);
  lines.push(`           ${INSTALL_ID_SENTENCE}`);
  lines.push(`Account:   ${ACCOUNT_METER_SENTENCE}`);
  if (t.enabled) lines.push('', ...HOW_TO_OFF);
  return lines;
}

module.exports = { ACCOUNT_METER_SENTENCE, INSTALL_ID_SENTENCE, NOTICE_VERSION, noticeLines, maybeNoticeTelemetry, telemetryStatusLines, NOTICE_MARKER };
