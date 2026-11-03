# Node release signing keys

`release-keys.asc` is the armored public keys of the Node.js releasers and
`release-keys.fpr` the primary-key fingerprints, both copied from the upstream
`nodejs/release-keys` repository (`keys.list` and `keys/<fingerprint>.asc`) on
2026-11-03. `scripts/new-box/bootstrap.sh` imports the keys into a throwaway
keyring, verifies `SHASUMS256.txt.asc` for the pinned Node version, and requires
the signing key's primary fingerprint to be listed in `release-keys.fpr`, then
reads the checksum from the signed text. The pinned sha256 in the script stays
the first trust anchor; the signature adds authenticity when the pin is bumped.

Refresh both files together when the upstream list changes;
`tests/new-box-bootstrap.test.js` checks every fingerprint in `release-keys.fpr`
is present in `release-keys.asc` (when `gpg` is available).
