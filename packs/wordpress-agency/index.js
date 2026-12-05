'use strict';

/**
 * WordPress Plugin & Agency Pre-Deploy Gate Pack (`packs/wordpress-agency`).
 *
 * Thin, zero-egress plugin pack wiring GateTest's deterministic PHP/WordPress
 * AST/CFG provers, N-1 vs N supply-chain update diff auditor, Composer
 * transitive license graph, and symbol-level VEX reachability into a unified
 * single-plugin, update-diff, and multi-site fleet gate.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');

const PACK_ID = 'wordpress-agency';
const PACK_VERSION = '1.0.0';
const PACK_NAME = 'WordPress Plugin & Agency Pre-Deploy Gate';
// Large real-world WordPress plugins (e.g., WooCommerce with 3,200+ PHP files) exceed the hosted
// 2,000-file walk cap; scan the full tree and report any unread files explicitly.
const WP_AGENCY_MAX_FILES = 100000;
const REST_OPEN_RULES = new Set(['wp-php:rest-open-permission-callback', 'wp-php:rest-open-mutating-route']);

const FLEET_STATUS = Object.freeze({
  PASSED: 'Safe to Update',
  ADVISORY: 'Review Required',
  BLOCKED: 'Blocked',
  'NOT CHECKED': 'NOT CHECKED',
});

const AST_REMEDIATION = Object.freeze({
  'wp-php:wpdb-sqli': 'Parameterize SQL with $wpdb->prepare("SELECT ... WHERE id = %d", absint($id)).',
  'wp-php:untrusted-define': 'Remove untrusted superglobal/header input from define() and pin static constants.',
  'wp-php:unauth-ajax-mutation': 'Require check_ajax_referer() and current_user_can() before mutating state.',
  'wp-php:rest-open-permission-callback': 'Replace __return_true with a capability check (current_user_can) in permission_callback.',
  'wp-php:unauth-state-mutation': 'Enforce current_user_can() + wp_verify_nonce() and remove dynamic execution or unsafe sinks.',
  'wp-php:xss-echo': 'Escape dynamic output with esc_html(), esc_attr(), esc_url(), or wp_kses_post().',
  'wp-php:loose-in-array-guard': 'Pass strict=true as the third argument: in_array($val, $allowed, true).',
});

const DIFF_REMEDIATION = Object.freeze({
  'wp-diff:added-obfuscated-exec': 'Reject update immediately; inspect newly introduced dynamic execution or obfuscation payload.',
  'wp-diff:removed-security-guard': 'Hold update and restore removed capability/nonce or REST permission_callback guards.',
  'wp-diff:new-ast-finding': 'Patch the newly introduced PHP/WordPress vulnerability before deploying this update.',
  'wp-diff:added-outbound-http': 'Review the new outbound HTTP endpoint against vendor release notes and data-egress policy.',
});

const NETWORK_COPYLEFT_RE = /^(?:AGPL|SSPL|EUPL|CPAL|OSL)\b/i;

function prefixRelPath(prefix, relPath) {
  const clean = String(relPath || 'unknown').replace(/\\/g, '/').replace(/^\/+/, '');
  return prefix ? `${prefix}/${clean}` : clean;
}

function escapeMdCell(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|');
}

function classifyPluginVerdict(blockingCount, advisoryCount, notCheckedCount, filesScanned) {
  if (blockingCount > 0) return 'BLOCKED';
  if (notCheckedCount > 0 || filesScanned === 0) return 'NOT CHECKED';
  if (advisoryCount > 0) return 'ADVISORY';
  return 'PASSED';
}

function buildPluginRemediation(status, blockingFindings, advisoryFindings, notChecked) {
  if (status === 'Blocked') {
    const first = blockingFindings[0];
    return (first && first.suggestion) || 'Resolve blocking findings before deploying this plugin.';
  }
  if (status === 'NOT CHECKED') {
    const first = notChecked[0];
    return first ? `Verify target manually (${first.reason}).` : 'No PHP files were verified; confirm plugin path.';
  }
  if (status === 'Review Required') {
    const first = advisoryFindings[0];
    return (first && first.suggestion) || 'Review advisory findings against vendor release notes before updating.';
  }
  return 'No blocking or advisory issues detected; cleared for deployment.';
}

function mapAstFinding(hit, relPath, prefix) {
  const ruleId = String(hit.rule || 'wp-php:unauth-state-mutation');
  const suggestion = hit.suggestion
    || AST_REMEDIATION[ruleId]
    || 'Apply WordPress capability, nonce, escaping, or parameterized query hardening.';
  return {
    ruleId,
    prover: 'ast-php',
    file: prefixRelPath(prefix, relPath),
    line: Number(hit.line) >= 1 ? Math.floor(Number(hit.line)) : 1,
    message: String(hit.message || `WordPress PHP AST security finding (${ruleId})`),
    suggestion,
    standing: 'blocking',
    severity: 'error',
    decision: { effect: 'block', basis: 'ast-php-proven' },
  };
}

function mapDiffFinding(hit, prefix) {
  const ruleId = String(hit.rule || 'wp-diff:new-ast-finding');
  const isBlock = hit.risk === 'BLOCKED' || hit.severity === 'error';
  const suggestion = hit.suggestion
    || DIFF_REMEDIATION[ruleId]
    || 'Inspect the N-1 to N update diff before approving deployment.';
  return {
    ruleId,
    prover: 'wp-diff-auditor',
    file: prefixRelPath(prefix, hit.file || 'unknown'),
    line: Number(hit.line) >= 1 ? Math.floor(Number(hit.line)) : 1,
    message: String(hit.message || `Update diff finding (${ruleId})`),
    suggestion,
    standing: isBlock ? 'blocking' : 'advisory',
    severity: isBlock ? 'error' : 'warning',
    decision: {
      effect: isBlock ? 'block' : 'warn',
      basis: isBlock ? 'wp-diff-proven' : 'wp-diff-advisory',
    },
  };
}

function runComposerLicenseCheck(context, pluginDir, prefix, options, findings, notChecked) {
  const licenseMod = typeof context.loadOptionalCore === 'function'
    ? context.loadOptionalCore('license-graph')
    : null;
  if (!licenseMod || typeof licenseMod.analyzeLicenseGraph !== 'function') {
    return { status: 'NOT_AVAILABLE', lockfiles: 0, packages: 0, blocked: 0, advisory: 0 };
  }
  const graph = licenseMod.analyzeLicenseGraph(pluginDir, { maxDepth: 4 });
  const composerLocks = (graph.parsedFiles || []).filter((f) => f.endsWith('composer.lock'));
  const composerErrors = (graph.notChecked || []).filter((nc) => String(nc.file || '').endsWith('composer.lock'));
  for (const nc of composerErrors) {
    notChecked.push({ path: prefixRelPath(prefix, nc.file), reason: `composer.lock: ${nc.reason}` });
  }
  if (composerLocks.length === 0) {
    return { status: 'NOT_APPLICABLE', lockfiles: 0, packages: 0, blocked: 0, advisory: 0 };
  }

  const composerPkgs = (graph.packages || []).filter((p) => p.ecosystem === 'composer');
  let blocked = 0;
  let advisory = 0;
  const strictBlock = Boolean(options && options.blockAllStrongCopyleft);

  for (const item of graph.findings || []) {
    if (item.ecosystem !== 'composer') continue;
    const isNetworkCopyleft = NETWORK_COPYLEFT_RE.test(String(item.license || ''));
    const shouldBlock = item.category === 'strong-copyleft' && (strictBlock || isNetworkCopyleft);
    if (shouldBlock) blocked += 1;
    else advisory += 1;
    const hopTrail = Array.isArray(item.hopPath) && item.hopPath.length > 0
      ? item.hopPath.join(' -> ')
      : `${item.package}@${item.version}`;
    findings.push({
      ruleId: 'composer-license-sca',
      prover: 'license-graph',
      file: prefixRelPath(prefix, item.lockfile || 'composer.lock'),
      line: 1,
      message: `Composer dependency ${item.package}@${item.version} carries ${item.license} (${item.category}) via ${hopTrail}`,
      suggestion: shouldBlock
        ? 'Replace GPLv2-incompatible network-copyleft Composer dependency before agency deployment.'
        : 'Confirm license compatibility with site/client WordPress distribution terms.',
      standing: shouldBlock ? 'blocking' : 'advisory',
      severity: shouldBlock ? 'error' : 'warning',
      decision: {
        effect: shouldBlock ? 'block' : 'warn',
        basis: shouldBlock ? 'license-graph-proven' : 'license-graph-advisory',
      },
    });
  }

  return {
    status: blocked > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'),
    lockfiles: composerLocks.length,
    packages: composerPkgs.length,
    blocked,
    advisory,
  };
}

function runComposerVexCheck(context, phpFiles, prefix, advisories, findings, notChecked) {
  const vexMod = typeof context.loadOptionalCore === 'function'
    ? context.loadOptionalCore('vex-reachability')
    : null;
  if (!vexMod || typeof vexMod.evaluateAdvisoryReachability !== 'function') {
    return { status: 'NOT_AVAILABLE', advisoriesEvaluated: 0, exploitable: 0, inTriage: 0, notAffected: 0 };
  }
  const list = Array.isArray(advisories) ? advisories : [];
  const vexFiles = phpFiles.map((f) => ({ path: f.relPath, content: f.content }));

  if (list.length === 0) {
    const idx = typeof vexMod.extractImportedSymbols === 'function' && vexFiles.length > 0
      ? vexMod.extractImportedSymbols(vexFiles)
      : { packages: new Map() };
    for (const nc of idx.notChecked || []) notChecked.push({ path: prefixRelPath(prefix, nc.file), reason: nc.reason });
    return {
      status: 'NO_ADVISORIES',
      importedPackages: idx.packages ? idx.packages.size : 0,
      advisoriesEvaluated: 0,
      exploitable: 0,
      inTriage: 0,
      notAffected: 0,
    };
  }

  const res = vexMod.evaluateAdvisoryReachability(vexFiles, list);
  for (const nc of res.notChecked || []) notChecked.push({ path: prefixRelPath(prefix, nc.file), reason: nc.reason });
  if (res.status === 'not_checked') {
    notChecked.push({ path: prefix || '.', reason: 'VEX reachability could not parse PHP sources' });
    return { status: 'NOT CHECKED', advisoriesEvaluated: list.length, exploitable: 0, inTriage: 0, notAffected: 0 };
  }

  for (const hit of res.findings || []) {
    if (hit.verdict === 'PASSED') continue;
    const isBlock = hit.verdict === 'BLOCKED';
    const site = Array.isArray(hit.callSites) && hit.callSites[0] ? hit.callSites[0] : null;
    findings.push({
      ruleId: 'composer-license-sca',
      prover: 'vex-reachability',
      file: prefixRelPath(prefix, (site && site.file) || 'composer.lock'),
      line: site && Number(site.line) >= 1 ? Math.floor(Number(site.line)) : 1,
      message: `${hit.id} (${hit.packageName}): ${hit.detail}`,
      suggestion: isBlock
        ? `Upgrade ${hit.packageName} to a patched release; vulnerable symbol is directly reachable.`
        : `Triage ${hit.id} in ${hit.packageName} and upgrade to a fixed Composer release.`,
      standing: isBlock ? 'blocking' : 'advisory',
      severity: isBlock ? 'error' : 'warning',
      decision: {
        effect: isBlock ? 'block' : 'warn',
        basis: isBlock ? 'vex-reachable-proven' : 'vex-triage-advisory',
      },
    });
  }

  const s = res.summary || {};
  return {
    status: res.verdict,
    advisoriesEvaluated: list.length,
    exploitable: s.exploitable || 0,
    inTriage: s.inTriage || 0,
    notAffected: s.notAffected || 0,
  };
}

function auditSinglePlugin(context, spec, prefix, options) {
  const pluginDir = spec.dir;
  const prevDir = spec.prevDir || null;
  const pluginName = spec.name || path.basename(pluginDir || 'plugin');
  const findings = [];
  const notChecked = [];
  let filesScanned = 0;
  let mode = 'static-audit';
  let diffSummary = null;

  let phpFiles = [];
  const maxFiles = Number.isInteger(options && options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : WP_AGENCY_MAX_FILES;
  const stats = {};
  try {
    phpFiles = context.collectRepoFiles(pluginDir, { extensions: ['.php'], notChecked, stats, maxFiles });
  } catch (err) {
    notChecked.push({ path: prefix || '.', reason: `collectRepoFiles failed: ${err.message}` });
  }

  if (prevDir) {
    mode = 'update-diff';
    const wpDiffMod = typeof context.loadOptionalCore === 'function'
      ? context.loadOptionalCore('wp-diff-auditor')
      : null;
    if (!wpDiffMod || typeof wpDiffMod.auditWordPressPluginDiff !== 'function') {
      notChecked.push({ path: prefix || '.', reason: 'wp-diff-auditor core module unavailable' });
    } else {
      const diffRes = wpDiffMod.auditWordPressPluginDiff(prevDir, pluginDir, { maxFiles });
      diffSummary = { verdict: diffRes.verdict, ...(diffRes.summary || {}) };
      filesScanned = Number(diffRes.summary && diffRes.summary.filesCompared) || phpFiles.length;
      if (diffRes.verdict === 'NOT_CHECKED') {
        notChecked.push({ path: prefix || '.', reason: diffRes.reason || 'update diff not checked' });
      }
      for (const hit of diffRes.findings || []) {
        findings.push(mapDiffFinding(hit, prefix));
      }
    }
  } else {
    filesScanned = phpFiles.length;
    if (phpFiles.length === 0 && notChecked.length === 0) {
      notChecked.push({ path: prefix || '.', reason: 'no .php files found in plugin directory' });
    }
    const astFor = typeof context.phpAstContext === 'function' ? context.phpAstContext(pluginDir, phpFiles) : () => ({});
    for (const file of phpFiles) {
      try {
        const res = context.analyzePhpSource(file.content, file.relPath, astFor(file.relPath));
        for (const hit of (res && res.findings) || []) {
          findings.push(mapAstFinding(hit, file.relPath, prefix));
        }
      } catch (err) {
        notChecked.push({ path: prefixRelPath(prefix, file.relPath), reason: `PHP analysis failed: ${err.message}` });
      }
    }
  }

  const licenseSummary = runComposerLicenseCheck(context, pluginDir, prefix, options, findings, notChecked);
  const advisories = spec.advisories || (options && options.advisories) || [];
  const vexSummary = runComposerVexCheck(context, phpFiles, prefix, advisories, findings, notChecked);

  const seenKeys = new Set();
  const dedupedFindings = [];
  for (const f of findings) {
    const key = REST_OPEN_RULES.has(f.ruleId)
      ? `rest-open|${f.file}|${f.line}`
      : `${f.ruleId}|${f.file}|${f.line}|${f.message}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    dedupedFindings.push(f);
  }

  const blockingFindings = dedupedFindings.filter((f) => f.decision && f.decision.effect === 'block');
  const advisoryFindings = dedupedFindings.filter((f) => !f.decision || f.decision.effect !== 'block');
  const verdict = classifyPluginVerdict(
    blockingFindings.length,
    advisoryFindings.length,
    notChecked.length,
    filesScanned,
  );
  const status = FLEET_STATUS[verdict] || 'NOT CHECKED';
  const remediation = buildPluginRemediation(status, blockingFindings, advisoryFindings, notChecked);
  const coverage = {
    phpFilesRead: filesScanned,
    filesNotRead: Number(stats.notRead) || 0,
    truncated: Boolean(stats.truncated),
    complete: !stats.truncated && notChecked.length === 0,
  };

  return {
    plugin: {
      name: pluginName,
      mode,
      status,
      verdict,
      filesScanned,
      blockingCount: blockingFindings.length,
      advisoryCount: advisoryFindings.length,
      notCheckedCount: notChecked.length,
      composerPackages: licenseSummary.packages || 0,
      coverage,
      diffSummary,
      licenseSummary,
      vexSummary,
      remediation,
    },
    findings: dedupedFindings,
    notChecked,
    filesScanned,
    coverage,
  };
}

function renderFleetSummaryTable(plugins) {
  const lines = [
    '## Multi-Site Plugin Fleet Summary',
    '',
    '| Plugin | Mode | Status | PHP Files | Blocking | Advisory | Composer Pkgs | Remediation |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const p of plugins) {
    lines.push(
      `| \`${escapeMdCell(p.name)}\` | \`${escapeMdCell(p.mode)}\` | **${escapeMdCell(p.status)}** `
      + `| ${p.filesScanned} | ${p.blockingCount} | ${p.advisoryCount} | ${p.composerPackages} `
      + `| ${escapeMdCell(p.remediation)} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function resolveTargets(context) {
  const opts = context && context.options && typeof context.options === 'object' ? context.options : {};
  const fleet = Array.isArray(opts.plugins) && opts.plugins.length > 0 ? opts.plugins : null;
  if (fleet) {
    return {
      isFleet: true,
      options: opts,
      targets: fleet.map((entry, idx) => ({
        name: String((entry && entry.name) || path.basename(String((entry && entry.dir) || `plugin-${idx + 1}`))),
        dir: entry && entry.dir,
        prevDir: (entry && entry.prevDir) || null,
        advisories: (entry && entry.advisories) || opts.advisories || [],
      })),
    };
  }
  const targetDir = (context && (context.targetDir || context.target)) || '';
  return {
    isFleet: false,
    options: opts,
    targets: [{
      name: String(opts.pluginName || opts.repo || path.basename(String(targetDir || 'plugin'))),
      dir: targetDir,
      prevDir: opts.prevDir || (context && context.prevDir) || null,
      advisories: opts.advisories || [],
    }],
  };
}

module.exports = definePack({
  id: PACK_ID,
  version: PACK_VERSION,
  name: PACK_NAME,
  run(context) {
    const { isFleet, options, targets } = resolveTargets(context);
    const allFindings = [];
    const allNotChecked = [];
    const plugins = [];
    let totalFilesScanned = 0;

    for (const spec of targets) {
      const prefix = isFleet ? spec.name : '';
      const result = auditSinglePlugin(context, spec, prefix, options);
      plugins.push(result.plugin);
      allFindings.push(...result.findings);
      allNotChecked.push(...result.notChecked);
      totalFilesScanned += result.filesScanned;
    }

    const counts = {
      safeToUpdate: plugins.filter((p) => p.status === 'Safe to Update').length,
      reviewRequired: plugins.filter((p) => p.status === 'Review Required').length,
      blocked: plugins.filter((p) => p.status === 'Blocked').length,
      notChecked: plugins.filter((p) => p.status === 'NOT CHECKED').length,
    };

    let verdict = 'PASSED';
    if (counts.blocked > 0) verdict = 'BLOCKED';
    else if (counts.notChecked > 0 || plugins.length === 0) verdict = 'NOT CHECKED';
    else if (counts.reviewRequired > 0) verdict = 'ADVISORY';

    const totalNotRead = plugins.reduce((n, p) => n + ((p.coverage && p.coverage.filesNotRead) || 0), 0);
    const anyTruncated = plugins.some((p) => Boolean(p.coverage && p.coverage.truncated));
    const coverage = {
      phpFilesRead: totalFilesScanned,
      filesNotRead: totalNotRead,
      truncated: anyTruncated,
      complete: !anyTruncated && allNotChecked.length === 0,
    };

    return {
      packId: PACK_ID,
      packVersion: PACK_VERSION,
      verdict,
      status: FLEET_STATUS[verdict] || 'NOT CHECKED',
      filesScanned: totalFilesScanned,
      coverage,
      findings: allFindings,
      notChecked: allNotChecked,
      fleetSummary: {
        totalPlugins: plugins.length,
        counts,
        plugins,
      },
      fleetTableMarkdown: renderFleetSummaryTable(plugins),
    };
  },
});
