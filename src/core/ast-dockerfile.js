'use strict';

/**
 * Dockerfile Stage & Instruction AST Parser and Security Analyzer.
 *
 * Parses Dockerfiles into a typed multi-stage AST (parser directives including
 * `# escape=`, line continuations with embedded comments, BuildKit heredocs
 * `<<EOF`, `--flag=value` options, JSON exec-form `["sh", "-c", ...]`, and
 * `ARG`/`ENV` bindings) and propagates global/stage `ARG` defaults across
 * `FROM` and instruction arguments.
 *
 * Zero external dependencies, zero network, strictly linear scan.
 */

const VENDOR_SECRET_PATTERNS = [
  { name: 'aws-key', pattern: /\bAKIA[0-9A-Z]{16}\b/, message: 'AWS access key literal in Dockerfile' },
  { name: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/, message: 'GitHub token literal in Dockerfile' },
  { name: 'stripe-key', pattern: /\b[sr]k_live_[A-Za-z0-9]{20,}\b/, message: 'Stripe live key literal in Dockerfile' },
  { name: 'anthropic-key', pattern: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/, message: 'Anthropic API key literal in Dockerfile' },
  { name: 'openai-key', pattern: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/, message: 'OpenAI project API key literal in Dockerfile' },
  { name: 'slack-token', pattern: /\bxox[baprs]-[0-9]{8,}-[A-Za-z0-9-]{10,}\b/, message: 'Slack token literal in Dockerfile' },
  { name: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, message: 'Private key literal embedded in Dockerfile' },
];

const GENERIC_SECRET_KEY_RE = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|CLIENT_SECRET)(?:$|_)/i;
const GENERIC_SECRET_ASSIGN_RE = /(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*=\s*["']?([A-Za-z0-9+/_-]{16,})["']?/i;
const PLACEHOLDER_VALUE_RE = /^(?:changeme|replace[_-]?me|your[_-]?.*|example[_-]?.*|dummy|test|fake|placeholder|redacted|xxx+|\*+|\$\{?[A-Za-z_]\w*\}?)$/i;

/**
 * Parse top-of-file Dockerfile parser directives (`# escape=...`, `# syntax=...`).
 * Per BuildKit spec, directives stop at the first blank line, normal comment,
 * or instruction.
 */
function parseDirectives(rawLines) {
  let escapeChar = '\\';
  let syntax = null;
  let directiveEnd = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i].trim();
    const m = /^#\s*([a-zA-Z]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!m) break;
    const key = m[1].toLowerCase();
    if (key === 'escape' && (m[2] === '\\' || m[2] === '`')) {
      escapeChar = m[2];
      directiveEnd = i + 1;
    } else if (key === 'syntax') {
      syntax = m[2];
      directiveEnd = i + 1;
    } else {
      break;
    }
  }
  return { escapeChar, syntax, directiveEnd };
}

/**
 * Extract BuildKit heredoc markers (e.g. `<<EOF`, `<<-EOF`, `<<"EOF"`, `<<'EOF'`)
 * from the first line of an instruction.
 */
function extractHeredocDelimiters(text) {
  const delimiters = [];
  const re = /<<(-)?(?:['"]([A-Za-z_][A-Za-z0-9_]*)['"]|([A-Za-z_][A-Za-z0-9_]*))/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    delimiters.push({ stripTabs: Boolean(m[1]), token: m[2] || m[3] });
  }
  return delimiters;
}

/**
 * Split a Dockerfile argument string into shell-like tokens preserving quotes.
 */
function tokenizeArgs(input) {
  const tokens = [];
  let current = '';
  let mode = 'plain';
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && mode !== 'single') {
      escaped = true;
      continue;
    }
    if (mode === 'single') {
      if (ch === "'") mode = 'plain';
      else current += ch;
      continue;
    }
    if (mode === 'double') {
      if (ch === '"') mode = 'plain';
      else current += ch;
      continue;
    }
    if (ch === "'") { mode = 'single'; continue; }
    if (ch === '"') { mode = 'double'; continue; }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * Try parsing a JSON exec-form instruction argument (e.g. `["sh", "-c", "..."]`).
 */
function parseExecForm(rawArgs) {
  const trimmed = rawArgs.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
    return null;
  } catch (err) {
    return err ? null : null;
  }
}

