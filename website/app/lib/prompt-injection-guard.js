'use strict';

// Re-export shim — the canonical prompt-injection guard lives at
// src/core/prompt-injection-guard.js (GT-F.268 / KI 206, Doctrine 4).
module.exports = require('../../../src/core/prompt-injection-guard.js');
