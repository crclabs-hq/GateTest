#!/usr/bin/env node
'use strict';
// Codex CLI hook entry: `node hook.js PreToolUse|Stop`, payload on stdin.
require('../lib/runner').main(require('./protocol'));