/**
 * Extract leading `--flag` / `--flag=value` options from an instruction's args.
 */
function extractLeadingFlags(rawArgs) {
  const flags = [];
  let rest = rawArgs.trimStart();
  while (rest.startsWith('--')) {
    const m = /^(--[A-Za-z0-9_-]+(?:=[^\s]+)?)\s*/.exec(rest);
    if (!m) break;
    const rawFlag = m[1];
    const eq = rawFlag.indexOf('=');
    flags.push({
      raw: rawFlag,
      name: eq >= 0 ? rawFlag.slice(2, eq).toLowerCase() : rawFlag.slice(2).toLowerCase(),
      value: eq >= 0 ? rawFlag.slice(eq + 1) : true,
    });
    rest = rest.slice(m[0].length);
  }
  return { flags, rest };
}

/**
 * Parse `ENV` or `ARG` instruction into structured `{ key, value, hasValue }` bindings.
 */
function parseBindings(type, rawArgs) {
  const trimmed = rawArgs.trim();
  if (!trimmed) return [];
  if (type === 'ARG') {
    const tokens = tokenizeArgs(trimmed);
    return tokens.map((tok) => {
      const eq = tok.indexOf('=');
      if (eq < 0) return { key: tok, value: null, hasValue: false };
      return { key: tok.slice(0, eq), value: tok.slice(eq + 1), hasValue: true };
    });
  }
  // ENV: modern `KEY=VALUE KEY2="VAL 2"` vs legacy `KEY VALUE WITH SPACES`
  const hasEqualsInFirstToken = /^[^\s=]+=/.test(trimmed);
  if (!hasEqualsInFirstToken) {
    const m = /^([^\s]+)\s+([\s\S]+)$/.exec(trimmed);
    if (!m) return [];
    const val = m[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
    return [{ key: m[1], value: val, hasValue: true }];
  }
  const tokens = tokenizeArgs(trimmed);
  const bindings = [];
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq > 0) bindings.push({ key: tok.slice(0, eq), value: tok.slice(eq + 1), hasValue: true });
  }
  return bindings;
}

/**
 * Parse Dockerfile text into a structured AST:
 * `{ directives, instructions, stages, globalArgs }`.
 */
