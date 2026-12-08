/**
 * Systemd Unit Checker — validates systemd .service files under infra/ and deploy/.
 * Checks:
 *   1. ExecStart= binary path exists in repo or is a known system binary
 *   2. WorkingDirectory= directory exists in repo
 *   3. User=X + ProtectHome=true combination that blocks ~/.bun, ~/.nvm, ~/.cargo, etc.
 *   4. Missing Restart= directive (no restart policy = single crash = downtime)
 *   5. Missing StandardOutput/StandardError logging config
 *   6. EnvironmentFile=- on a scheduled job — a green signal that cannot turn red
 *   7. User=root (or no User= on a service that listens): runs as root
 */

const BaseModule = require('./base-module');
const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { parseSystemdUnit, auditSystemdUnitHardening } = require('../core/systemd-unit-hardening');

// Binaries that are typically pre-installed system-wide
const SYSTEM_BINARIES = new Set([
  '/usr/bin/node', '/usr/local/bin/node', '/usr/bin/npm', '/usr/local/bin/npm',
  '/usr/bin/python3', '/usr/bin/python', '/usr/bin/ruby',
  '/usr/bin/bash', '/bin/bash', '/usr/bin/sh', '/bin/sh',
  '/usr/bin/env', '/usr/bin/java',
]);

