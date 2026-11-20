'use strict';
// The 'use client' head check is linear and has one definition.
//
// Found 2026-11-19: the regex both hardcodedUrl and promptSafety used did not return in 150 s on
// apollo-server's generated protobuf.js (369 KB, opens with a block comment, holds thousands of
// later comments, no directive). The precision corpus run was killed on it, and a hosted scan of
// such a file would run to its deadline.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hasUseClientDirective } = require('../src/core/use-client-directive');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

// The two regexes this replaced, kept here only as the oracle for small inputs.
const OLD = [
  /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*['"]use client['"]/,
  /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*\s*['"]use client['"]/,
];

const YES = [
  "'use client';\nexport default 1;",
  '"use client"\n',
  "\n\n  'use client'",
  "/* licence */\n'use client';",
  "/** a\n * b\n */\n// c\n\n/* d */ 'use client'",
  "// one\n// two\n\"use client\";",
  "/* a *//* b */'use client'",
];
const NO = [
  '',
  'export default 1;',
  "import x from 'y';\n'use client';",
  "'use strict';\n'use client';",
  "/* 'use client' */\nexport {}",
  "// 'use client'\nexport {}",
  "/* never closed 'use client'",
  "'use clients'",
  "`use client`",
  "'use client",
  "x = 'use client'",
  "/ 'use client'",
];

describe('hasUseClientDirective', () => {
  it('fires on a directive that leads the file, behind whitespace and comments', () => {
    for (const s of YES) assert.equal(hasUseClientDirective(s), true, JSON.stringify(s));
  });
  it('stays quiet when the directive is absent, commented out or not first', () => {
    for (const s of NO) assert.equal(hasUseClientDirective(s), false, JSON.stringify(s));
    assert.equal(hasUseClientDirective(undefined), false);
  });
  it('agrees with both regexes it replaced on every small case', () => {
    for (const s of [...YES, ...NO]) {
      for (const re of OLD) assert.equal(hasUseClientDirective(s), re.test(s), `${re} on ${JSON.stringify(s)}`);
    }
  });
  it('a byte-order mark before the directive does not hide it', () => {
    assert.equal(hasUseClientDirective("﻿'use client';"), true);
  });
  it('the shape that hung: a leading block comment, many later comments, no directive', async () => {
    const shape = (n) => `/*eslint-disable x*/\n"use strict";\n${'/** doc */\nvar a = 1; // note\n'.repeat(n)}`;
    assert.equal(hasUseClientDirective(shape(20000)), false);
    await assertNotSuperlinear(assert, 'hasUseClientDirective', (n) => { const s = shape(n); return () => hasUseClientDirective(s); }, { sizes: [2000, 16000] });
  });
});

describe('the two modules use the one definition', () => {
  it('neither module holds its own use-client regex', () => {
    for (const f of ['hardcoded-url.js', 'prompt-safety.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', f), 'utf8');
      assert.match(src, /hasUseClientDirective\(content\)/, f);
      assert.doesNotMatch(src, /use client\['"\]\]/, f);
      assert.doesNotMatch(src, /USE_CLIENT_RE/, f);
    }
  });
});
