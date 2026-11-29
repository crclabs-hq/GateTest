'use strict';

// Corpus 2026-11-29: ktor .devcontainer/Dockerfile:65 pipes a tag-pinned nvm installer into bash inside a
// `RUN <<EOT` heredoc. Pinned to a release it cannot move, so it is reported, not blocking. A moving
// reference (branch, latest, unversioned URL) stays an error.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DockerfileModule = require('../src/modules/dockerfile');

async function severities(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-df-pin-'));
  try {
    fs.writeFileSync(path.join(root, 'Dockerfile'), body);
    const checks = [];
    await new DockerfileModule().run({ addCheck(n, p, d) { checks.push({ n, p, d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('dockerfile:curl-pipe-sh:')).map((c) => c.d.severity);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('dockerfile:curl-pipe-sh severity follows whether the URL can move', () => {
  it('WARNS: the ktor heredoc shape, a version-tagged URL (variable version)', async () => {
    const df = 'FROM node:22\nARG nvm_version="0.40.4"\nRUN <<EOT\n  curl -o- "https://raw.githubusercontent.com/nvm-sh/nvm/v${nvm_version}/install.sh" | bash\nEOT\n';
    assert.deepEqual(await severities(df), ['warning']);
  });
  it('WARNS: a literal versioned release URL', async () => {
    assert.deepEqual(await severities('FROM node:22\nRUN curl -fsSL https://example.com/tool/v1.2.3/install.sh | sh\n'), ['warning']);
  });
  it('ERRORS: a branch reference', async () => {
    assert.deepEqual(await severities('FROM node:22\nRUN curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/master/install.sh | bash\n'), ['error']);
  });
  it('ERRORS: an unversioned vendor URL', async () => {
    assert.deepEqual(await severities('FROM node:22\nRUN curl -sSL https://get.example.com | sh\n'), ['error']);
  });
  it('ERRORS: a version number elsewhere does not pin the path', async () => {
    assert.deepEqual(await severities('FROM node:22\nRUN curl -sSL "https://get.example.com/install.sh?v=1.2.3" | sh\n'), ['error']);
  });
});
