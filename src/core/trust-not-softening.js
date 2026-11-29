'use strict';

const NOT_SOFTENING_CONFIG = Object.freeze({
  ignore: 'read through the ignore matcher, which an untrusted scan does not load (COMMITTED_SOFTENING.ignore); dead-code.js reads a plain-object alias that GateTestConfig does not carry',
  moduleTimeouts: 'a shorter timeout makes a module time out, which crashes it and closes the gate (fails closed)',
  reporting: 'where reports are written and which formats; changes no finding, severity or verdict',
  scanning: 'schema only: no engine code reads it',
  flaky: 'tuning of the flaky-test ledger, which an untrusted scan does not read at all (mod.untrusted)',
  retiredHosts: 'adds hosts the hardcoded-url module flags; can only add findings',
  owner: 'grants the licensed-module entitlement (more checks run); tracked as its own audit finding, never lowers a result',
  explorer: 'names a probe URL for the live modules; adds checks, lowers nothing',
  liveCrawler: 'names a probe URL for the live modules; adds checks, lowers nothing',
  targetUrl: 'names a probe URL for the live modules; adds checks, lowers nothing',
  webUrl: 'names a probe URL for the live modules; adds checks, lowers nothing',
  wpUrl: 'names a probe URL for the WordPress modules; adds checks, lowers nothing',
});

module.exports = { NOT_SOFTENING_CONFIG };
