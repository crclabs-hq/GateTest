/**
 * Python module — pattern-based checks for eval/exec, bare-except,
 * mutable defaults, SQL concatenation, pickle loads, etc.
 * Rules: src/core/language-rules/python.js (run by src/core/universal-checker.js);
 * measured against reliability-corpus/language-recall/python/ by
 * scripts/language-recall.js.
 */
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');
const { isPartialTree } = require('../core/tree-coverage');

class PythonModule extends BaseModule {
  constructor() { super('python', 'Python Checks — eval/exec, SQL and shell injection, unsafe YAML and pickle, bare-except, mutable defaults'); }
  async run(result, config) { runLanguageChecks('python', config.projectRoot, result, { incomplete: isPartialTree(config) }); }
}

module.exports = PythonModule;
