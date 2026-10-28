# ADR-002: GateTest's secrets, owned by the platform, built for the next decade

**Status:** PROPOSED, revision 2, 2026-10-28.

**The decision has three parts:**
1. **Runtime secrets are owned by Tallrig.** They are edited in Tallrig's admin panel and pulled onto the GateTest box by a timer.
2. **GateTest's own vault narrows** to a local break-glass override.
3. **The vault becomes the future home of customers' secrets.**

**How we got here:**
- Revision 1 proposed growing GateTest's own vault into the source of truth.
- The independent review of revision 1 (26 findings, PR 7340) found gaps in it.
- Craig then said: "use the tallrig design … push through the box from the admin panel".
- Tallrig already stores GateTest's secrets ("25 secrets stored in Tallrig, nothing delivered", tallrig `docs/STATUS.md:4696`). It also already has the hardened panel GateTest lacks: TOTP step-up, reveal rate limits, bulk-read alarms and a name-bound envelope.
- Two products each running secrets infrastructure for one owner is the wrong shape for a decade. The platform owns configuration and the service consumes it, which is how Heroku, Fly and Vercel all work.

**What needs Craig and what doesn't:**
- Stage 1 is pre-authorized: an integration with the platform GateTest already uses through `TALLRIG_API_KEY`, plus routine fixes.
- Craig's message is the go for the change in direction.
- Stages 2 and 3 each start on his go (section 3).

## 1. What is true today

Measured 2026-10-28. GateTest facts come from Gluecron main. Tallrig facts come from `ccantynz/tallrig@Main`, read only.

### GateTest's vault

| Fact | Evidence |
|---|---|
| Values are stored as AES-256-GCM ciphertext with a fresh 12-byte IV and an AAD bound to the secret's name | `website/app/lib/secrets/crypto.js:32,156-172`; table `platform_secrets` in `store-pg.js:10-21` |
| The key is one 32-byte env value, `GATETEST_SECRETS_MASTER_KEY`, refused if it is weak, reused or an example value. Rotation uses `_NEXT` plus `scripts/ops/secrets-rekey.js`. Losing the key loses every stored value | `crypto.js:55-151` (the key is read at `:130`); `docs/ops/secrets-panel.md:69` |
| The audit log is hash-chained, so tampering is evident. Nothing in the database makes it append-only (no trigger, no REVOKE). Values are redacted | `audit.js:20-35`; `secrets-panel.md:186-188` |
| Set, delete, reveal and apply need the admin session, a same-origin request and a 15-minute **password** step-up cookie (HMAC of the password). Verify, which writes liveness, needs only admin and same-origin | `http.ts:45-57`; `step-up.js:31-148`; `verify/route.ts:4,21` |
| Apply writes `/var/lib/gatetest/unit-env/platform.env` (mode 0600). A systemd path unit then runs a blue/green restart. That file is plaintext by design, because systemd reads it as an `EnvironmentFile` | `materialize.js:97-139`; `scripts/deploy/systemd/gatetest-secrets-apply.{path,service}` |
| Set, Reveal and Delete are disabled until the master key is set and the database answers. Verify is gated only on the row having a value | `SecretsTable.tsx:187-196` (Verify at `:190`) |
| The header reads "Master key not configured" for **any** cause that leaves the store not ready, including `database_unavailable` | `PanelHeader.tsx:104-110` |
| An env-only value can be replaced by retyping it. It cannot be adopted without retyping except through the root CLI | `SecretsTable.tsx:187`; `scripts/ops/secrets-import-env.js` |
| Every apply re-renders with a fresh `rendered_at` stamp, so two renders never match byte for byte, and every apply restarts the service | `render-env.js:52`; `materialize.js:116-131`; `panel.js:65` |
| A plaintext copy of the previous env file, `platform.env.bak`, is written beside the live one. Nothing reads it | `materialize.js:125-127`; `secrets-panel.md:28` |
| Values have no version history. Rows are overwritten. Set and delete already run as one statement together with their audit row; the rekey script does not | `store-pg.js:91-112`; `secrets-rekey.js:48,64` |
| Liveness runs on save (proof-on-save) and when Verify is pressed. Proof-on-save writes no audit row | `[name]/route.ts:47-49`; `panel.js:278-294` |
| The runtime reads `process.env` only. The store is opened by the panel, the step-up route and the CLI scripts | `http.ts:69`; `step-up/route.ts:24`; `secrets-common.js:50` |
| No step to set up the vault on the box is on the owner queue. `box-secrets` exists but covers other keys | `docs/ops/blocking-on-craig.json` |

### What Tallrig offers

