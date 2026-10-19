'use strict';

// ── Chat-log export: the conversation half of an account handoff ──────
//
// Craig, 2026-10-19: "chat history should always be included for context."
// A handoff note says WHAT is open; the chat log says WHY — the decisions,
// the order, the exact words. This module turns a session's own transcript
// (~/.claude/projects/<project>/<session>.jsonl) into a committed digest:
// the user's messages word for word, Claude's replies cut to their opening,
// tool calls and harness envelopes dropped, secrets redacted.
//
// Ported from Tallrig (scripts/lib/chatlog.ts). Pure: no I/O. The CLI is
// scripts/chatlog.js; the enforcement is tests/chatlog.test.js. Design:
// docs/plans/HANDOFF_CHATLOG_DESIGN_2026-10-19.md.

/** Characters a Claude reply is cut to (at a line or sentence boundary). */
const DEFAULT_MAX_CLAUDE_CHARS = 700;

/** A user message longer than this is cut too (pasted blobs, not prose). */
const MAX_USER_CHARS = 6000;

// ── Transcript parsing ────────────────────────────────────────────────

/** Harness-authored user-entry bodies that carry no words from the user. */
const HARNESS_PREFIXES = [
  '<session-context',
  '<system-reminder',
  '<local-command',
  '<command-',
  '<task-notification',
  '<cross-session-message',
  '[Request interrupted',
  'Caveat:',
  'Stop hook feedback',
  'Another Claude session sent',
  'This session is being continued',
  'Continue from where you left off',
];

const SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const WAKE_TRIGGER_MESSAGE = /<message\b([^>]*\btrigger="true"[^>]*)>([\s\S]*?)<\/message>/g;

function unescapeXml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function wakeTriggerText(trimmed) {
  const parts = [];
  for (const m of trimmed.matchAll(WAKE_TRIGGER_MESSAGE)) {
    const attrs = m[1] || '';
    const inner = (m[2] || '').trim();
    // Only a human's message is the user talking; system/agent triggers
    // (spawn briefs, peer-session posts) are context, not conversation.
    if (/\bfrom="(?:system|agent)"/.test(attrs)) continue;
    if (inner !== '') parts.push(unescapeXml(inner).trim());
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/**
 * The user's words out of one user-entry body. A plain typed message comes
 * back as-is (with any embedded system-reminder block stripped); a harness
 * `<wake>` envelope yields the human trigger message(s) inside it; a
 * pure-harness body yields null.
 */
function extractUserText(body) {
  const trimmed = String(body).replace(SYSTEM_REMINDER_BLOCK, '').trim();
  if (trimmed === '') return null;
  for (const prefix of HARNESS_PREFIXES) {
    if (trimmed.startsWith(prefix)) return null;
  }
  if (trimmed.includes('<wake ') || trimmed.startsWith('<wake>')) {
    return wakeTriggerText(trimmed);
  }
  return trimmed;
}

/** True when the tool call is one whose text the user actually sees. */
function isUserVisibleReplyTool(name) {
  return /(?:^|__)(?:reply|post_message)$/.test(name);
}

function userEntryText(content) {
  let bodies;
  if (typeof content === 'string') bodies = [content];
  else if (Array.isArray(content)) {
    // Tool results also arrive as user entries; only text items count.
    bodies = content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text);
  } else return null;
  const texts = bodies.map(extractUserText).filter((t) => t !== null);
  return texts.length > 0 ? texts.join('\n') : null;
}

function assistantEntryEvents(content, at, textEvents, replyEvents) {
  for (const item of content) {
    if (!item) continue;
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim() !== '') {
      textEvents.push({ kind: 'claude', at, text: item.text.trim() });
    }
    if (
      item.type === 'tool_use' &&
      typeof item.name === 'string' &&
      isUserVisibleReplyTool(item.name) &&
      item.input &&
      typeof item.input.text === 'string' &&
      item.input.text.trim() !== ''
    ) {
      replyEvents.push({ kind: 'claude', at, text: item.input.text.trim() });
    }
  }
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null; // a torn final line in a live transcript is expected
  }
}

/**
 * One transcript's conversation, in order. In a project-thread session only
 * `reply`/`post_message` tool calls reach the user, so when any exist the
 * assistant's plain text blocks are dropped; in a classic CLI session the
 * text blocks ARE the replies and are kept. Meta and sidechain entries
 * (harness-injected, subagent) are not the conversation.
 *
 * @returns {{events: Array<{kind: string, at: string, text: string}>, usedReplyTools: boolean}}
 */
