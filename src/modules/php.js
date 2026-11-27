'use strict';

/**
 * PHP module — language checks plus PHP 8.4 / WordPress AST/CFG security proving
 * (`wp-php:wpdb-sqli`, `wp-php:unauth-ajax-mutation`, `wp-php:rest-open-permission-callback`).
 */
const fs = require('fs');
const path = require('path');
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');
const { isPartialTree } = require('../core/tree-coverage');
const { isExcludedDir } = require('../core/walk-excludes');
const { repoRelative } = require('../core/repo-path');
const { analyzePhpWordPress } = require('../core/ast-php');

const MAX_FILES = 2000;
const MAX_FILE_BYTES = 1024 * 1024;

function readBoundedPhp(absPath) {
  let fd;
  try {
    fd = fs.openSync(absPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { skipped: 'not-file' };
    if (stat.size > MAX_FILE_BYTES) return { skipped: 'size-cap', size: stat.size };
    return { content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { skipped: 'read-error', reason: (err && (err.code || err.message)) || 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (err) {
        if (err && err.code !== 'EBADF') process.emitWarning(`php closeSync: ${err.code || err.message}`);
      }
    }
  }
}

function walkPhpFiles(rootDir) {
  const files = [];
  const skippedDirs = [];
  let capped = false;
  if (!rootDir || typeof rootDir !== 'string') return { files, skippedDirs: ['missing projectRoot'], capped };
  const stack = [rootDir];
  while (stack.length > 0 && !capped) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      skippedDirs.push(`${repoRelative(rootDir, dir) || '.'} (${(err && (err.code || err.message)) || 'unreadable'})`);
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!isExcludedDir(entry.name)) stack.push(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.php')) {
        if (files.length >= MAX_FILES) { capped = true; break; }
        files.push(path.join(dir, entry.name));
      }
    }
  }
  return { files, skippedDirs, capped };
}

class PhpModule extends BaseModule {
  constructor() {
    super('php', 'PHP Checks — eval, legacy mysql_, XSS, debug output, WordPress AST/CFG security');
  }

  async run(result, config) {
    const projectRoot = config && config.projectRoot;
    runLanguageChecks('php', projectRoot, result, { incomplete: isPartialTree(config) });
    this._runPhpAstChecks(projectRoot, result);
  }

  _runPhpAstChecks(projectRoot, result) {
    const { files, skippedDirs, capped } = walkPhpFiles(projectRoot);
    const seen = new Set();
    const skippedFiles = [];
    for (const absPath of files) {
      const relPath = repoRelative(projectRoot, absPath);
      const read = readBoundedPhp(absPath);
      if (read.skipped) {
        if (read.skipped !== 'not-file') skippedFiles.push(`${relPath} (${read.skipped})`);
        continue;
      }
      for (const f of analyzePhpWordPress(read.content, relPath).findings) {
        const key = `${relPath}:${f.line}:${f.rule}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.addCheck(f.rule, false, {
          severity: f.severity || 'error',
          file: relPath,
          line: f.line,
          message: f.message,
          fix: f.fix || f.suggestion,
          confidence: 0.95,
        });
      }
    }
    const reasons = [];
    if (capped) reasons.push(`reached ${MAX_FILES}-file PHP AST cap`);
    if (skippedDirs.length > 0) reasons.push(`${skippedDirs.length} unreadable dir(s): ${skippedDirs.slice(0, 3).join(', ')}`);
    if (skippedFiles.length > 0) reasons.push(`${skippedFiles.length} skipped file(s): ${skippedFiles.slice(0, 3).join(', ')}`);
    if (reasons.length > 0) {
      result.addCheck('php:ast-not-checked', false, {
        severity: 'info',
        notChecked: true,
        partial: true,
        message: `PHP/WordPress AST checks incomplete (${reasons.join('; ')})`,
      });
    }
  }
}

module.exports = PhpModule;
