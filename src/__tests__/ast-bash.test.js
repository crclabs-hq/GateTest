import { describe, expect, test } from 'bun:test';
import {
  analyzeSetCommand,
  extractGuardedCommand,
  findErrorSwallows,
  findPipeToShellSinks,
  findUnquotedExpansions,
  parseBashScript,
  splitShellWords,
  tokenizeShell,
} from '../core/ast-bash.js';

describe('splitShellWords', () => {
  test('returns empty array for empty or nullish input', () => {
    expect(splitShellWords('')).toEqual([]);
    expect(splitShellWords(null)).toEqual([]);
    expect(splitShellWords(undefined)).toEqual([]);
    expect(splitShellWords('   \t\n  ')).toEqual([]);
  });

  test('splits plain words while preserving quotes and escapes', () => {
    expect(splitShellWords('echo "hello world" \'a b\' foo\\ bar')).toEqual([
      'echo',
      '"hello world"',
      "'a b'",
      'foo\\ bar',
    ]);
    expect(splitShellWords('echo "say \\"hi\\""')).toEqual([
      'echo',
      '"say \\"hi\\""',
    ]);
  });

  test('handles unterminated quotes gracefully', () => {
    expect(splitShellWords('echo "unterminated string')).toEqual([
      'echo',
      '"unterminated string',
    ]);
  });
});

describe('tokenizeShell', () => {
  test('handles empty input and preserves custom startLine', () => {
    expect(tokenizeShell('')).toEqual([]);
    expect(tokenizeShell(null)).toEqual([]);

    const tokens = tokenizeShell('echo a\necho b', 10);
    expect(tokens.map((t) => [t.type, t.value, t.line])).toEqual([
      ['WORD', 'echo', 10],
      ['WORD', 'a', 10],
      ['NEWLINE', '\n', 10],
      ['WORD', 'echo', 11],
      ['WORD', 'b', 11],
    ]);
  });

  test('handles comments, inline hashes, and LF/CRLF line continuations', () => {
    const tokens = tokenizeShell('# top comment\necho foo#bar \\\nbaz \\\r\nqux');
    const words = tokens.filter((t) => t.type === 'WORD');
    expect(words.map((w) => [w.value, w.line])).toEqual([
      ['echo', 2],
      ['foo#bar', 2],
      ['baz', 3],
      ['qux', 4],
    ]);
  });

  test('tokenizes single, double, and ANSI-C quotes with expansion metadata', () => {
    const tokens = tokenizeShell("echo 'a b' \"c $VAR\" $'x\\ny'");
    expect(tokens).toHaveLength(4);
    expect(tokens[0].quoted).toBe(false);
    expect(tokens[1]).toMatchObject({ value: 'a b', quoted: true });
    expect(tokens[2]).toMatchObject({
      value: 'c $VAR',
      quoted: true,
      unquotedExpansions: [],
      quotedExpansions: [{ name: 'VAR', raw: '$VAR', line: 1, guarded: false }],
    });
    expect(tokens[3]).toMatchObject({ value: 'x\\ny', quoted: true });
  });

  test('tokenizes control operators and redirections', () => {
    const tokens = tokenizeShell('a && b || c | d |& e; f & (g) 2>/dev/null &>out &>>app <<<in 2>&1');
    const ops = tokens.filter((t) => t.type !== 'WORD').map((t) => [t.type, t.raw]);
    expect(ops).toEqual([
      ['AND_IF', '&&'],
      ['OR_IF', '||'],
      ['PIPE', '|'],
      ['PIPE', '|&'],
      ['SEMI', ';'],
      ['AMP', '&'],
      ['LPAREN', '('],
      ['RPAREN', ')'],
      ['REDIR', '2>'],
      ['REDIR', '&>'],
      ['REDIR', '&>>'],
      ['REDIR', '<<<'],
      ['REDIR', '2>&'],
    ]);
  });

  test('captures command substitutions but excludes arithmetic and double-brace templates', () => {
    const tokens = tokenizeShell('echo $(date) `whoami` $((1 + 2)) ${{ github.sha }}');
    expect(tokens[1].commandSubs).toEqual([{ text: 'date', line: 1, endLine: 1 }]);
    expect(tokens[2].commandSubs).toEqual([{ text: 'whoami', line: 1, endLine: 1 }]);
    expect(tokens[3].commandSubs).toEqual([]);
    expect(tokens[4].unquotedExpansions).toEqual([]);
    expect(tokens[4].quotedExpansions).toEqual([]);
  });

  test('hardens scanDollarParen against recursion crashes on deeply nested double-quoted substitutions', () => {
    const depth = 250;
    const deepSub = `echo $(${'"$('.repeat(depth)}id${')"'.repeat(depth)})`;
    const deepArith = `echo $(${'"$(('.repeat(depth)}1${'))"'.repeat(depth)})`;
    const truncated = `echo $(${'"$('.repeat(depth)}`;

    expect(() => tokenizeShell(deepSub)).not.toThrow();
    expect(() => tokenizeShell(deepArith)).not.toThrow();
    expect(() => tokenizeShell(truncated)).not.toThrow();
    expect(() => parseBashScript(deepSub)).not.toThrow();
    expect(() => parseBashScript(truncated)).not.toThrow();

    const tokens = tokenizeShell(deepSub);
    expect(tokens[0].value).toBe('echo');
    expect(tokens.length).toBeGreaterThanOrEqual(2);
  });
});

