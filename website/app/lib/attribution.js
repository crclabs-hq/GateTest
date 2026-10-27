'use strict';
/**
 * Re-export shim. The `?ref=` channels and withRef() live in the engine at
 * src/core/attribution.js, so the CLI, the MCP server, the PR comment and the
 * website all attach the same attribution (Doctrine #4). Same pattern as
 * severity-map.js.
 */
module.exports = require('../../../src/core/attribution.js');
