#!/usr/bin/env node
'use strict';

// ── `npm run chatlog` — export this session's chat history for handoff ──
//
// Every account handoff ships its chat history (Craig, 2026-10-19): the next
// account reads the conversation instead of burning tokens crawling for
// answers. This CLI turns the session's own transcript into
// `docs/handoff/CHATLOG_<dates>_<account>.md`.
//
//   npm run chatlog -- --account ccantynz            newest transcript -> docs/handoff/
//   npm run chatlog -- --account x --stdout          print instead of writing
//   npm run chatlog -- --account x --transcript <p>  a specific .jsonl (repeatable)
//   npm run chatlog -- --account x --max-claude <n>  reply trim length (default 700)
//   npm run chatlog -- --account x --out <path>      write somewhere else
//
// --account defaults to LEDGER.json `accounts.current` if that field ever
// exists; today it does not, so the flag is required. Never exits 0 without
// having exported a conversation: no transcript, or no conversation in it,
// is exit 1 with a named error (doctrine #1).
//
// After writing, link the file from the handoff note: tests/chatlog.test.js
// refuses a HANDOFF_*.md that names no existing CHATLOG_*.md.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_MAX_CLAUDE_CHARS,
  chatlogFilename,
  parseTranscript,
  renderChatlog,
} = require('./lib/chatlog');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'docs', 'handoff', 'LEDGER.json');

const USAGE = [
  'usage: npm run chatlog -- --account <name> [--transcript <file.jsonl>]... [--stdout]',
  '                          [--max-claude <chars>] [--out <path>] [--platform <n>] [--user <n>]',
  '',
].join('\n');

const VALUE_FLAGS = new Set(['account', 'transcript', 'max-claude', 'out', 'platform', 'user']);
const BOOL_FLAGS = new Set(['stdout', 'help']);

/** @returns {{opts: object, transcripts: string[], error?: string}} */
function parseArgs(argv) {
  const opts = {};
  const transcripts = [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)$/.exec(argv[i]);
    const name = m && m[1];
    if (name && BOOL_FLAGS.has(name)) opts[name] = true;
    else if (name && VALUE_FLAGS.has(name)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) {
        return { opts, transcripts, error: `--${name} needs a value` };
      }
      if (name === 'transcript') transcripts.push(value);
      else opts[name] = value;
    } else {
      return { opts, transcripts, error: `unknown argument: ${argv[i]}` };
    }
  }
  return { opts, transcripts };
}

function ledgerAccount() {
  try {
    const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    const current = ledger.accounts && ledger.accounts.current;
    return typeof current === 'string' && current !== '' ? current : null;
  } catch {
    return null;
  }
}

function newestJsonl(dir) {
  let newest = null;
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    const p = path.join(dir, f);
    const mtime = fs.statSync(p).mtimeMs;
    if (newest === null || mtime > newest.mtime) newest = { path: p, mtime };
  }
  return newest;
}

/** This project's newest transcript; else the newest under any project. */
function discoverTranscript() {
  const base = path.join(os.homedir(), '.claude', 'projects');
  const own = newestJsonl(path.join(base, process.cwd().replace(/[^A-Za-z0-9]/g, '-')));
  if (own !== null) return own.path;
  let newest = null;
  let dirs = [];
  try {
    dirs = fs.readdirSync(base);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const found = newestJsonl(path.join(base, d));
    if (found !== null && (newest === null || found.mtime > newest.mtime)) newest = found;
  }
  return newest === null ? null : newest.path;
}

function fail(message) {
  process.stderr.write(`chatlog: ${message}\n`);
  return 1;
}

function readEvents(transcripts) {
  const events = [];
  const sessionIds = [];
  for (const p of transcripts) {
    const parsed = parseTranscript(fs.readFileSync(p, 'utf8'));
    events.push(...parsed.events);
    sessionIds.push(path.basename(p, '.jsonl'));
    process.stderr.write(`chatlog: ${p} — ${parsed.events.length} message(s)\n`);
  }
  events.sort((a, b) => a.at.localeCompare(b.at));
  return { events, sessionIds };
}

function main(argv) {
  const { opts, transcripts, error } = parseArgs(argv);
  if (error) return fail(error);
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const account = opts.account || ledgerAccount();
  if (!account) {
    return fail('--account is required (docs/handoff/LEDGER.json has no accounts.current)');
  }
  const maxClaude = opts['max-claude'] === undefined
    ? DEFAULT_MAX_CLAUDE_CHARS
    : Number(opts['max-claude']);
  if (!Number.isInteger(maxClaude) || maxClaude < 1) {
    return fail('--max-claude must be a positive integer');
  }
  if (transcripts.length === 0) {
    const found = discoverTranscript();
    if (found === null) {
      return fail('no transcript found under ~/.claude/projects and none passed with --transcript');
    }
    transcripts.push(found);
  }
  let read;
  try {
    read = readEvents(transcripts);
  } catch (err) {
    return fail(`cannot read transcript: ${err.message}`);
  }
  if (read.events.length === 0) return fail('the transcript(s) held no conversation to export');

  const meta = {
    platform: opts.platform || 'GateTest',
    account,
    userName: opts.user || 'Craig',
    sessionIds: read.sessionIds,
  };
  const markdown = renderChatlog(meta, read.events, maxClaude);
  if (opts.stdout) {
    process.stdout.write(markdown);
    return 0;
  }
  const today = new Date().toISOString().slice(0, 10);
  const out = opts.out
    || path.join(ROOT, 'docs', 'handoff', chatlogFilename(read.events, account, today));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, markdown);
  process.stderr.write(`chatlog: wrote ${out}\n`);
  process.stderr.write(
    'chatlog: link it from the handoff note — a HANDOFF_*.md that names no CHATLOG_*.md fails the suite\n',
  );
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, parseArgs };
