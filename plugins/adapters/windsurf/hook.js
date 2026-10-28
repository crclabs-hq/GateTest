#!/usr/bin/env node
'use strict';
// Windsurf Cascade hook entry: `node hook.js pre_run_command|pre_write_code`, payload on stdin.
require('../lib/runner').main(require('./protocol'));