function parseDockerfileAst(content) {
  const rawLines = String(content || '').split(/\r?\n/);
  const directives = parseDirectives(rawLines);
  const escapeChar = directives.escapeChar;
  const instructions = [];

  let i = directives.directiveEnd;
  while (i < rawLines.length) {
    const firstTrim = rawLines[i].trim();
    if (!firstTrim || firstTrim.startsWith('#')) {
      i += 1;
      continue;
    }

    const startLine = i + 1;
    let buf = '';
    let endLine = startLine;
    while (i < rawLines.length) {
      const raw = rawLines[i];
      const trimmed = raw.trim();
      // BuildKit allows comment lines inside backslash-continued instructions.
      if (buf !== '' && trimmed.startsWith('#')) {
        i += 1;
        continue;
      }
      const trimEnd = raw.replace(/\s+$/, '');
      endLine = i + 1;
      if (trimEnd.endsWith(escapeChar)) {
        buf += trimEnd.slice(0, -1) + ' ';
        i += 1;
      } else {
        buf += trimEnd;
        i += 1;
        break;
      }
    }

    const trimmedInst = buf.trim();
    const headMatch = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(trimmedInst);
    if (!headMatch) continue;

    const type = headMatch[1].toUpperCase();
    const rawArgs = (headMatch[2] || '').trim();
    const { flags, rest } = extractLeadingFlags(rawArgs);
    const execForm = parseExecForm(rest);

    // Collect BuildKit heredoc bodies (e.g. `RUN <<EOF ... EOF`)
    let heredoc = '';
    if (!execForm && (type === 'RUN' || type === 'COPY')) {
      const delims = extractHeredocDelimiters(rest);
      for (const d of delims) {
        const bodyLines = [];
        while (i < rawLines.length) {
          const hLine = rawLines[i];
          endLine = i + 1;
          i += 1;
          const cmp = d.stripTabs ? hLine.replace(/^\t+/, '') : hLine;
          if (cmp.trim() === d.token) break;
          bodyLines.push(hLine);
        }
        if (bodyLines.length > 0) {
          heredoc += (heredoc ? '\n' : '') + bodyLines.join('\n');
        }
      }
    }

    const args = execForm ? execForm : tokenizeArgs(rest);
    const bindings = (type === 'ENV' || type === 'ARG') ? parseBindings(type, rest) : [];

    instructions.push({
      type,
      raw: trimmedInst,
      rawArgs,
      rest,
      flags,
      args,
      execForm,
      heredoc,
      bindings,
      startLine,
      endLine,
    });
  }

  return buildStages(directives, instructions);
}

/**
 * Substitute `$VAR` / `${VAR}` / `${VAR:-default}` using an env/arg map.
 */
function interpolateVars(str, envMap) {
  if (!str || !str.includes('$')) return str;
  return str.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, fallback, bare) => {
    const name = braced || bare;
    if (envMap.has(name) && envMap.get(name) !== null && envMap.get(name) !== '') {
      return envMap.get(name);
    }
    if (fallback !== undefined) return fallback;
    return match;
  });
}

function isRootUser(userArg) {
  if (!userArg) return false;
  const primary = userArg.split(':')[0].trim().toLowerCase();
  return primary === '0' || primary === 'root';
}

function isDistrolessNonrootImage(image) {
  const lower = String(image || '').toLowerCase();
  if (lower === 'scratch') return true;
  if (/distroless\/.*:nonroot(?:$|@)/.test(lower)) return true;
  return false;
}

/**
 * Group parsed Dockerfile instructions into a multi-stage build graph with
 * resolved `FROM` images and per-stage effective `USER` tracking.
 */
function buildStages(directives, instructions) {
  const globalArgs = new Map();
  const stages = [];
  const stageByAlias = new Map();
  let currentStage = null;

  for (const inst of instructions) {
    if (inst.type === 'FROM') {
      const imageToken = inst.args[0] || '';
      const asIdx = inst.args.findIndex((a, idx) => idx > 0 && a.toUpperCase() === 'AS');
      const alias = asIdx >= 0 && inst.args[asIdx + 1] ? inst.args[asIdx + 1] : null;
      const resolvedImage = interpolateVars(imageToken, globalArgs);
      const parentStage = stageByAlias.get(imageToken) || stageByAlias.get(resolvedImage) || null;

      currentStage = {
        index: stages.length,
        alias,
        fromImage: imageToken,
        resolvedImage,
        parentStage,
        fromLine: inst.startLine,
        instructions: [inst],
        args: new Map(),
        envs: new Map(),
        effectiveUser: parentStage ? parentStage.effectiveUser : null,
        explicitRootUsers: [],
        hasNonRootBase: isDistrolessNonrootImage(resolvedImage),
      };
      stages.push(currentStage);
      if (alias) stageByAlias.set(alias, currentStage);
      continue;
    }

    if (!currentStage) {
      if (inst.type === 'ARG') {
        for (const b of inst.bindings) {
          globalArgs.set(b.key, b.hasValue ? b.value : null);
        }
      }
      continue;
    }

    currentStage.instructions.push(inst);

    if (inst.type === 'ARG') {
      for (const b of inst.bindings) {
        const val = b.hasValue ? b.value : (globalArgs.get(b.key) ?? null);
        currentStage.args.set(b.key, val);
      }
    } else if (inst.type === 'ENV') {
      const scope = new Map([...globalArgs, ...currentStage.args, ...currentStage.envs]);
      for (const b of inst.bindings) {
        currentStage.envs.set(b.key, interpolateVars(b.value || '', scope));
      }
    } else if (inst.type === 'USER') {
      const scope = new Map([...globalArgs, ...currentStage.args, ...currentStage.envs]);
      const userVal = interpolateVars(inst.args[0] || '', scope).trim();
      if (userVal) {
        currentStage.effectiveUser = userVal;
        if (isRootUser(userVal)) {
          currentStage.explicitRootUsers.push({ user: userVal, line: inst.startLine });
        }
      }
    }
  }

  return { directives, instructions, stages, globalArgs };
}

