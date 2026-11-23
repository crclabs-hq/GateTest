'use strict';

// A module config for a DIFF run in which every file under `root` is new or changed — what a pull request
// that adds the migrations looks like to the engine (the runner's `_incrementalFiles`). Without it a
// scan is whole-repo, where applied migrations are advisory (src/core/migration-history.js).
const fs = require('fs');
const path = require('path');

function listFiles(dir, base, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(abs, base, out);
    else out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out;
}

function diffConfig(root, changed) {
  return { projectRoot: root, _incrementalFiles: new Set(changed || listFiles(root, root, [])) };
}

module.exports = { diffConfig };
