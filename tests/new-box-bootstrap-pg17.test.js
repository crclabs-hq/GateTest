'use strict';

// ADR-009: bootstrap.sh installs PostgreSQL 17 (production's major) from
// apt.postgresql.org with a fingerprint-pinned key, never Ubuntu's 16.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const b = read('scripts/new-box/bootstrap.sh');

describe('bootstrap.sh: PostgreSQL 17', () => {
  it('installs PostgreSQL 17 from apt.postgresql.org with a fingerprint-pinned key, never 16', () => {
    assert.match(b, /PGDG_FPR=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8/);
    assert.match(b, /deb \[signed-by=\$PGDG_KEY\] https:\/\/apt\.postgresql\.org\/pub\/repos\/apt noble-pgdg main/);
    assert.match(b, /apt-get install -y -q postgresql-17 postgresql-client-17/);
    assert.match(b, /\[ "\$pg_major" = "17" \]/);
    assert.match(b, /!= "\$PGDG_FPR" \]\) \{ rm -rf|\= "\$PGDG_FPR" \]/, 'the fetched key is compared before install');
    assert.doesNotMatch(b.slice(b.indexOf('PGDG_KEY='), b.indexOf('postgresql-17')), /\|\s*(ba)?sh\b/, 'no curl|bash');
    // Control: nothing still pins the Ubuntu-shipped major.
    assert.doesNotMatch(b, /postgresql\/16|PostgreSQL 16|"pg_major" = "16"/);
    assert.doesNotMatch(read('scripts/new-box/verify-host.sh'), /postgresql\/16/);
  });
});