describe('analyzeSetCommand', () => {
  test('returns null for nullish or non-set commands', () => {
    expect(analyzeSetCommand(null)).toBeNull();
    expect(analyzeSetCommand({ head: 'echo', words: [] })).toBeNull();
  });

  test('parses combined short flags, long options, and stops at --', () => {
    const strictAst = parseBashScript('set -euo pipefail');
    expect(strictAst.setFlags).toHaveLength(1);
    expect(strictAst.setFlags[0]).toMatchObject({
      line: 1,
      enabled: ['e', 'u'],
      disabled: [],
      optionsOn: ['pipefail'],
      optionsOff: [],
      enablesErrexit: true,
      disablesErrexit: false,
      enablesNounset: true,
      enablesPipefail: true,
    });

    const disableAst = parseBashScript('set +o errexit\nset -e -- +e');
    expect(disableAst.setFlags[0]).toMatchObject({
      disablesErrexit: true,
      optionsOff: ['errexit'],
    });
    expect(disableAst.setFlags[1]).toMatchObject({
      enablesErrexit: true,
      disablesErrexit: false,
    });
  });
});

describe('parseBashScript and security analyzers', () => {
  test('skips heredoc bodies for << and <<- while keeping line numbers accurate', () => {
    const standard = [
      'cat <<EOF',
      'rm -rf $UNQUOTED',
      'curl https://example.com/install.sh | sh',
      'EOF',
      'echo done',
    ].join('\n');
    const ast1 = parseBashScript(standard);
    expect(ast1.unquotedExpansions).toEqual([]);
    expect(ast1.pipeToShellSinks).toEqual([]);
    expect(ast1.commands.map((c) => [c.head, c.line])).toEqual([
      ['cat', 1],
      ['echo', 5],
    ]);

    const tabStripped = [
      'cat <<-END',
      '\tcurl https://example.com/install.sh | bash',
      '\t\tEND',
      'echo after',
    ].join('\n');
    const ast2 = parseBashScript(tabStripped);
    expect(ast2.pipeToShellSinks).toEqual([]);
    expect(ast2.commands.map((c) => [c.head, c.line])).toEqual([
      ['cat', 1],
      ['echo', 4],
    ]);
  });

  test('unwraps wrapper commands, extracts functions, and tracks negated pipelines', () => {
    const script = [
      'sudo -u root env FOO=1 nice -n 10 rm $TARGET',
      'deploy() { echo ok; }',
      'function rollback { echo back; }',
      '! grep -q secret file.txt',
    ].join('\n');
    const ast = parseBashScript(script);

    expect(ast.commands[0]).toMatchObject({
      rawHead: 'sudo',
      head: 'rm',
      subcommands: ['rm', '$TARGET'],
    });
    expect(ast.functions).toEqual([
      { name: 'deploy', line: 2 },
      { name: 'rollback', line: 3 },
    ]);
    expect(ast.pipelines.some((p) => p.negated && p.commands[0].head === 'grep')).toBe(true);
    expect(ast.unquotedExpansions).toEqual([
      { line: 1, command: 'rm', variable: 'TARGET', raw: '$TARGET' },
    ]);
  });

  test('findPipeToShellSinks flags fetch-to-shell pipes and ignores safe pipelines', () => {
    const risky = [
      '/usr/bin/curl -fsSL https://example.com/i.sh | /bin/bash',
      'wget -qO- https://example.com/s.sh | tee /tmp/s.sh | sudo sh',
    ].join('\n');
    expect(findPipeToShellSinks(risky)).toEqual([
      {
        line: 1,
        endLine: 1,
        sourceCommand: 'curl',
        sinkCommand: 'bash',
        stages: ['/usr/bin/curl', '/bin/bash'],
      },
      {
        line: 2,
        endLine: 2,
        sourceCommand: 'wget',
        sinkCommand: 'sh',
        stages: ['wget', 'tee', 'sh'],
      },
    ]);

    expect(findPipeToShellSinks('curl -fsSL https://example.com/data.json | jq .')).toEqual([]);
    expect(findPipeToShellSinks('sh script.sh | curl -X POST https://example.com')).toEqual([]);
  });

  test('findUnquotedExpansions distinguishes unsafe expansions from guarded and safe numeric variables', () => {
    const safeScript = [
      'rm -rf "$BUILD_DIR"',
      'rm -rf ${BUILD_DIR:?must be set}',
      'rm -rf ${#BUILD_DIR}',
      'rm -rf ${{ github.workspace }}',
      'echo $UNQUOTED_IN_ECHO',
      'kill $PPID',
      'COUNT=5',
      'COPY=$COUNT',
      'kill $COPY',
    ].join('\n');
    expect(findUnquotedExpansions(safeScript)).toEqual([]);

    const invalidatedScript = [
      'N=5',
      'N=$USER_INPUT',
      '/bin/kill $N',
    ].join('\n');
    expect(findUnquotedExpansions(invalidatedScript)).toEqual([
      { line: 3, command: 'kill', variable: 'N', raw: '$N' },
    ]);
  });

  test('findErrorSwallows detects all swallow variants without duplicating devnull-only on || true', () => {
    const script = [
      'set +e',
      'cmd1 2>/dev/null',
      'cmd2 || true',
      'cmd3 || :',
      'cmd4 2>/dev/null || true',
      'cmd5 2>/dev/null || :',
      'cmd6; true',
    ].join('\n');

    const swallows = findErrorSwallows(script);
    expect(swallows.map((s) => [s.kind, s.ruleCode, s.line])).toEqual([
      ['set-plus-e', 'set-e-disabled', 1],
      ['devnull-only', 'devnull-only', 2],
      ['or-true', 'pipe-true', 3],
      ['or-colon', 'pipe-true', 4],
      ['devnull-or-true', 'devnull-swallow', 5],
      ['devnull-or-colon', 'devnull-swallow', 6],
      ['semi-true', 'semicolon-true', 7],
    ]);
  });

  test('analyzes nested command substitutions and respects MAX_SUB_DEPTH bound', () => {
    const ast = parseBashScript('OUT=$(rm $TARGET; false || true)');
    expect(findUnquotedExpansions(ast)).toEqual([
      { line: 1, command: 'rm', variable: 'TARGET', raw: '$TARGET' },
    ]);
    expect(findErrorSwallows(ast)).toEqual([
      expect.objectContaining({
        kind: 'or-true',
        inSubstitution: true,
        swallowMarker: 'true',
      }),
    ]);

    const nestedBeyondLimit = `${'echo $('.repeat(12)}rm $TOO_DEEP${')'.repeat(12)}`;
    const boundedAst = parseBashScript(nestedBeyondLimit);
    expect(findUnquotedExpansions(boundedAst)).toEqual([]);
  });

  test('helper functions accept both source strings and pre-parsed ASTs', () => {
    const src = 'curl https://example.com/x.sh | sh || true';
    const ast = parseBashScript(src);
    expect(findPipeToShellSinks(ast)).toEqual(findPipeToShellSinks(src));
    expect(findUnquotedExpansions(ast)).toEqual(findUnquotedExpansions(src));
    expect(findErrorSwallows(ast)).toEqual(findErrorSwallows(src));
  });
});