| Fact | Evidence |
|---|---|
| The admin panel for infrastructure secrets is admin-only tRPC, with list, set, reveal and delete | `apps/web-v3/src/routes/dashboard/platform-secrets.tsx`; `apps/api/src/trpc/procedures/platformSecrets.ts` |
| Reveal step-up accepts a password, a TOTP or recovery code, or a sign-in within 15 minutes. It allows 5 failed step-ups and 10 reveals per 10 minutes per user, then blocks for 24 hours with an alert. It fails closed if the audit is down | `apps/api/src/auth/step-up.ts:1-110` |
| Platform secrets use a name-bound envelope, `psv2:<keyid>:…` with AAD set to the name, and a keyring that supports rotation | `packages/platform-secrets/src/envelope.ts:1-30`; `master-keys.ts:1-60` |
| An off-box service pulls its secrets with `GET /api/platform/self/env` and `Bearer vpk_…`. The response is `{ok, env, keys, unreadable}` with `no-store`. Every pull is audited. More than 20 pulls per 10 minutes raises a critical alarm | `apps/api/src/routes/platform.ts:~241-290`; `bulk-read-alarm.ts` |
| A platform key resolves to the owner's **oldest** tenant that has not been offboarded. It is not bound to an explicit tenant | `apps/api/src/middleware/platform-key-auth.ts:1-110` |
| Tenant secrets (`account_secrets`) have no name-bound AAD and no value history | `apps/api/src/secrets/secret-crypto.ts`; `packages/db/src/schema.ts:554` |

## 2. Target design

1. **Tallrig is the one source of truth for GateTest's runtime secrets.**
   - Craig edits them in Tallrig's admin panel, which already has hardened reveal, step-up and audit.
   - The GateTest box holds one bootstrap credential: a platform key for the **GateTest tenant** (`TALLRIG_API_KEY`).
   - It also holds the values the process needs before it can pull: the platform URL and the reserved names listed in `website/app/lib/secrets/reserved.js` (`SESSION_SECRET`, the admin identities, `DATABASE_URL`, and the variables that control Node itself).
   - No master key lives on the GateTest box for platform secrets.
2. **The box pulls, and changes reach the site within a few minutes.** `scripts/deploy/tallrig-env-pull.js` runs:
   - on boot, before the web unit;
   - on a 3-minute timer, which stays far below Tallrig's alarm;
   - on demand, from the panel's "Pull now" button through a path unit, at most once per 30 seconds.

   On each run it does the following:
   - It verifies the key's tenant through `whoami` before reading anything. If the tenant is wrong or cannot be proven, nothing is written.
   - It refuses reserved and bootstrap names, and values containing CR, LF or NUL. Refused names are listed, never silently dropped.
   - It keeps the last good value for anything Tallrig reports as `unreadable`.
   - It keeps the last good file when the response is empty or the request fails.
   - It compares **entries, not bytes**, and writes `tallrig.env` atomically (mode 0600) only when something changed. The existing path unit then runs the blue/green restart. No change means no restart.
3. **The three states are shown honestly** (Doctrine 1).
   - After every attempt the pull writes a status file: names, fingerprints, unreadable and refused lists, and timestamps, never values.
   - `website/app/lib/secrets/tallrig-pull-contract.js` is the one definition of its paths and of the states:
     - `fresh`;
     - `stale` (keeping the last good file, with a reason);
     - `never` (not set up; this is "not checked", never a pass).
   - `/admin/secrets` shows a Tallrig source card with these facts, a link to edit in Tallrig, and "Pull now".
   - Each row shows where its live value comes from: Tallrig, a local override, the env file, or nothing.
   - Every disabled control explains itself in plain words.
4. **Precedence is explicit.**
   - The web unit reads `.env.local`, then `tallrig.env`, then `platform.env`, and a later file wins.
   - `platform.env`, GateTest's own vault, becomes the **local break-glass override**: a value set there beats Tallrig until it is removed.
   - Its controls sit behind a disclosure with that warning whenever Tallrig is live, so there are never two sources of truth by accident.
5. **GateTest's vault is reused, not rebuilt, for customers' secrets.** This is stage 3: customer BYOK model keys, webhook secrets and registry tokens, which are GateTest's to hold rather than the platform's. The review's findings set the rules:
   - The key is `(tenant_id, name)`, and the AAD binds `tenant_id`, name and key version. That stops ciphertext being swapped between tenants.
   - There is **no default tenant**: a query without a tenant is refused.
   - Tenant rows are never rendered into `platform.env`.
   - Each tenant has its own audit chain, so tenants are not serialised behind one global chain.
   - Data keys are wrapped by a key provider. Re-wrapping covers every retained version, using the existing compare-and-set on `key_version`.
   - A key service never sees plaintext.
