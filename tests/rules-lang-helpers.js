'use strict';
/** Shared helper for tests/rules-lang-*.test.js: run one language's rules over one source file. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runLanguageChecks } = require('../src/core/universal-checker');

const EXT = { ruby: '.rb', php: '.php', csharp: '.cs', kotlin: '.kt', swift: '.swift' };

/** Every check recorded for `source` as the only file of a fresh project (a name filter narrows to one rule). */
function run(language, source, { rule, rel = `src/app${EXT[language]}` } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rules-lang-'));
  try {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    const checks = [];
    runLanguageChecks(language, root, { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } });
    return checks.filter((c) => !rule || c.name.startsWith(`${language}:${rule}:`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Failing checks (findings, info included) for a rule. */
const found = (language, source, rule, opts = {}) => run(language, source, { rule, ...opts }).filter((c) => c.passed === false);

module.exports = { run, found };
