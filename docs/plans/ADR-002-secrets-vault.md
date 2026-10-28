# ADR-002 — The GateTest secrets vault, built for the next decade

**Status:** PROPOSED, 2026-10-28. Craig asked for "the best possible design for
the next decade", with the session acting as lead architect. Stage 1 is
routine work inside the existing architecture and is pre-authorized (CLAUDE.md,
"Pre-authorized, no further ask"). Stages 2 and 3 change architecture or add
an external service, so each starts only on Craig's go, which this ADR asks
for at the end.

**Decision in one line:** keep the vault GateTest already has, which is
encrypted and audited and applies by restart. Close the four gaps that make it
look broken, then grow it into a versioned, policy-governed vault that can sit
behind a hosted key service and also hold customers' own secrets. Do not
rebuild it.

## 1. What is true today (measured 2026-10-28 on Gluecron main; each row cites code)

| Fact | Evidence |
|---|---|
| Values are stored only as ciphertext: AES-256-GCM, a fresh 12-byte IV per write, and an AAD that binds the secret's name | `website/app/lib/secrets/crypto.js:32,156-172`; table `platform_secrets` in `store-pg.js:10-21` |
| The key is one 32-byte env value (`GATETEST_SECRETS_MASTER_KEY`), refused if it is weak, reused or an example value. Rotation goes through `_NEXT` plus `scripts/ops/secrets-rekey.js` | `crypto.js:55-151` |
| The audit log is append-only and hash-chained; values are redacted from it | `audit.js:20-35`; `store-pg.js:22-33` |
| Every mutation needs the admin session, a same-origin request and a 15-minute **password** step-up cookie. There is no passkey or WebAuthn | `http.ts:45-57`; `step-up.js:31-83` |
| Apply writes `/var/lib/gatetest/unit-env/platform.env` (mode 0600, fsynced, read back to check). A systemd path unit then runs a blue/green restart | `materialize.js:97-139`; `scripts/deploy/systemd/gatetest-secrets-apply.{path,service}` |
| **Every control is disabled** until the master key is set and the database answers. The panel shows only the reason code | `SecretsTable.tsx:187-196`; storeError list in `crypto.js:58-137`, `panel.js:150,300` |
| **Values that exist only in the box env file cannot be revealed, deleted or edited in place.** The only way to adopt them is a root CLI on the box | `SecretsTable.tsx:122,193-196`; `scripts/ops/secrets-import-env.js` |
| Every Set, Delete or Apply restarts the service, even when the rendered file did not change | `materialize.js:116-131` |
| The previous env file is kept as a **plaintext** `.bak` beside the new one | `materialize.js:125-127` |
| A value has no version history and cannot be rolled back. Rows are overwritten | `store-pg.js:91-100` |
| There are no roles: one admin gate, and the actor is a label | `http.ts:59-64` |
| There are no expiry or rotation reminders. Liveness runs only when someone presses Verify | `liveness.js`; `verify/route.ts` |
| There is no key-service abstraction. The key comes from an env file | `crypto.js:128-129` |
| The runtime reads `process.env` only. The store is read by the panel alone | `http.ts:69`; `secrets-common.js:50` |
| Proof-on-save writes no audit row. The rekey script writes its audit row in a separate step from the update | `panel.js:278-294`; `secrets-rekey.js:48,64` |
| None of the box prerequisites (master key, `install-secrets.sh`, the path unit) is on the owner queue | `docs/ops/blocking-on-craig.json` (absent); `docs/ops/secrets-panel.md:59-96` |

## 2. Target design

1. **One source of truth.** Every runtime secret lives in the vault. The box
   env file holds only the bootstrap set the process needs before it can reach
   the vault: `DATABASE_URL`, the key-provider settings and the admin password
   hash. The panel shows which secrets are bootstrap and why.
2. **Every value is versioned.** Each write appends a new version row (ciphertext,
   key version, fingerprint, actor, reason) and never overwrites. Any earlier
   version can be restored in one step, as a new version that is audited.
   Retention is configurable, defaulting to the last 20 versions or 400 days.
3. **Key providers are pluggable.** A `KeyProvider` interface covers
   `wrap`, `unwrap`, `currentVersion` and `health`, with envelope encryption: a
   per-secret data key wrapped by the provider. The implementations are:
   - today: `EnvKeyProvider`, the existing master key, unchanged on disk;
   - later: `TallrigKmsProvider` and a cloud KMS or HSM provider.

   Rotating the key re-wraps the data keys only, so a rotation never has to
   re-encrypt payloads.