// Paths under home dirs that ProtectHome=true blocks
const HOME_BIN_PATTERNS = [
  { pattern: /\/root\/\.bun\/bin/, tool: 'Bun' },
  { pattern: /\/home\/[^/]+\/\.bun\/bin/, tool: 'Bun' },
  { pattern: /\/root\/\.nvm\//, tool: 'nvm Node' },
  { pattern: /\/home\/[^/]+\/\.nvm\//, tool: 'nvm Node' },
  { pattern: /\/root\/\.cargo\/bin/, tool: 'Rust/Cargo' },
  { pattern: /\/home\/[^/]+\/\.cargo\/bin/, tool: 'Rust/Cargo' },
  { pattern: /\/root\/go\/bin/, tool: 'Go' },
  { pattern: /\/home\/[^/]+\/go\/bin/, tool: 'Go' },
];

// ExecStart binaries that talk TO a port rather than listen on one.
const CLIENT_BINARIES = new Set(['curl', 'wget', 'http', 'https', 'xh', 'nc', 'ncat', 'netcat', 'ssh', 'psql', 'redis-cli', 'mysql', 'pg_isready', 'telnet', 'docker', 'podman']);
const USER_UNIT_TARGET_RE = /^WantedBy\s*=\s*(?:default|graphical-session|sway-session|hyprland-session|plasma-workspace|gnome-session|pipewire)\.target\s*$/m;
const USER_UNIT_TARGETS = new Set([
  'default.target', 'graphical-session.target', 'sway-session.target',
  'hyprland-session.target', 'plasma-workspace.target', 'gnome-session.target', 'pipewire.target',
]);
const USER_UNIT_PATH_RE = /(?:^|\/)systemd\/user\//i;

// Hardening codes surfaced from src/core/systemd-unit-hardening.js.
// User= (SYSTEMD_MISSING_USER / SYSTEMD_ROOT_USER) and Restart= (SYSTEMD_RESTART_POLICY)
// are omitted here because SystemdModule already emits systemd:runs-as-root / systemd:no-restart.
const HARDENING_CODE_SLUG = {
  SYSTEMD_INLINE_ENV_SECRET: 'hardening-inline-env-secret',
  SYSTEMD_UNBOUNDED_CAPABILITIES: 'hardening-unbounded-capabilities',
  SYSTEMD_NO_NEW_PRIVILEGES: 'hardening-no-new-privileges',
  SYSTEMD_PRIVATE_TMP: 'hardening-private-tmp',
  SYSTEMD_PROTECT_SYSTEM: 'hardening-protect-system',
  SYSTEMD_PROTECT_HOME: 'hardening-protect-home',
  SYSTEMD_PROTECT_KERNEL_TUNABLES: 'hardening-protect-kernel-tunables',
  SYSTEMD_CAPABILITY_BOUNDING_SET: 'hardening-capability-bounding-set',
  SYSTEMD_MEMORY_MAX: 'hardening-memory-max',
};
const ALWAYS_SURFACE_HARDENING = new Set([
  'SYSTEMD_INLINE_ENV_SECRET',
  'SYSTEMD_UNBOUNDED_CAPABILITIES',
]);

// Drop-in files (`<unit>.d/*.conf`) beside a unit, in file-name order.
function readDropinFiles(unitFile) {
  const dir = `${unitFile}.d`;
  let entries;
  try { entries = fs.readdirSync(dir); } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, files: [] };
    return { ok: false, files: [], reason: `dropin-dir-${err.code || 'unreadable'}` };
  }
  const files = [];
  for (const name of entries.filter((f) => f.endsWith('.conf')).sort()) {
    try { files.push({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') }); } catch (err) {
      return { ok: false, files: [], reason: `dropin-${name}-${err.code || 'unreadable'}` };
    }
  }
  return { ok: true, files };
}

function mergeParsedSections(baseText, dropinFiles) {
  const baseParsed = parseSystemdUnit(baseText);
  if (!baseParsed.ok) return { ok: false, reason: baseParsed.reason, sections: null };
  const merged = {};
  const append = (sections) => {
    for (const [sec, kv] of Object.entries(sections)) {
      if (!merged[sec]) merged[sec] = {};
      for (const [k, vals] of Object.entries(kv)) {
        if (!merged[sec][k]) merged[sec][k] = [];
        merged[sec][k].push(...vals);
      }
    }
  };
  append(baseParsed.sections);
  for (const { name, text } of dropinFiles) {
    const parsed = parseSystemdUnit(text);
    if (!parsed.ok) return { ok: false, reason: `dropin ${name}: ${parsed.reason}`, sections: null };
    append(parsed.sections);
  }
  return { ok: true, reason: null, sections: merged };
}

function renderMergedUnit(sections) {
  const out = [];
  for (const [sec, kv] of Object.entries(sections)) {
    out.push(`[${sec}]`);
    for (const [k, vals] of Object.entries(kv)) {
      for (const v of vals) out.push(`${k}=${v}`);
    }
  }
  return out.join('\n');
}

function effectiveWantedBy(sections) {
  let active = [];
  for (const raw of (sections.Install && sections.Install.WantedBy) || []) {
    const t = raw.trim();
    if (!t) { active = []; continue; }
    active.push(...t.split(/\s+/).filter(Boolean));
  }
  return active;
}

class SystemdModule extends BaseModule {
  constructor() { super('systemd', 'Systemd Unit File Validator'); }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const root = config.projectRoot;
    const serviceFiles = this._findServiceFiles(root);

    if (serviceFiles.length === 0) {
      result.addCheck('systemd-no-units', true, { severity: 'info', fix: 'No .service unit files found under infra/ or deploy/' });
      return;
    }

    for (const file of serviceFiles) {
      this._validateUnit(file, repoRelative(root, file), root, result);
    }
  }

  _validateUnit(file, rel, root, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf8'); } catch { return; }

    const lines = content.split(/\r?\n/);
    // A unit may repeat a directive (EnvironmentFile= especially), so collect
    // every occurrence; `get` keeps the original first-match semantics.
    const getAll = (key) => {
      const out = [];
      const re = new RegExp(`^${key}\\s*=\\s*(.+)$`);
      for (const line of lines) {
        const m = line.match(re);
        if (m) out.push(m[1].trim());
      }
      return out;
    };
    const get = (key) => {
      const all = getAll(key);
      return all.length > 0 ? all[0] : null;
    };

    // A drop-in directory beside the unit (`<unit>.d/*.conf`, read in name order)
    // may set or override User= / DynamicUser=; the last assignment wins.
    const dropinRes = readDropinFiles(file);
    const dropinLines = dropinRes.ok ? dropinRes.files.flatMap((f) => f.text.split(/\r?\n/)) : [];
    const lastOf = (key, fallback) => {
      const re = new RegExp(`^${key}\\s*=\\s*(.*)$`);
      let value = fallback;
      for (const line of dropinLines) { const m = line.match(re); if (m) value = m[1].trim() === '' ? null : m[1].trim(); }
      return value;
    };

    const execStart    = get('ExecStart');
    const workingDir   = get('WorkingDirectory');
    const user         = get('User');
    const protectHome  = get('ProtectHome');
    const restart      = get('Restart');
    const stdOut       = get('StandardOutput');
    const stdErr       = get('StandardError');

    // 1. ExecStart binary validation
    if (execStart) {
      const binary = execStart.split(' ')[0];
      this._checkBinary(binary, rel, file, root, workingDir, result);
    } else {
      result.addCheck(`systemd:no-execstart:${rel}`, false, {
        severity: 'error',
        file,
        fix: `${rel}: No ExecStart= directive found — unit will fail to start.`,
      });
    }

    // 2. WorkingDirectory exists
    if (workingDir && !workingDir.includes('$')) {
      const absWork = workingDir.startsWith('/') ? workingDir : path.join(root, workingDir);
      if (!fs.existsSync(absWork)) {
        this._absence(result, this._cfg, `systemd:missing-workdir:${rel}`, {
          severity: 'warning',
          file,
          fix: `${rel}: WorkingDirectory=${workingDir} does not exist in this repo. The service will fail to start if this path is missing on the deployment server.`,
        }, 'working-directory');
      }
    }

    // 3. User + ProtectHome conflict
    if (user && protectHome && protectHome.toLowerCase() !== 'false' && protectHome !== 'no' && protectHome !== '0') {
      if (execStart) {
        const binary = execStart.split(' ')[0];
        for (const { pattern, tool } of HOME_BIN_PATTERNS) {
          if (pattern.test(binary)) {
            result.addCheck(`systemd:protect-home-conflict:${rel}`, false, {
              severity: 'error',
              file,
              fix: `${rel}: User=${user} + ProtectHome=${protectHome} blocks access to ${tool} binary at ${binary}.\nFix: either set ProtectHome=false, use a system-wide binary path (/usr/local/bin/${path.basename(binary)}), or create a symlink in /usr/local/bin.`,
            });
          }
        }
      }
    }

    // 3b. Runs as root
    this._checkRunAs({ rel, file, user: lastOf('User', user), execStart, content, get, dynamic: lastOf('DynamicUser', get('DynamicUser')) }, result);

    // 4. Missing Restart directive
    if (!restart) {
      result.addCheck(`systemd:no-restart:${rel}`, false, {
        severity: 'warning',
        file,
        fix: `${rel}: No Restart= directive — a single crash will leave the service down permanently.\nFix: add Restart=always + RestartSec=5 under [Service].`,
      });
    }

    // 5. Missing logging config (without it, output goes to journal but errors may be missed)
    if (!stdOut && !stdErr) {
      result.addCheck(`systemd:no-logging:${rel}`, false, {
        severity: 'info',
        file,
        fix: `${rel}: No StandardOutput/StandardError configured. Add:\n  StandardOutput=journal\n  StandardError=journal\nfor reliable log capture via journalctl.`,
      });
    }

    // 6. A green signal that is structurally incapable of turning red.
    //
    // `EnvironmentFile=-/path` — the leading `-` tells systemd to carry on if
    // the file is missing. On a long-running service that is usually harmless:
    // the process starts unconfigured, falls over, and the failure is loud.
    //
    // On a oneshot or timer-driven job it inverts. The job wakes, finds no
    // credentials, exits 0 because it had nothing to do, and systemd records
    // Result=success / ExecMainStatus=0. Unit green, timer green, work never
    // happened. Nothing watching the unit can tell the difference between
    // "ran and succeeded" and "ran and did nothing" — the only output the
    // check can produce is "fine".
    //
    // Found 2026-08-26 on a protected platform: a nightly backup had been
    // reporting success while backing up nothing. A sweep moved the
    // EnvironmentFile out from under it, the `-` made the absence invisible,
    // and the job's own "nothing to do" path exited 0. No restorable database
    // backup existed for as long as that had been true.
    //
    // Warning, not error: a file missing on a deploy server is not provable
    // from the repo, and blocking a build on an unprovable claim makes us the
    // bottleneck (Forbidden #25). Loud enough to go and check the box.
    const optionalEnvFiles = getAll('EnvironmentFile').filter(v => v.startsWith('-'));
    if (optionalEnvFiles.length > 0) {
      const isOneshot = (get('Type') || '').toLowerCase() === 'oneshot';
      const timerFile = file.replace(/\.service$/, '.timer');
      const hasTimer = fs.existsSync(timerFile);
      if (isOneshot || hasTimer) {
        const paths = optionalEnvFiles.map(v => v.slice(1)).join(', ');
        const trigger = isOneshot ? 'Type=oneshot' : `a sibling ${path.basename(timerFile)}`;
        result.addCheck(`systemd:silent-success:${rel}`, false, {
          severity: 'warning',
          file,
          fix: `${rel}: EnvironmentFile is optional (leading "-") on a scheduled job (${trigger}): ${paths}.\n`
            + `If that file goes missing, systemd starts the job anyway, the job finds nothing configured, exits 0, and the unit reports success having done no work. The timer stays green forever.\n`
            + `Fix: drop the leading "-" so a missing env file fails the unit loudly, or make the job exit non-zero when it finds nothing to do. A scheduled job that cannot report failure is not a check.`,
        });
      }
    }

    // 7. Sandbox, capability, memory, and inline-secret hardening
    this._checkHardening({ rel, file, content, dropinRes }, result);

    // All checks pass for this unit
    const hasErrors = result.checks.some(c => !c.passed && c.severity === 'error' && (c.fix || '').includes(rel));
    if (!hasErrors) {
      result.addCheck(`systemd:valid:${rel}`, true, { severity: 'info', fix: `${rel}: Unit file passes all validation checks` });
    }
  }

  /**
   * A service that runs as root hands an attacker who finds one bug in it the
   * whole machine. `User=root` / `User=0` is a declared choice and is flagged on
   * any long-running service; a MISSING `User=` means root only for a system
   * unit, and is flagged when the service listens (a port in ExecStart /
   * Environment=). A `Type=oneshot` job is quiet either way: root batch jobs that
   * restart units or write /etc are the norm (self-scan: gatetest-pull-deploy,
   * -secrets-apply, -scan-prepare). `User=<name>`, a `%i`/`$VAR` template and
   * `DynamicUser=yes` are quiet. Warning, not error: some services do need root
   * (Forbidden #25).
   */
  _checkRunAs({ rel, file, user, execStart, content, get, dynamic: dynamicValue }, result) {
    const dynamic = /^(?:yes|true|1|on)$/i.test(dynamicValue || '');
    const isOneshot = (get('Type') || '').toLowerCase() === 'oneshot';
    if (dynamic || isOneshot) return;
    const explicitRoot = user !== null && /^(?:root|0)$/.test(user);
    if (user !== null && !explicitRoot) return;
    if (!explicitRoot) {
      const userUnit = (USER_UNIT_TARGET_RE.test(content) || USER_UNIT_PATH_RE.test(rel))
        && !/^WantedBy\s*=.*multi-user\.target/m.test(content);
      // A client (curl, wget, nc ...) naming a port is not a listener.
      const client = CLIENT_BINARIES.has(((execStart || '').split(/\s+/)[0] || '').split('/').pop());
      const listens = !client && /(?:--?(?:port|listen|bind|host)\b|\s-p\s|:\d{2,5}\b|0\.0\.0\.0)/.test(execStart || '')
        || /^Environment\s*=.*\b\w*PORT\s*=/mi.test(content);
      if (userUnit || !listens) return;
    }
    result.addCheck(`systemd:runs-as-root:${rel}`, false, {
      severity: 'warning',
      file,
      fix: `${rel}: ${explicitRoot ? `User=${user}` : 'no User= (a system unit then runs as root)'} on a service${explicitRoot ? '' : ' that listens on the network'}.\nA single bug in it is then a whole-machine compromise.\nFix: run it as an unprivileged account (User=<service user>) or DynamicUser=yes, with ProtectSystem=strict / NoNewPrivileges=true.`,
    });
  }

  _checkHardening({ rel, file, content, dropinRes }, result) {
    const emitNotChecked = (reason) => result.addCheck(`systemd:not-checked:${rel}`, true, {
      severity: 'info',
      notChecked: true,
      file,
      message: `${rel}: systemd hardening audit not checked (${reason})`,
    });
    if (!dropinRes.ok) { emitNotChecked(dropinRes.reason); return; }
    const mergedRes = mergeParsedSections(content, dropinRes.files);
    if (!mergedRes.ok) { emitNotChecked(mergedRes.reason); return; }
    const audit = auditSystemdUnitHardening(rel, renderMergedUnit(mergedRes.sections));
    if (audit.status === 'NOT CHECKED') { emitNotChecked(audit.reason); return; }
    const isOneshot = (audit.directives.Type || '').toLowerCase() === 'oneshot';
    const wantedBy = effectiveWantedBy(mergedRes.sections);
    const hasUserTarget = wantedBy.some((t) => USER_UNIT_TARGETS.has(t));
    const isUserUnit = (hasUserTarget || USER_UNIT_PATH_RE.test(rel)) && !wantedBy.includes('multi-user.target');
    const seen = new Set();
    for (const v of audit.violations) {
      const slug = HARDENING_CODE_SLUG[v.code];
      if (!slug) continue;
      if ((isOneshot || isUserUnit) && !ALWAYS_SURFACE_HARDENING.has(v.code)) continue;
      const checkName = `systemd:${slug}:${rel}`;
      const dedupKey = `${checkName}:${v.message}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      result.addCheck(checkName, false, {
        severity: 'warning',
        file,
        fix: `${rel}: [${v.code}] ${v.directive} — ${v.message}`,
      });
    }
  }

  _checkBinary(binary, rel, file, root, workingDir, result) {
    if (!binary || binary.startsWith('$')) return; // dynamic — can't resolve

    // System binary
    if (SYSTEM_BINARIES.has(binary)) return;

    // Absolute path — check if it looks like a home-dir binary
    if (binary.startsWith('/')) {
      for (const { pattern } of HOME_BIN_PATTERNS) {
        if (pattern.test(binary)) return; // handled in protect-home check
      }
      // Flag non-standard absolute paths that we can't verify exist
      if (!binary.startsWith('/usr') && !binary.startsWith('/bin') && !binary.startsWith('/opt')) {
        result.addCheck(`systemd:unusual-binary:${rel}`, false, {
          severity: 'info',
          file,
          fix: `${rel}: ExecStart binary "${binary}" is at an unusual path. Verify it exists on the deployment server and is executable.`,
        });
      }
      return;
    }

    // Relative path — check it exists in the repo
    const baseDir = workingDir && !workingDir.startsWith('/') ? path.join(root, workingDir) : root;
    const absPath = path.join(baseDir, binary);
    if (!fs.existsSync(absPath)) {
      this._absence(result, this._cfg, `systemd:missing-binary:${rel}`, {
        severity: 'warning',
        file,
        fix: `${rel}: ExecStart binary "${binary}" not found in repo at ${absPath}. It must exist on the deployment server or be created by the install step (e.g. bun install, npm ci).`,
      }, 'exec-binary');
    }
  }

  _findServiceFiles(root) {
    // KI #104: shared walk replaces the private one. The old search list
    // (`infra`, `deploy`, `systemd`, `services`, `.`) ended in the root, so
    // it was already a full sweep that walked the named dirs a second time.
    return this._collectFiles(root, ['.service']);
  }
}

module.exports = SystemdModule;
