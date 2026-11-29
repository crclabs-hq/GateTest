'use strict';

const fs = require('fs');
const path = require('path');
const { BoundedLru } = require('./bounded-lru');

/**
 * Source cache — lazily reads file contents the first time confidence
 * scoring asks for it, then reuses for subsequent lookups. Shared
 * across all TestResult instances in a single run via the runner.
 */
const SOURCE_CACHE_MAX_ENTRIES = 20000;
const SOURCE_CACHE_MAX_CHARS = 32 * 1024 * 1024; // characters of file text kept (one-byte strings: about this many bytes)

class SourceCache {
  constructor(projectRoot) {
    this.projectRoot = projectRoot || process.cwd();
    // Bounded: the hosted engine child has a 512 MB heap. A re-read after eviction returns the same text.
    this.cache = new BoundedLru({ maxEntries: SOURCE_CACHE_MAX_ENTRIES, maxWeight: SOURCE_CACHE_MAX_CHARS, weigh: (v) => (typeof v === 'string' ? v.length : 1) });
  }

  read(filePath) {
    if (!filePath) return null;
    const abs = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
    if (this.cache.has(abs)) return this.cache.get(abs);
    let content = null;
    try {
      // Bound by stat — don't load huge minified bundles
      const st = fs.statSync(abs);
      if (st.isFile() && st.size <= 2 * 1024 * 1024) {
        content = fs.readFileSync(abs, 'utf-8');
      }
    } catch {
      content = null;
    }
    this.cache.set(abs, content);
    return content;
  }
}

module.exports = { SourceCache, SOURCE_CACHE_MAX_ENTRIES, SOURCE_CACHE_MAX_CHARS };
