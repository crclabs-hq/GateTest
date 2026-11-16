/**
 * C# module — Console.WriteLine in libraries, empty/broad catches.
 * See src/core/universal-checker.js for pattern definitions.
 */
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');
const { isPartialTree } = require('../core/tree-coverage');

class CSharpModule extends BaseModule {
  constructor() { super('csharp', 'C# Checks — Console.WriteLine, empty catches'); }
  async run(result, config) { runLanguageChecks('csharp', config.projectRoot, result, { incomplete: isPartialTree(config) }); }
}

module.exports = CSharpModule;
