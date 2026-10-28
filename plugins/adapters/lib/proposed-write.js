'use strict';
/**
 * One proposed edit (an agent about to write a file) -> the engine's fake-fix
 * judgement. For agents whose only early hook fires BEFORE the write (Windsurf
 * pre_write_code), there is no diff on disk yet, so this builds the unified
 * diff of what is about to be written and hands it to the SAME judge the Stop
 * hook uses (`judgeDiffPatterns`). It owns the diff plumbing, never a rule.
 *
 * Not checked here, and said so in the answer: secrets (the engine's secrets
 * module reads files on disk), which the commit and push guard still judge.
 */
const fs = require('fs');
const path = require('path');
const lib = (name) => require(path.join(__dirname, '..', '..', 'claude-code', 'lib', name));
const { denyTool, note } = lib('hook-io');
const engine = lib('engine');
const { buildVerdict } = lib('verdict');

const MAX_EDITS = 50;
const LINE_BREAK_MARK = '␤';

const splitLines = (text) => (text === '' ? [] : String(text).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n'));

function relName(cwd, file) {
  const rel = path.isAbsolute(file) ? path.relative(cwd, file) : file;
  const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  return (inside ? rel : String(file)).replace(/\\/g, '/').replace(/^\/+/, '').replace(/[\r\n]/g, LINE_BREAK_MARK);
}

/** The line a replaced string starts on in the file as it is now (1 when the file is new or the text is not found). */
function startLine(current, oldString) {
  if (current === null || !oldString) return 1;
  const at = current.indexOf(oldString);
  return at < 0 ? 1 : current.slice(0, at).split('\n').length;
}

/** Build one unified diff for a file's edits. Pure but for reading the file's current text. */
function buildDiff(name, current, edits) {
  const parts = [`diff --git a/${name} b/${name}`, `--- a/${name}`, `+++ b/${name}`];
  for (const e of edits.slice(0, MAX_EDITS)) {
    const removed = splitLines(e.old_string || '');
    const added = splitLines(e.new_string || '');
    const start = startLine(current, e.old_string);
    parts.push(`@@ -${start},${removed.length} +${start},${added.length} @@`);
    parts.push(...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`));
  }
  return `${parts.join('\n')}\n`;
}

const readCurrent = (file) => { try { return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch { return null; } }; // error-ok — a file that does not exist yet is a new file

/**
 * @param {{ cwd?: string, file_path?: string, edits?: Array<{old_string?: string, new_string?: string}> }} input
 * @returns a Claude Code hook output: denyTool(...), note(...) or null
 */
async function judgeProposedWrite(input, deps = {}) {
  const env = deps.env || process.env;
  const cwd = (input && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd();
  const file = input && input.file_path;
  if (!file) return note('GateTest: write not checked — the hook payload names no file.');
  const edits = Array.isArray(input.edits) ? input.edits.filter((e) => e && typeof e === 'object') : [];
  if (!edits.length) return note(`GateTest: write not checked — the hook payload for ${relName(cwd, file)} carries no edit contents.`);

  const found = engine.locate({ env, cwd });
  if (!found) return note('GateTest: write not checked — the engine (@gatetest/cli) is not installed yet.');
  const loaded = engine.load(found.root);
  if (!loaded.judgeDiffPatterns) return note(`GateTest: write not checked — this engine version lacks ${loaded.missing.join(', ')}; update @gatetest/cli.`);

  const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
  const name = relName(cwd, file);
  const patterns = loaded.judgeDiffPatterns(buildDiff(name, readCurrent(abs), edits));
  const verdict = buildVerdict({ patterns });
  if (!verdict.block) return null;
  const what = verdict.reason.replace(/^GateTest: not done — /, '').replace(/\. Fix these, then finish\.$/, '');
  return denyTool(`GateTest: write blocked — ${what}. Write ${name} again without these.`);
}

module.exports = { judgeProposedWrite, buildDiff };