/**
 * Reconstruct executable shell command text from a `RUN` AST node (shell form,
 * exec form `["sh", "-c", ...]`, and BuildKit heredoc body).
 */
function runCommandText(inst) {
  const parts = [];
  if (inst.execForm) {
    if (inst.execForm.length >= 3 && /^(?:\/bin\/)?(?:ba|da|z)?sh$/i.test(inst.execForm[0]) && /^-[a-z]*c[a-z]*$/i.test(inst.execForm[1])) {
      parts.push(inst.execForm.slice(2).join(' '));
    } else {
      parts.push(inst.execForm.join(' '));
    }
  } else if (inst.rest) {
    parts.push(inst.rest);
  }
  if (inst.heredoc) parts.push(inst.heredoc);
  return parts.join('\n');
}

/**
 * Detect hardcoded secrets in an `ENV` or `ARG` instruction AST node.
 */
function detectEnvArgSecrets(inst) {
  const hits = [];
  const seen = new Set();
  for (const b of inst.bindings) {
    if (!b.hasValue || !b.value) continue;
    const val = b.value.trim();
    if (!val || PLACEHOLDER_VALUE_RE.test(val)) continue;
    let matchedVendor = false;
    for (const s of VENDOR_SECRET_PATTERNS) {
      if (s.pattern.test(val)) {
        const key = `${s.name}:${b.key}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({ name: s.name, message: s.message });
        }
        matchedVendor = true;
      }
    }
    if (!matchedVendor && GENERIC_SECRET_KEY_RE.test(b.key) && /^[A-Za-z0-9+/_-]{16,}$/.test(val)) {
      const key = `generic-token:${b.key}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({ name: 'generic-token', message: 'Hard-coded credential-shaped value in Dockerfile' });
      }
    }
  }
  return hits;
}

/**
 * Detect hardcoded secrets in a `RUN` command string, ignoring BuildKit secret
 * mount references (`--mount=type=secret,...`).
 */
function detectRunSecrets(cmdText) {
  const hits = [];
  const seen = new Set();
  for (const s of VENDOR_SECRET_PATTERNS) {
    if (s.pattern.test(cmdText) && !seen.has(s.name)) {
      seen.add(s.name);
      hits.push({ name: s.name, message: s.message });
    }
  }
  const gen = GENERIC_SECRET_ASSIGN_RE.exec(cmdText);
  if (gen && !PLACEHOLDER_VALUE_RE.test(gen[1]) && !seen.has('generic-token')) {
    seen.add('generic-token');
    hits.push({ name: 'generic-token', message: 'Hard-coded credential-shaped value in Dockerfile' });
  }
  return hits;
}

module.exports = {
  VENDOR_SECRET_PATTERNS,
  parseDockerfileAst,
  parseDirectives,
  tokenizeArgs,
  interpolateVars,
  isRootUser,
  runCommandText,
  detectEnvArgSecrets,
  detectRunSecrets,
};
