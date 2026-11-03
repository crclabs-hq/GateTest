# Node release signing keys

`release-keys.asc` holds the three Node.js release keys that signed the
`SHASUMS256.txt.asc` of the v22 and v24 releases current on 2026-11-03 (checked
against nodejs.org), exported minimal from the upstream `nodejs/release-keys`
repository, and `release-keys.fpr` their full primary-key fingerprints. A small
trust set is the safer one: a release signed by any other key is refused until a
person adds that key on purpose (bootstrap fails closed with a clear message). `scripts/new-box/bootstrap.sh` imports the keys into a throwaway
keyring, verifies `SHASUMS256.txt.asc` for the pinned Node version, and requires
the signing key's primary fingerprint to be listed in `release-keys.fpr`, then
reads the checksum from the signed text. The pinned sha256 in the script stays
the first trust anchor; the signature adds authenticity when the pin is bumped.

Refresh both files together when bumping the Node pin to a release a different
key signed; `tests/new-box-bootstrap.test.js` checks the fingerprints match the
key file exactly (when `gpg` is available).
