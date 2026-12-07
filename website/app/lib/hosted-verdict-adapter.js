'use strict';

/**
 * Hosted amber partial-verdict adapter (ADR-029, GT-F.266).
 *
 * Bridges src/core/hosted-amber-verdict.js with website scan results while
 * routing every customer-facing reason and file path through not-checked-copy.js
 * so no internal paths or raw engine text leave the server.
 */

const {
  classifyHostedVerdict,
  formatHostedVerdictSummary,
  VERDICT_TONES,
  VERDICT_STATES,
} = require('../../../src/core/hosted-amber-verdict');
const {
  customerReason,
  customerNotChecked,
  customerCoverageReason,
  stripWorkRoot,
  leaksInternals,
  isFindingFilePath,
} = require('./not-checked-copy');

const PAID_TIERS = new Set(['quick', 'full', 'scan_fix', 'forensic', 'continuous']);

function sanitizeCheckName(raw, workspaceRoot) {
  const trimmed = stripWorkRoot(String(raw || '').trim(), workspaceRoot);
  if (!trimmed || leaksInternals(trimmed) || /(?:^|\/)(?:var|opt|etc|srv|tmp)\/|ECONN|ENOENT|DATABASE_URL|GITHUB_TOKEN/i.test(trimmed)) {
    return 'unnamed check';
  }
  return trimmed.slice(0, 80);
}

function sanitizeUnreadPaths(rawList, workspaceRoot) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  for (const entry of rawList) {
    const raw = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' && typeof entry.path === 'string' ? entry.path : '');
    if (!raw) continue;
    const stripped = stripWorkRoot(raw.trim(), workspaceRoot);
    if (stripped && isFindingFilePath(stripped)) out.push(stripped);
  }
  return out;
}

function collectNotCheckedItems(scanResult, notCheckedModules, workspaceRoot) {
  const items = [];
  const seenNames = new Set();
  const pushItem = (name, reason, code) => {
    const cleanName = String(name || '').trim() || 'unnamed check';
    const key = `${cleanName}|${code || ''}`;
    if (seenNames.has(key)) return;
    seenNames.add(key);
    items.push({ name: cleanName, reason, ...(code ? { code } : {}) });
  };

  if (Array.isArray(notCheckedModules)) {
    for (const m of notCheckedModules) {
      if (!m || typeof m !== 'object') continue;
      pushItem(m.name, customerNotChecked(m), m.skipReason || 'not_checked');
    }
  }

  const modules = Array.isArray(scanResult && scanResult.modules) ? scanResult.modules : [];
  for (const m of modules) {
    if (!m || typeof m !== 'object') continue;
    if (m.crashed) {
      pushItem(m.name, customerReason(String(m.crashed), m.name, 'failed'), 'crashed');
    } else if (m.notChecked && !seenNames.has(`${String(m.name || '')}|${m.skipReason || 'not_checked'}`)) {
      pushItem(m.name, customerNotChecked(m), m.skipReason || 'not_checked');
    }
  }

  const deferred = scanResult && scanResult.engineMeta && Array.isArray(scanResult.engineMeta.deferred)
    ? scanResult.engineMeta.deferred
    : [];
  for (const d of deferred) {
    if (d && typeof d.module === 'string' && /^budget \d+s/.test(String(d.reason || ''))) {
      pushItem(d.module, 'time budget reached before check started', 'budget');
    }
  }

  if (Array.isArray(scanResult && scanResult.notCheckedItems)) {
    for (const entry of scanResult.notCheckedItems) {
      if (typeof entry === 'string' && entry.trim()) {
        const cleanName = sanitizeCheckName(entry, workspaceRoot);
        pushItem(cleanName, '', 'not_checked');
      } else if (entry && typeof entry === 'object') {
        const cleanName = sanitizeCheckName(entry.name || entry.module || entry.check || entry.id, workspaceRoot);
        const rawWhy = typeof entry.reason === 'string' ? entry.reason.trim() : '';
        const safeWhy = rawWhy ? customerReason(stripWorkRoot(rawWhy, workspaceRoot), cleanName, undefined, entry.code) : '';
        pushItem(cleanName, safeWhy, entry.code || null);
      }
    }
  }

  const unreadPaths = collectUnreadPaths(scanResult, workspaceRoot);
  if (scanResult && scanResult.coverageTruncated === true && unreadPaths.length === 0) {
    const covText = scanResult.coverageReason
      ? customerCoverageReason(scanResult.coverageReason)
      : 'only part of the repository was read';
    pushItem('Repository file coverage', covText, 'file_cap');
  }

  const u = scanResult && scanResult.unreadFiles;
  if (u && typeof u === 'object' && !Array.isArray(u) && unreadPaths.length === 0) {
    const oversize = (Number.isInteger(u.oversize) && u.oversize > 0 ? u.oversize : 0)
      + (Number.isInteger(u.unspecified) && u.unspecified > 0 ? u.unspecified : 0);
    if (oversize > 0) {
      pushItem('Oversize files', `${oversize} file${oversize === 1 ? '' : 's'} over the per-file read limit not read`, 'oversize');
    }
  }

  return { items, unreadPaths };
}

