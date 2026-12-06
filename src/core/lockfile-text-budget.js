'use strict';

/**
 * Dedicated per-scan lockfile-text retention budget (GT-F.313 / KI 256).
 *
 * Keeps total retained lockfile text bounded to 48 MiB per scan independently
 * of general source-file retention, while preserving three-state honesty:
 * any lockfile that would overflow the budget is never silently truncated and
 * is explicitly reported as `not_checked` with a human-readable "not checked"
 * notice naming every skipped lockfile.
 *
 * Zero dependencies; designed to plug directly into tar/archive readers via
 * `admit(relPath, byteLength)` and `summary()`.
 */

const MIB = 1024 * 1024;
const KIB = 1024;

const DEFAULT_LOCKFILE_BUDGET_BYTES = 48 * MIB;

const KNOWN_LOCKFILE_BASENAMES = Object.freeze([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'poetry.lock',
  'uv.lock',
  'Cargo.lock',
  'composer.lock',
  'Gemfile.lock',
  'go.sum',
  'Podfile.lock',
  'Pipfile.lock',
  'mix.lock',
  'flake.lock',
]);

const KNOWN_LOCKFILE_SET = new Set(KNOWN_LOCKFILE_BASENAMES);

/** Format a byte cap cleanly (e.g. "48 MiB", "512 KiB", or "100 B"). */
function formatCapLabel(bytes) {
  if (bytes % MIB === 0) return `${bytes / MIB} MiB`;
  if (bytes % KIB === 0) return `${bytes / KIB} KiB`;
  return `${bytes} B`;
}

/**
 * Return true iff the final path segment of `relPath` is a known lockfile
 * basename. Matches exact path segments rather than substrings so paths like
 * `docs/package-lock.json.md`, `my-yarn.lock`, or `yarn.lock/readme.txt`
 * are never misclassified as lockfiles.
 */
function isLockfilePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\0')) {
    return false;
  }
  const segments = relPath.split(/[\\/]/);
  const basename = segments[segments.length - 1];
  if (!basename) return false;
  return KNOWN_LOCKFILE_SET.has(basename);
}

/** Validate the configured cap in bytes; throws RangeError on invalid input. */
function validateCapBytes(maxBytes) {
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  ) {
    throw new RangeError(
      `Invalid lockfile text budget cap: expected a positive safe integer, got ${String(maxBytes)}`,
    );
  }
  return maxBytes;
}

/** Validate a candidate entry's byte length; throws RangeError on invalid input. */
function validateByteLength(byteLength) {
  if (
    typeof byteLength !== 'number' ||
    !Number.isFinite(byteLength) ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0
  ) {
    throw new RangeError(
      `Invalid byteLength: expected a non-negative safe integer, got ${String(byteLength)}`,
    );
  }
  return byteLength;
}

/** Build the explicit "not checked" summary notice when any lockfile was skipped. */
function buildNotCheckedNotice(truncatedFiles, capBytes) {
  if (truncatedFiles.length === 0) return null;
  const count = truncatedFiles.length;
  const noun = count === 1 ? 'lockfile' : 'lockfiles';
  const names = truncatedFiles.map((entry) => entry.path).join(', ');
  return `Lockfile text budget (${formatCapLabel(capBytes)}) exceeded: ${count} ${noun} not checked (${names}).`;
}

/** Evaluate one archive entry against the lockfile-text budget state. */
function admitEntry(state, relPath, byteLength) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new RangeError('Invalid relPath: expected a non-empty string');
  }
  const size = validateByteLength(byteLength);
  const remainingBytes = state.capBytes - state.usedBytes;

  if (!isLockfilePath(relPath)) {
    return { admitted: true, countedAsLockfile: false, remainingBytes };
  }

  if (size <= remainingBytes) {
    state.usedBytes += size;
    state.admittedFiles.push({ path: relPath, byteLength: size });
    return {
      admitted: true,
      countedAsLockfile: true,
      remainingBytes: state.capBytes - state.usedBytes,
    };
  }

  const reason = `lockfile_text_budget_exceeded (${state.capLabel} cap)`;
  state.truncatedFiles.push({
    path: relPath,
    byteLength: size,
    status: 'not_checked',
    reason,
  });
  return {
    admitted: false,
    countedAsLockfile: true,
    status: 'not_checked',
    reason,
    remainingBytes,
  };
}

/** Build an immutable snapshot summary of the lockfile-text budget state. */
function buildSummary(state) {
  const truncatedCopy = state.truncatedFiles.map((entry) => ({ ...entry }));
  return {
    capBytes: state.capBytes,
    usedBytes: state.usedBytes,
    remainingBytes: state.capBytes - state.usedBytes,
    admittedFiles: state.admittedFiles.map((entry) => ({ ...entry })),
    truncatedFiles: truncatedCopy,
    status: truncatedCopy.length > 0 ? 'not_checked' : 'ok',
    notCheckedNotice: buildNotCheckedNotice(truncatedCopy, state.capBytes),
  };
}

/**
 * Create a stateful per-scan lockfile-text budget tracker.
 *
 * Non-lockfile paths are admitted without touching the lockfile budget.
 * Lockfiles that fit within the remaining budget deduct from it.
 * Lockfiles that exceed the remaining budget are refused with `status: 'not_checked'`
 * and recorded for the final `summary()` report.
 */
function createLockfileTextBudget(options = {}) {
  if (typeof options !== 'object' || options === null) {
    throw new RangeError('Lockfile text budget options must be an object');
  }
  const capBytes = validateCapBytes(
    options.maxBytes === undefined ? DEFAULT_LOCKFILE_BUDGET_BYTES : options.maxBytes,
  );
  const state = {
    capBytes,
    capLabel: formatCapLabel(capBytes),
    usedBytes: 0,
    admittedFiles: [],
    truncatedFiles: [],
  };
  return {
    admit: (relPath, byteLength) => admitEntry(state, relPath, byteLength),
    summary: () => buildSummary(state),
  };
}

module.exports = {
  DEFAULT_LOCKFILE_BUDGET_BYTES,
  KNOWN_LOCKFILE_BASENAMES,
  isLockfilePath,
  createLockfileTextBudget,
};