function parseTranscript(jsonl) {
  const userEvents = [];
  const textEvents = [];
  const replyEvents = [];

  for (const line of String(jsonl).split('\n')) {
    if (line.trim() === '') continue;
    const entry = parseLine(line);
    if (!entry || entry.isMeta === true || entry.isSidechain === true) continue;
    const at = entry.timestamp || '';
    const content = entry.message && entry.message.content;

    if (entry.type === 'user') {
      const text = userEntryText(content);
      if (text !== null) userEvents.push({ kind: 'user', at, text });
    } else if (entry.type === 'assistant' && Array.isArray(content)) {
      assistantEntryEvents(content, at, textEvents, replyEvents);
    }
  }

  const usedReplyTools = replyEvents.length > 0;
  const claude = usedReplyTools ? replyEvents : textEvents;
  const events = [...userEvents, ...claude].sort((a, b) => a.at.localeCompare(b.at));
  return { events: coalesce(events), usedReplyTools };
}

/** Merge back-to-back Claude text events (one turn streams several blocks). */
function coalesce(events) {
  const out = [];
  for (const e of events) {
    const prev = out[out.length - 1];
    if (
      prev !== undefined &&
      prev.kind === 'claude' &&
      e.kind === 'claude' &&
      Math.abs(Date.parse(e.at) - Date.parse(prev.at)) <= 120000
    ) {
      prev.text = `${prev.text}\n\n${e.text}`;
      continue;
    }
    out.push({ ...e });
  }
  return out;
}

// ── Redaction and trimming ────────────────────────────────────────────

/**
 * Token shapes. GateTest has no shared exported list (the vendor-shaped rows
 * live inside SecretsModule's constructor in src/modules/secrets.js, beside
 * rules that need the scanner's line context), so this mirrors those rows
 * and adds the platform tokens. Why local: the design doc, "Secret
 * redaction". tests/chatlog.test.js pins every row with a control pair.
 */
