/**
 * Kotlin module — !! not-null assertions, TODO(), println.
 * See src/core/universal-checker.js for pattern definitions.
 */
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');
const { isPartialTree } = require('../core/tree-coverage');

class KotlinModule extends BaseModule {
  constructor() { super('kotlin', 'Kotlin Checks — !!, TODO(), println'); }
  async run(result, config) { runLanguageChecks('kotlin', config.projectRoot, result, { incomplete: isPartialTree(config) }); }
}

module.exports = KotlinModule;
