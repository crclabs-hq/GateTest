#!/usr/bin/env node
'use strict';
// Gemini CLI hook entry: `node hook.js BeforeTool|AfterAgent`, payload on stdin.
require('../lib/runner').main(require('./protocol'));
