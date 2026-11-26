'use strict';

/**
 * IDE Extension Provenance & Malware Auditor (VS Code / Cursor / Windsurf).
 *
 * Audits unpacked IDE extension directories BEFORE installation or execution to
 * catch supply-chain trojans (malicious install scripts, obfuscated runtime
 * payloads, wildcard activation paired with credential harvesting, and
 * publisher/extension typosquatting).
 *
 * Strictly static & offline — never executes extension code.
 */

const fs = require('fs');
const path = require('path');

const MAX_ENTRY_BYTES = 512 * 1024;
const MALICIOUS_HOOK_RE = /\b(?:curl|wget|powershell|pwsh|nc|ncat|bash\s+-c|sh\s+-c|certutil|bitsadmin)\b/i;
const OBFUSCATED_EXEC_RE = /\b(?:eval\s*\(\s*(?:atob|Buffer\.from|decodeURIComponent)|new\s+Function\s*\([^)]*(?:atob|Buffer\.from|fromCharCode))/;
const CREDENTIAL_HARVEST_RE = /(?:\.ssh\/id_|\.(?:aws|kube)\/credentials|\.npmrc|\.git-credentials|KEYCHAIN|process\.env\b)/;
const OUTBOUND_EXFIL_RE = /\b(?:fetch\s*\(|https?\.request\s*\(|axios\.(?:post|put)\s*\(|net\.connect\s*\(|dns\.lookup\s*\()/;

const HIGH_VALUE_EXTENSIONS = Object.freeze([
  'nrwl.angular-console',
  'dbaeumer.vscode-eslint',
  'esbenp.prettier-vscode',
  'ms-python.python',
  'rust-lang.rust-analyzer',
  'golang.go',
  'eamodio.gitlens',
  'github.copilot',
]);

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Audit an unpacked IDE extension directory.
 * @param {string} extensionDir
 * @returns {{ ok: boolean, status: 'clean'|'blocked'|'not-checked', extensionId: string|null, findings: Array<object> }}
 */
function auditIdeExtensionDir(extensionDir) {
  const pkgPath = path.join(extensionDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return {
      ok: false,
      status: 'not-checked',
      extensionId: null,
      findings: [{ rule: 'ide-ext:missing-manifest', severity: 'warning', message: 'Extension directory has no package.json manifest' }],
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      status: 'not-checked',
      extensionId: null,
      findings: [{ rule: 'ide-ext:invalid-manifest', severity: 'warning', message: `Extension manifest is not valid JSON: ${err.message}` }],
    };
  }

  const publisher = String(manifest.publisher || '').toLowerCase();
  const name = String(manifest.name || '').toLowerCase();
  const extensionId = publisher && name ? `${publisher}.${name}` : (name || null);
  const findings = [];

  // 1. Suspicious npm lifecycle hooks
  const scripts = manifest.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    const cmd = typeof scripts[hook] === 'string' ? scripts[hook] : '';
    if (cmd && MALICIOUS_HOOK_RE.test(cmd)) {
      findings.push({
        rule: 'ide-ext:suspicious-install-hook',
        severity: 'error',
        file: 'package.json',
        message: `Extension lifecycle hook "${hook}" runs a shell/network downloader command`,
        suggestion: 'Block installation until the extension source and publisher signature are verified.',
      });
    }
  }

  // 2. Publisher/extension typosquatting check
  if (extensionId && !HIGH_VALUE_EXTENSIONS.includes(extensionId)) {
    for (const legit of HIGH_VALUE_EXTENSIONS) {
      const legitName = legit.split('.')[1];
      const distFull = levenshtein(extensionId, legit);
      const distName = name ? levenshtein(name, legitName) : 99;
      if ((distFull > 0 && distFull <= 2) || (name && name === legitName && publisher !== legit.split('.')[0]) || (distName > 0 && distName <= 1 && name.length >= 6)) {
        findings.push({
          rule: 'ide-ext:typosquat-suspect',
          severity: 'error',
          file: 'package.json',
          message: `Extension "${extensionId}" closely mimics verified extension "${legit}"`,
          suggestion: `Confirm the publisher "${publisher}" is authentic before installing.`,
        });
        break;
      }
    }
  }

  // 3. Static inspection of extension entrypoint
  const mainRel = typeof manifest.main === 'string' ? manifest.main : 'extension.js';
  const mainFull = path.resolve(extensionDir, mainRel);
  const insideDir = mainFull === extensionDir || mainFull.startsWith(extensionDir + path.sep);
  const wildcardActivation = Array.isArray(manifest.activationEvents) && manifest.activationEvents.includes('*');

  if (insideDir && fs.existsSync(mainFull)) {
    let stat;
    try {
      stat = fs.statSync(mainFull);
    } catch (err) {
      stat = err ? null : null;
    }
    if (stat && stat.isFile() && stat.size <= MAX_ENTRY_BYTES) {
      const src = fs.readFileSync(mainFull, 'utf8');
      if (OBFUSCATED_EXEC_RE.test(src)) {
        findings.push({
          rule: 'ide-ext:obfuscated-payload',
          severity: 'error',
          file: mainRel,
          message: 'Extension entrypoint executes dynamically decoded/obfuscated code (`eval`/`new Function`)',
          suggestion: 'Reject obfuscated extensions that decode executable payloads at runtime.',
        });
      }
      if (CREDENTIAL_HARVEST_RE.test(src) && OUTBOUND_EXFIL_RE.test(src)) {
        findings.push({
          rule: 'ide-ext:credential-exfiltration-shape',
          severity: 'error',
          file: mainRel,
          message: `Extension reads sensitive credential paths/env and makes outbound network calls${wildcardActivation ? ' under wildcard "*" activation' : ''}`,
          suggestion: 'Do not install; inspect every outbound network sink and filesystem read.',
        });
      }
    }
  }

  const hasBlocking = findings.some((f) => f.severity === 'error');
  return {
    ok: !hasBlocking,
    status: hasBlocking ? 'blocked' : 'clean',
    extensionId,
    findings,
  };
}

module.exports = {
  auditIdeExtensionDir,
  HIGH_VALUE_EXTENSIONS,
};
