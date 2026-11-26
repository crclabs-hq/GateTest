#!/usr/bin/env node
'use strict';

/**
 * GateTest Local Language Server Protocol (LSP) entrypoint.
 *
 * Launches the offline, zero-egress AST/CFG security diagnostics server over
 * stdio (`Content-Length` framed JSON-RPC 2.0) for VS Code, Cursor, Windsurf,
 * Neovim, and Zed.
 */

const { startStdioLspServer } = require('../src/core/lsp-server');

startStdioLspServer(process.stdin, process.stdout);