function collectUnreadPaths(scanResult, workspaceRoot) {
  if (!scanResult || typeof scanResult !== 'object') return [];
  const raw = [];
  if (Array.isArray(scanResult.unreadPaths)) raw.push(...scanResult.unreadPaths);
  if (Array.isArray(scanResult.unreadFiles)) raw.push(...scanResult.unreadFiles);
  if (scanResult.changedUnread && Array.isArray(scanResult.changedUnread.paths)) raw.push(...scanResult.changedUnread.paths);
  if (scanResult.readCoverage && Array.isArray(scanResult.readCoverage.unreadPaths)) raw.push(...scanResult.readCoverage.unreadPaths);
  return sanitizeUnreadPaths(raw, workspaceRoot);
}

function resolveBlockingCount(scanResult, verdict) {
  if (verdict && typeof verdict === 'object') {
    if (verdict.state === 'failure') {
      const count = verdict.attributed ? verdict.blockingInChange : verdict.blocking;
      return Math.max(1, Number(count) || 0);
    }
    return 0;
  }
  if (scanResult && typeof scanResult.blockingCount === 'number') return Math.max(0, Math.floor(scanResult.blockingCount));
  if (scanResult && scanResult.findingSummary && typeof scanResult.findingSummary.blocking === 'number') {
    return Math.max(0, Math.floor(scanResult.findingSummary.blocking));
  }
  if (scanResult && scanResult.engineMeta && scanResult.engineMeta.gateStatus === 'BLOCKED') return 1;
  return 0;
}

function resolveApplicableChecks(scanResult, notCheckedCount) {
  if (scanResult && typeof scanResult.applicableChecks === 'number' && Number.isFinite(scanResult.applicableChecks)) {
    return Math.max(0, Math.floor(scanResult.applicableChecks));
  }
  const modules = Array.isArray(scanResult && scanResult.modules) ? scanResult.modules : [];
  const deferred = scanResult && scanResult.engineMeta && Array.isArray(scanResult.engineMeta.deferred)
    ? scanResult.engineMeta.deferred.filter((d) => d && /^budget \d+s/.test(String(d.reason || ''))).length
    : 0;
  if (modules.length > 0 || deferred > 0) return modules.length + deferred;
  return notCheckedCount > 0 ? notCheckedCount : 0;
}

function isPaidScanOf(scanResult, opts) {
  if (opts && typeof opts.isPaidScan === 'boolean') return opts.isPaidScan;
  if (scanResult && typeof scanResult.isPaidScan === 'boolean') return scanResult.isPaidScan;
  if (scanResult && scanResult.paid === true && typeof scanResult.tier === 'string') {
    return PAID_TIERS.has(scanResult.tier.toLowerCase());
  }
  return false;
}

/**
 * Classify a GateTest hosted scan result into green / amber / red via
 * src/core/hosted-amber-verdict.js with all customer text safely routed.
 */
