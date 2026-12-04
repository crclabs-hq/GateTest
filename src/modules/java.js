/**
 * Java module — regex line checks (universal-checker) + deterministic O(n) Java AST
 * security provers (`java-ast-prover.js` & `java-ast-owasp-prover.js`) covering all 11
 * OWASP Benchmark CWE classes plus XXE & unsafe deserialization.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const BaseModule = require('./base-module');
const { runLanguageChecks, collectLanguageFiles } = require('../core/universal-checker');
const { isPartialTree } = require('../core/tree-coverage');
const { repoRelative } = require('../core/repo-path');
const { isTestPath } = require('../core/test-paths');
const { scanJavaSource } = require('../core/java-ast-prover');
const { scanJavaOwaspSource } = require('../core/java-ast-owasp-prover');

const AST_CHECK_IDS = Object.freeze({
  'java-sql-injection': 'java:java-sql-injection',
  'java-command-injection': 'java:java-command-injection',
  'java-xxe-unsafe-parser': 'java:java-xxe-unsafe-parser',
  'java-unsafe-deserialization': 'java:java-unsafe-deserialization',
  'java-path-traversal': 'java:java-path-traversal',
  'java-xss': 'java:java-xss',
  'java-ldap-injection': 'java:java-ldap-injection',
  'java-xpath-injection': 'java:java-xpath-injection',
  'java-weak-cipher': 'java:java-weak-cipher',
  'java-weak-hash': 'java:java-weak-hash',
  'java-weak-random': 'java:java-weak-random',
  'java-insecure-cookie': 'java:java-insecure-cookie',
  'java-trust-boundary': 'java:java-trust-boundary',
});

class JavaModule extends BaseModule {
  constructor() {
    super('java', 'Java Checks — SQL/LDAP/XPath/CMD injection, XSS, XXE, deserialization, path traversal, weak crypto/hash/random, insecure cookies, trust boundary');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    runLanguageChecks('java', projectRoot, result, { incomplete: isPartialTree(config), incrementalFiles: config.incrementalFiles });

    let files = collectLanguageFiles(projectRoot, ['.java']);
    if (config.incrementalFiles instanceof Set && config.incrementalFiles.size > 0) {
      files = files.filter((f) => config.incrementalFiles.has(f));
    }
    if (Array.isArray(config.fileList) && config.fileList.length > 0) {
      const allowed = new Set(config.fileList.map((f) => (path.isAbsolute(f) ? f : path.resolve(projectRoot, f))));
      files = files.filter((f) => allowed.has(f));
    }

    for (const file of files) {
      const relPath = repoRelative(projectRoot, file);
      let content;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch (err) {
        result.addCheck(`java:not-checked:${relPath}`, false, {
          severity: 'warning', file: relPath,
          message: `[Java AST] File unreadable (NOT CHECKED): ${(err && err.code) || 'ERR_READ'}`,
        });
        continue;
      }
      const inTest = isTestPath(relPath);
      const seen = new Set();
      const combined = [...scanJavaSource(content, relPath).findings, ...scanJavaOwaspSource(content, relPath).findings];
      for (const f of combined) {
        const checkId = AST_CHECK_IDS[f.ruleId];
        if (!checkId) continue;
        const key = `${f.ruleId}:${f.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.addCheck(`${checkId}:${relPath}:${f.line}`, false, {
          severity: inTest ? 'info' : 'warning',
          file: relPath,
          line: f.line,
          message: `[Java AST] ${f.message} (${f.cwe})`,
          suggestion: f.suggestion,
        });
      }
    }
  }
}

module.exports = JavaModule;