4. **Least privilege.** Roles are `viewer` (names and states only),
   `operator` (set, verify, apply) and `owner` (reveal, delete, restore,
   rotate the key). Policies are per secret, so the most critical secrets can
   require two people. Step-up moves to a **passkey (WebAuthn)**, with the
   password kept as a fallback. A revealed value auto-hides after 30 seconds
   and is never put into a URL, header or log. Break-glass is a sealed,
   time-limited owner token. Using it pages Craig and is audited.
5. **Live and self-checking.** Verify runs on save, on a schedule and before
   apply. Each secret carries an expiry or rotation date. Expiring or failing
   secrets feed the medic and `blocking-on-craig.json`. "Verify" calls the
   provider's own probe endpoint per catalogue entry.
6. **Apply without needless restarts.** A file that renders unchanged
   triggers no restart. Secrets marked hot-reloadable are read through
   a small runtime accessor (`getSecret(name)`), cached for 60 seconds, and
   take effect without a restart. Everything else uses the blue/green path, and
   the switch rolls back if the health checks fail.
7. **Ready for tenants.** The same vault gains a tenant namespace
   (`tenant_id`, defaulting to `platform`) for customer-held secrets such as
   BYOK model keys, webhook secrets and registry tokens. Each tenant gets its
   own data keys, and no cross-tenant read is possible by construction
   (enforced in the query layer, with a test that tries it).
8. **The audit is evidence.** The hash-chained log stays. It gains a signed
   export in the same format as the compliance pack, and incremental chain
   verification, so the full table is not re-read on every request.
9. **Honest in the UI** (Doctrine 1). A disabled control always says why and
   what fixes it, in plain words, with a link to the runbook step. A half-done
   setup reads "not set up". It never reads as an empty vault.

## 3. Stages

| Stage | What ships | What it retires | Needs Craig? |
|---|---|---|---|
| **1. Usable today** | (a) A one-click **adopt from env**: owner, step-up, audited, with a dry-run preview. (b) Plain-words reasons on every disabled control. (c) No restart when the rendered file is unchanged. (d) The plaintext `.bak` is removed; the last good file is encrypted with the vault key or the backup is dropped. (e) Version history with restore. (f) Proof-on-save is audited, and the rekey audit row is written in the same transaction. (g) The box prerequisites are added to the owner queue. | §1 rows 6-10 and 15-16 | No, beyond the box steps in (g) |
| **2. Governed** | Passkey step-up; roles and per-secret policy; two-person rule; expiry and rotation reminders feeding the medic; the signed audit export; the `KeyProvider` interface with `EnvKeyProvider` | §1 rows 4, 11-13 | Yes: the roles model and who holds owner |
| **3. Hosted keys and tenants** | `TallrigKmsProvider` (or a cloud KMS); envelope re-wrap; the runtime `getSecret` hot-reload path; the tenant namespace for customer secrets; break-glass | §1 rows 2, 14 | Yes: a new external service (Boss Rule 7) and customer data (Boss Rule 9) |

## 4. Why not the alternatives

- **Copy another platform's panel wholesale.** Tallrig's admin secrets work
  well for Tallrig, and its design is being asked for (2026-10-28) so its
  proven parts can be adopted. A straight copy would throw away what GateTest
  already has: AAD-bound GCM, the hash-chained audit, blue/green apply and
  the medic integration. It would also tie two products' code together, which
  the estate rule against cross-contamination forbids. Matching ideas are
  adopted; code is not shared.
- **Put the env file back in charge (no vault).** That gives no audit, no
  versions and no tenant path, and a secret would sit in plaintext on disk
  with nothing protecting it.
- **A hosted secret manager now** (Vault, AWS Secrets Manager, Doppler). It is
  a new external dependency and a new bill (Boss Rules 2, 6 and 7) before the
  basics work. The `KeyProvider` and `getSecret` seams keep that option open
  for stage 3 without a rewrite.

## 5. Box steps (Craig's hands; values never go through chat)

1. On the box, run `openssl rand -base64 32`, then add the result as
   `GATETEST_SECRETS_MASTER_KEY` in `/opt/gatetest/website/.env.local` (mode 0600).
2. Run `sudo scripts/deploy/install-secrets.sh` once. It creates
   `/var/lib/gatetest/unit-env` and enables the apply path unit
   (`docs/ops/secrets-panel.md:59-96`).
3. Restart `gatetest-web`. Then open `/admin/secrets` and press **Adopt from
   env** (stage 1a) to move every existing value into the vault.