const SHAPES = [
  { id: 'anthropic', pattern: /sk-ant-[A-Za-z0-9_-]{10,}/g },
  { id: 'gluecron-deploy-token', pattern: /gcdt_[A-Za-z0-9_-]{8,}/g },
  { id: 'gluecron-repo-token', pattern: /gcft_[A-Za-z0-9_-]{8,}/g },
  { id: 'gatetest-mcp-key', pattern: /gtmcp_[A-Za-z0-9_-]{8,}/g },
  { id: 'github-pat', pattern: /ghp_[A-Za-z0-9_]{36,}/g },
  { id: 'github-oauth', pattern: /gho_[A-Za-z0-9_]{36,}/g },
  { id: 'github-fine-grained', pattern: /github_pat_[A-Za-z0-9_]{22,}/g },
  { id: 'openai-stripe', pattern: /sk-[A-Za-z0-9]{32,}/g },
  { id: 'stripe-live', pattern: /sk_live_[A-Za-z0-9]{24,}/g },
  { id: 'slack', pattern: /xox[bprs]-[A-Za-z0-9-]{10,}/g },
  { id: 'aws-access-key', pattern: /AKIA[A-Z0-9]{16}/g },
  { id: 'private-key', pattern: /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'database-url', pattern: /(?:mongodb|postgres|mysql|redis):\/\/[^'"`\s]{10,}/gi },
];

/** 32+ hex characters: a CRON_SECRET, a digest, a key. Short shas stay. */
const HEX_RUN = /[0-9a-fA-F]{32,}/g;

/**
 * NAME=value where NAME names a credential. The name is kept (it is the
 * context); the value goes. `==` and `===` are comparisons, not assignments.
 * A bare value must touch the `=` (shell: `A= b` is an empty assignment and
 * a command); a quoted value may sit after spaces (`KEY = "x"`) but must not
 * open with whitespace (`grep '^KEY=' file` closes a quote, it opens none).
 */
const CREDENTIAL_ASSIGNMENT =
  /(?<![A-Za-z0-9_])([A-Za-z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|PASS|CREDENTIAL)[A-Za-z0-9_]*)([ \t]*=(?!=))(?:([ \t]*)("[^"\s][^"\n]*"|'[^'\s][^'\n]*')|([^\s`'"=][^\s`'"]*))/gi;

/** Every secret-shaped substring replaced with `[redacted:<shape>]`. */
function redactSecrets(text) {
  let out = String(text);
  for (const { id, pattern } of SHAPES) {
    out = out.replace(pattern, `[redacted:${id}]`);
  }
  out = out.replace(HEX_RUN, '[redacted:hex-secret]');
  out = out.replace(CREDENTIAL_ASSIGNMENT, (whole, name, eq, gap, quoted, bare) => {
    const value = quoted || bare;
    if (value.includes('[redacted:')) return whole;
    return `${name}${eq}${gap || ''}[redacted:env-value]`;
  });
  return out;
}

/** Cut at the last newline or sentence end before `max`; mark the cut. */
function trimToOpening(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const breakAt = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('. '));
  const cut = breakAt > max / 3 ? head.slice(0, breakAt + 1) : head;
  return `${cut.trimEnd()} …`;
}

// ── Rendering ─────────────────────────────────────────────────────────

function eventDates(events) {
  return events
    .map((e) => e.at.slice(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
}

function stamp(at, lastDate) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return { label: 'time unknown', date: lastDate };
  const iso = d.toISOString();
  const date = iso.slice(0, 10);
  const hm = iso.slice(11, 16);
  return { label: date === lastDate ? `${hm}Z` : `${date} ${hm}Z`, date };
}

function rangeLabel(first, last) {
  if (first === undefined || last === undefined) return 'date unknown';
  if (first === last) return first;
  return `${first} → ${last.slice(5)}`;
}

/**
 * Redact first, then trim: trimming first can leave a fragment of a secret
 * (31 hex chars) that no shape recognises.
 */
function renderText(event, maxClaudeChars) {
  const cap = event.kind === 'user' ? MAX_USER_CHARS : maxClaudeChars;
  return trimToOpening(redactSecrets(event.text), cap);
}

/**
 * @param {{platform: string, account: string, userName: string, sessionIds: string[]}} meta
 * @param {Array<{kind: string, at: string, text: string}>} events
 */
function renderChatlog(meta, events, maxClaudeChars = DEFAULT_MAX_CLAUDE_CHARS) {
  const dates = eventDates(events);
  const range = rangeLabel(dates[0], dates[dates.length - 1]);
  const lines = [
    `# Chat log: ${meta.account} session, ${range} (${meta.platform})`,
    '',
    `Session ${meta.sessionIds.join(', ')}. Generated by \`npm run chatlog\` from the session`,
    `transcript. ${meta.userName}'s messages are word for word; Claude's replies are cut to their`,
    'opening. Tool calls and harness envelopes are omitted. Token-shaped strings, 32+ hex runs and',
    'credential-named assignments (NAME=value) are redacted; a secret written as plain prose',
    'is not recognisable by shape, so read the file before committing it.',
    'Read with the handoff note that links here.',
  ];
  let lastDate = '';
  for (const e of events) {
    const { label, date } = stamp(e.at, lastDate);
    lastDate = date;
    const who = e.kind === 'user' ? meta.userName : 'Claude';
    lines.push('', `### ${who} — ${label}`, '', renderText(e, maxClaudeChars));
  }
  lines.push('');
  return lines.join('\n');
}

/** `CHATLOG_2026-10-13_to_18_ccantyusa.md`-style name from the events. */
function chatlogFilename(events, account, today) {
  const local = String(account).split('@')[0].replace(/[^A-Za-z0-9._-]/g, '_') || 'account';
  const dates = eventDates(events);
  const first = dates[0] || today;
  const last = dates[dates.length - 1] || today;
  if (first === last) return `CHATLOG_${first}_${local}.md`;
  const suffix = first.slice(0, 7) === last.slice(0, 7) ? last.slice(8) : last;
  return `CHATLOG_${first}_to_${suffix}_${local}.md`;
}

// ── The pairing check: a handoff without its chat log is refused ──────

const CHATLOG_REF = /CHATLOG_[A-Za-z0-9._-]+\.md/g;

/**
 * Problems with the HANDOFF <-> CHATLOG pairing in docs/handoff/: every
 * `HANDOFF_*.md` must name at least one `CHATLOG_*.md`, and every chat log
 * it names must exist. Run by tests/chatlog.test.js, which the suite runner
 * executes — the class-extinction check for "the next account got the state
 * but not the conversation".
 *
 * @param {Array<{name: string, content: string}>} files
 * @returns {string[]}
 */
function handoffChatlogProblems(files) {
  const problems = [];
  const names = new Set(files.map((f) => f.name));
  for (const f of files) {
    if (!/^HANDOFF_.*\.md$/.test(f.name)) continue;
    const refs = [...f.content.matchAll(CHATLOG_REF)].map((m) => m[0]);
    if (refs.length === 0) {
      problems.push(
        `${f.name}: names no CHATLOG_*.md — generate one with \`npm run chatlog\` and link it`,
      );
      continue;
    }
    for (const ref of new Set(refs)) {
      if (!names.has(ref)) {
        problems.push(`${f.name}: links ${ref}, which does not exist in docs/handoff/`);
      }
    }
  }
  return problems;
}

module.exports = {
  DEFAULT_MAX_CLAUDE_CHARS,
  MAX_USER_CHARS,
  SHAPES,
  extractUserText,
  parseTranscript,
  redactSecrets,
  trimToOpening,
  renderChatlog,
  chatlogFilename,
  handoffChatlogProblems,
};