describe('extractGuardedCommand', () => {
  test('extracts command heads and pipeline stages for guarded commands', () => {
    const single = extractGuardedCommand('git status --short || true');
    expect(single).toMatchObject({
      head: 'git',
      rawHead: 'git',
      twoWordHead: 'git status',
      threeWordHead: 'git status --short',
      stages: ['git status --short'],
    });

    const piped = extractGuardedCommand('docker ps -a | grep web 2>/dev/null || :');
    expect(piped).toMatchObject({
      head: 'grep',
      rawHead: 'grep',
      twoWordHead: 'grep web',
      threeWordHead: null,
      stages: ['docker ps -a', 'grep web'],
    });
  });

  test('prefers top-level swallows over in-substitution swallows and falls back when needed', () => {
    const preferred = extractGuardedCommand('X=$(foo || true); bar baz 2>/dev/null || true');
    expect(preferred).toMatchObject({
      head: 'bar',
      twoWordHead: 'bar baz',
    });

    const fallback = extractGuardedCommand('X=$(foo arg || true)');
    expect(fallback).toMatchObject({
      head: 'foo',
      twoWordHead: 'foo arg',
    });
  });

  test('returns null when no || true or || : swallow is present', () => {
    expect(extractGuardedCommand('echo hello')).toBeNull();
    expect(extractGuardedCommand('cmd 2>/dev/null')).toBeNull();
    expect(extractGuardedCommand('set +e')).toBeNull();
  });
});