function classifyScanHostedVerdict(scanResult, opts = {}) {
  const safe = scanResult && typeof scanResult === 'object' ? scanResult : {};
  const workspaceRoot = opts && typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : undefined;
  const { items, unreadPaths } = collectNotCheckedItems(safe, opts.notCheckedModules, workspaceRoot);
  const blockingCount = resolveBlockingCount(safe, opts.verdict);
  const applicableChecks = resolveApplicableChecks(safe, items.length);
  const isPaidScan = isPaidScanOf(safe, opts);

  return classifyHostedVerdict({
    blockingCount,
    applicableChecks,
    notCheckedItems: items,
    unreadFiles: unreadPaths,
    isPaidScan,
  });
}

/** Format a classified hosted verdict via src/core/hosted-amber-verdict.js. */
function formatHostedVerdict(hostedVerdict) {
  return formatHostedVerdictSummary(hostedVerdict);
}

/**
 * Customer-safe serializer for a hosted verdict object (closed key set, all
 * reasons routed through customerReason, all unread paths workspace-stripped).
 */
function customerHostedVerdict(input, opts = {}) {
  const safe = input && typeof input === 'object' ? input : {};
  const workspaceRoot = opts && typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : undefined;
  const rawItems = Array.isArray(safe.notCheckedItems)
    ? safe.notCheckedItems
    : (Array.isArray(safe.notCheckedReasons) ? safe.notCheckedReasons : []);
  const sanitizedItems = rawItems
    .filter((entry) => entry !== null && entry !== undefined)
    .map((entry) => {
      if (typeof entry === 'string') {
        const cleanName = sanitizeCheckName(entry, workspaceRoot);
        return cleanName ? { name: cleanName, reason: '' } : null;
      }
      if (typeof entry !== 'object') return null;
      const name = sanitizeCheckName(entry.name || entry.module || entry.check || entry.id, workspaceRoot);
      const rawWhy = typeof entry.reason === 'string' ? entry.reason.trim() : '';
      const code = typeof entry.code === 'string' && entry.code.trim() ? entry.code.trim() : null;
      const reason = rawWhy ? customerReason(stripWorkRoot(rawWhy, workspaceRoot), name, undefined, code) : '';
      return { name, reason, ...(code ? { code } : {}) };
    })
    .filter(Boolean);
  const unreadFiles = sanitizeUnreadPaths(safe.unreadFiles, workspaceRoot);
  const classified = classifyHostedVerdict({
    blockingCount: typeof safe.blockingCount === 'number' ? safe.blockingCount : 0,
    applicableChecks: typeof safe.applicableChecks === 'number' ? safe.applicableChecks : 0,
    notCheckedItems: sanitizedItems,
    unreadFiles,
    isPaidScan: Boolean(safe.isPaidScan),
  });
  return {
    ...classified,
    formattedSummary: formatHostedVerdictSummary(classified),
  };
}

/**
 * PR comment lines for an amber paid scan with unread files & free re-scan
 * offer (empty when no free re-scan offer applies).
 */
function amberCommentLines(hostedVerdict) {
  if (!hostedVerdict || hostedVerdict.tone !== VERDICT_TONES.AMBER) return [];
  if (!hostedVerdict.freeRescanOffered || !hostedVerdict.freeRescanOffer) return [];
  const out = [];
  if (hostedVerdict.unreadFileCount > 0 && Array.isArray(hostedVerdict.unreadFiles)) {
    out.push(`> **Unread files (${hostedVerdict.unreadFileCount}):** ${hostedVerdict.unreadFiles.slice(0, 10).map((p) => `\`${p}\``).join(', ')}${hostedVerdict.unreadFileCount > 10 ? ` (+${hostedVerdict.unreadFileCount - 10} more)` : ''}`);
  }
  out.push(`> **Free re-scan offered:** ${hostedVerdict.freeRescanOffer.actionLabel} — ${hostedVerdict.freeRescanOffer.credits} credit, valid ${hostedVerdict.freeRescanOffer.validDays} days.`);
  return out;
}

module.exports = {
  VERDICT_TONES,
  VERDICT_STATES,
  classifyScanHostedVerdict,
  formatHostedVerdict,
  customerHostedVerdict,
  amberCommentLines,
};
