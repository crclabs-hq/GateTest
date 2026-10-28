#!/usr/bin/env node
'use strict';
// Cursor hook entry: `node hook.js beforeShellExecution|stop`, payload on stdin.
require('../lib/runner').main(require('./protocol'));