6. **Step-up gets stronger without a weak fallback.** This is stage 2 and needs a WebAuthn dependency, so it is Boss Rule 2.
   - Once a passkey is enrolled, password step-up is disabled for owner actions.
   - Recovery goes through a single-use break-glass code: sealed outside the box, audited **before** it grants access (a failed audit means denial), never bypassing a two-person rule, and paging Craig through the existing alert channel.
   - The admin password itself is unchanged by this ADR. Moving it to a hash would invalidate every session and token, so it would need its own decision.
7. **Rules stay true.**
   - There is no in-memory secrets cache. The web process reads the status file per request, and the runtime keeps reading `process.env`, so the stateless control-plane rule stands unchanged.
   - Scheduled checks are box systemd timers, never a request.

## 3. Stages

| Stage | What ships | What it retires | Needs Craig? |
|---|---|---|---|
| **1. Platform-owned (now)** | (a) The box pull: script, timer, path unit, boot order, installer and runbook (GT-F.95). (b) The panel's source card, Pull now, per-row source and plain-words reasons, including the header bug (GT-F.96). (c) Remove `platform.env.bak`, and update `secrets-panel.md:28` in the same PR. (d) The rekey script's audit row joins its update in one statement, matching `store-pg.js:106-112`, because the HTTP driver has no interactive transactions. (e) Proof-on-save writes an audit row. (f) The box steps go on the owner queue. | The empty pull path; the master-key dependency for platform secrets; the plaintext backup; the misleading header | His hands only: mint the GateTest-tenant key and run the installer (section 5) |
| **2. Governed** | Passkey step-up with no password fallback for owner actions; roles (viewer, operator, owner) on the local override; signed audit export; incremental chain verification | Password-only step-up | Yes: the roles model and the WebAuthn dependency (Boss Rule 2) |
| **3. Customer secrets** | The tenant namespace in GateTest's vault with the rules in §2.5; a `KeyProvider` interface (env now, platform key service later); versioned rows with restore (an additive migration that backfills existing rows as version 1, where rollback means ignoring the new table, and where delete keeps versions until retention expires); expiry reminders through the medic timer | — | Yes: customer data (Boss Rule 9) and any hosted key service (Boss Rule 7) |

**Asked of Tallrig** (sent 2026-10-28 to the Tallrig session; names only):
1. Platform keys bound to an explicit tenant, with the tenant shown in `whoami`.
2. An ETag or version on `/self/env`, so an unchanged poll is free and does not count toward the alarm, or a webhook to the tenant when a secret changes.
3. Name-bound AAD for tenant secrets.
4. Value history for tenant secrets.

Until (1) ships, GateTest's pull trusts nothing that `whoami` cannot prove.

## 4. Why not the alternatives

- **Growing GateTest's own vault into the source of truth (revision 1).** It duplicates a hardened panel the platform already runs. It keeps a master key on every service box. It would have forced GateTest to rebuild reveal limits, TOTP, alarms and envelope rotation that Tallrig already has.
- **Copying Tallrig's panel code into GateTest.** Copying would tie two products' code together, which the estate rule against cross-contamination forbids, and it would still leave two sources of truth.
- **Pushing from Tallrig into the box over SSH or Tallrig's deploy agent.** Tallrig's agent serves only Tallrig's own box. Port 22 on GateTest's box has been closed since 2026-09-16. A pull keeps the GateTest box's attack surface at zero inbound connections.
- **A hosted secret manager** (Vault, AWS Secrets Manager, Doppler). It is a new vendor and a new bill (Boss Rules 2, 6 and 7) for a capability the platform already provides.

## 5. Box steps (Craig's hands; values never go through chat or a terminal echo)

1. In Tallrig, under "Connected apps", mint a platform key for the **GateTest** tenant. If Tallrig cannot yet bind a key to a tenant, stop here. GateTest's pull will refuse to write and say `tenant_unverifiable` until it can.
2. On the box, append it without echoing it, and keep the file at mode 0600:

   ```
   read -rs K && printf 'TALLRIG_API_KEY=%s\n' "$K" | sudo tee -a /opt/gatetest/website/.env.local >/dev/null; unset K
   ```

3. Once the stage 1 PR has pull-deployed, run `sudo bash /opt/gatetest/scripts/deploy/install-env-pull.sh`. The runbook `docs/ops/tallrig-env-pull.md` covers it, including rollback.
4. Open `/admin/secrets`. The source card should read **fresh** and list the keys.

Nothing else needs to change on the box, including the local vault's master key. That key matters only if Craig wants the break-glass override. If he does, the existing runbook `docs/ops/secrets-panel.md:59-96` applies as written: install it with the `printf` form, keep an offline copy, run the `install-secrets.sh` and helper-unit reinstall steps, and restart with `secrets-apply.sh`.
