/**
 * Rust module — unwrap(), panic!, todo!, unimplemented!, SQL built with
 * format!, unsafe blocks without a // SAFETY: comment.
 * Rules: src/core/language-rules/rust.js (run by src/core/universal-checker.js);
 * measured against reliability-corpus/language-recall/rust/ by
 * scripts/language-recall.js.
 */
const BaseModule = require('./base-module');
const { runLanguageChecks } = require('../core/universal-checker');

class RustModule extends BaseModule {
  constructor() { super('rust', 'Rust Checks — unwrap/panic/todo, SQL built with format!, unsafe blocks without a SAFETY comment'); }
  async run(result, config) { runLanguageChecks('rust', config.projectRoot, result); }
}

module.exports = RustModule;
