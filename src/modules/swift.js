/**
 * Swift module — fatalError, try!, force-unwrap, print in libraries.
 * See src/core/universal-checker.js for pattern definitions.
 */
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');
const { isPartialTree } = require('../core/tree-coverage');

class SwiftModule extends BaseModule {
  constructor() { super('swift', 'Swift Checks — fatalError, try!, force-unwrap'); }
  async run(result, config) { runLanguageChecks('swift', config.projectRoot, result, { incomplete: isPartialTree(config) }); }
}

module.exports = SwiftModule;
