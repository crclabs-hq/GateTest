/**
 * Java module — SQL concatenation, empty catches, unsafe deserialization,
 * ECB ciphers, String ==, broad catches, printStackTrace.
 * Rules: src/core/language-rules/java.js (run by src/core/universal-checker.js);
 * measured against reliability-corpus/language-recall/java/ by
 * scripts/language-recall.js.
 */
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');
const { isPartialTree } = require('../core/tree-coverage');

class JavaModule extends BaseModule {
  constructor() { super('java', 'Java Checks — SQL concatenation, empty catches, unsafe deserialization, ECB ciphers, String ==, broad catches'); }
  async run(result, config) { runLanguageChecks('java', config.projectRoot, result, { incomplete: isPartialTree(config) }); }
}

module.exports = JavaModule;
