/**
 * Go module — ignored errors, panics, SQL built with Sprintf, TLS verification
 * off, servers without timeouts, defer in loops, goroutine hygiene.
 * Rules: src/core/language-rules/go.js (run by src/core/universal-checker.js);
 * measured against reliability-corpus/language-recall/go/ by
 * scripts/language-recall.js.
 */
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');

class GoModule extends BaseModule {
  constructor() { super('go', 'Go Checks — ignored errors, panics, SQL built with Sprintf, TLS verification off, servers without timeouts, defer in loops'); }
  async run(result, config) { runLanguageChecks('go', config.projectRoot, result); }
}

module.exports = GoModule;
