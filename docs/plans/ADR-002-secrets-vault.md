> **Superseded by ADR-007 (`docs/plans/ADR-007-secrets-platform-separation.md`), Craig 2026-10-31.** GateTest's own vault is the single source of truth again; nothing is pulled from Tallrig. Kept below as the record of what was proposed and measured.

# ADR-002: GateTest's secrets, owned by the platform, built for the next decade

**Status:** PROPOSED, revision 3, 2026-10-28.

**Decision:**
1. GateTest's runtime secrets are owned by Tallrig. Craig edits them in Tallrig's tenant secrets panel, and the GateTest box pulls them on a timer.
2. GateTest's own vault narrows to a local break-glass override.
3. That vault becomes the future home of customers' secrets.

**Why the direction changed:**
- Revision 1 proposed growing GateTest's own vault into the source of truth.
- The independent review of revision 1 raised 26 findings on PR 7340.
- Craig then said: "use the tallrig design … push through the box from the admin panel".
- Tallrig already stores GateTest's secrets ("25 secrets stored in Tallrig, nothing delivered", tallrig `docs/STATUS.md:4696`).
- Those secrets live in Tallrig's tenant secrets store and panel (`/dashboard/secrets`). That panel already has what GateTest's lacks: TOTP step-up, reveal rate limits, and pulls that are audited and alarmed.
- Two products each running secrets infrastructure for one owner is the wrong shape for a decade. The platform should own configuration and the service should consume it, the way Heroku, Fly and Vercel work.

**Authorization:**
- Stage 1 is pre-authorized. It is an integration with the platform GateTest already uses, plus routine fixes, and Craig's message is the go for the change of direction.
- Stages 2 and 3 each start on his go (section 3).

Revision 3 folds in the independent review of revision 2. That review checked Tallrig's code at Main `c682d0c`.

## 1. What is true today

Measured 2026-10-28. GateTest facts come from Gluecron main; Tallrig facts come from `ccantynz/tallrig@Main`, read-only.

### GateTest

| Fact | Evidence |
|---|---|
| Values are stored as AES-256-GCM ciphertext with a fresh 12-byte IV, and the AAD binds the secret's name | `website/app/lib/secrets/crypto.js:32,156-172`; table `platform_secrets` in `store-pg.js:10-21` |
| The key is one 32-byte env value, `GATETEST_SECRETS_MASTER_KEY`. A weak, reused or example value is refused. Rotation goes through `_NEXT` plus `scripts/ops/secrets-rekey.js`. Losing the key loses every stored value | `crypto.js:55-151` (key read at `:130`); `docs/ops/secrets-panel.md:69` |
| The audit log is hash-chained, so tampering is evident. Nothing in the database makes it append-only (no trigger, no REVOKE). Values are redacted | `audit.js:20-35`; `secrets-panel.md:186-188` |
| Set, delete, reveal and apply need the admin session, a same-origin request and a 15-minute **password** step-up cookie, which is an HMAC of the password. Verify writes liveness but needs only admin and same-origin | `http.ts:45-57`; `step-up.js:31-148`; `verify/route.ts:4,21` |
| Apply writes `/var/lib/gatetest/unit-env/platform.env` with mode 0600. The file is plaintext by design, because systemd reads it as an `EnvironmentFile`. A path unit watching only that file runs a blue/green restart | `materialize.js:97-139`; `scripts/deploy/systemd/gatetest-secrets-apply.{path,service}` |
| Set, Reveal and Delete are disabled until the master key is set and the database answers. Verify is gated only on the row having a value | `SecretsTable.tsx:187-196` (Verify at `:190`) |
| The header reads "Master key not configured" for **any** not-ready cause, including `database_unavailable` | `PanelHeader.tsx:104-110` |
| An env-only value can be replaced by retyping it. It cannot be adopted without retyping except through the root CLI | `SecretsTable.tsx:187`; `scripts/ops/secrets-import-env.js` |
| Every apply re-renders with a fresh `rendered_at` stamp, so no two renders are identical byte for byte, and every apply restarts | `render-env.js:52`; `materialize.js:116-131`; `panel.js:65` |
| A plaintext `platform.env.bak` of the previous file is written beside it, and nothing reads it | `materialize.js:125-127`; `secrets-panel.md:28` |
| Values have no version history; rows are overwritten. Set and delete already run as one statement with their audit row. The rekey script does not | `store-pg.js:91-112`; `secrets-rekey.js:48,64` |
| Liveness runs on save (proof-on-save) and when Verify is pressed. Proof-on-save writes no audit row | `[name]/route.ts:47-49`; `panel.js:278-294` |
| The runtime reads `process.env` only. The store is opened by the panel, the step-up route and the CLI scripts | `http.ts:69`; `step-up/route.ts:24`; `secrets-common.js:50` |
| `TALLRIG_API_KEY` is already the mail transport's bearer. `reserved.js` reserves no `TALLRIG_*`, `VAPRON_*` or `CRONTECH_*` name | `website/app/lib/env-catalogue.js:110,139`; `mail-transport.js`; `reserved.js` |
| No step for setting up the vault is on the owner queue. `box-secrets` exists but covers other keys | `docs/ops/blocking-on-craig.json` |

### Tallrig

| Fact | Evidence |
|---|---|
| An off-box service pulls with `GET /api/platform/self/env` and `Bearer vpk_…`. The response is `{ok, env, keys, unreadable}`, sent `no-store`. Every pull is audited, and more than 20 pulls per 10 minutes raises a critical alarm | `apps/api/src/routes/platform.ts:271-337`; `bulk-read-alarm.ts` |
| `/self/env` serves the tenant's `account_secrets`. It **never** serves the infra `platform_secrets` store, which is the one with the name-bound psv2 envelope. Rows with an empty tenant id are account-level and go to **every** tenant of the owner | `platform.ts:271-278` |
| `whoami` returns the key's tenant name, slug, plan and status | `platform.ts:241-267` |
| A platform key resolves to the owner's **oldest** tenant that has not been offboarded. It is not bound to an explicit tenant | `apps/api/src/middleware/platform-key-auth.ts:130-149,419-427` |
| Reveal step-up accepts a password, a TOTP or recovery code, or a sign-in within 15 minutes (Tallrig's rule; GateTest dropped the sign-in proof on 2026-11-02, so its step-up needs a typed factor). It allows 5 failed attempts and 10 reveals per 10 minutes per user, then blocks for 24 hours with a critical alert. It fails closed when the audit is down. It covers tenant secrets (`secrets.reveal`) | `apps/api/src/auth/step-up.ts:1-110` |
| Tenant secrets have no name-bound AAD and no value history | `packages/platform-secrets/src/secret-crypto.ts`; `packages/db/src/schema.ts:554` |

## 2. Target design

1. **Tallrig is the one source of truth for GateTest's runtime secrets.**
   - Craig edits them in Tallrig's tenant secrets panel, `/dashboard/secrets`.
   - The GateTest box holds one bootstrap credential: a platform key for the **GateTest tenant**. It has its own name, `TALLRIG_ENV_PULL_KEY`, because `TALLRIG_API_KEY` already belongs to the mail transport and may hold a different key.
   - The box also holds what the process needs before it can pull: the platform URL, and the reserved names in `website/app/lib/secrets/reserved.js` (`SESSION_SECRET`, the admin identities, `DATABASE_URL`, and the variables that control Node itself).
   - The pull refuses exactly the names that carry its own credential and URL: `TALLRIG_ENV_PULL_KEY`, `TALLRIG_API_KEY` and `TALLRIG_BASE_URL`, with their `VAPRON_*` and `CRONTECH_*` aliases. A pulled value can never replace the credential that pulls. Other catalogue `TALLRIG_*` secrets, such as `TALLRIG_API_TOKEN` and `TALLRIG_DISPATCH_SECRET`, are delivered like any other. `TALLRIG_ENV_PULL_KEY` is added to `reserved.js` and the env catalogue in stage 1a.
   - No master key lives on the GateTest box for platform secrets.
2. **The box pulls, and changes reach the site within minutes.** `scripts/deploy/tallrig-env-pull.js` runs:
   - on boot, before the web unit;
   - on a 5-minute timer;
   - on demand, from the panel's "Pull now" through a path unit, at most once per 2 minutes.

   That totals at most about 8 pulls per 10 minutes, well below Tallrig's alarm at 20. Each pull:
   - **Checks the tenant first.** `whoami`'s slug must equal `GATETEST_TALLRIG_TENANT` from box config (default `gatetest`). The expected slug is never taken from Tallrig. On a mismatch nothing is written.
   - **Accepts only allow-listed names:** GateTest's env catalogue (`website/app/lib/env-catalogue.js`) plus `GATETEST_TALLRIG_EXTRA_NAMES` from box config. This keeps Craig's account-level secrets for other products off GateTest's box. Any other name is refused as `not_in_catalogue`.
   - **Refuses reserved and bootstrap names, and values containing CR, LF or NUL.** Refused names are listed, never silently dropped. A PEM key is stored with literal `\n` escapes, as the app already expects.
   - **Keeps the last good value** for any name Tallrig reports as `unreadable`.
   - **Never counts a failed request as empty.** The last good file stays, and the state is `stale`.
   - **Treats a successful response as authoritative.** A name the response neither returns nor lists as unreadable is removed, so a secret deleted in Tallrig leaves the box.
   - **Guards against a truncated response emptying the box.** Like `materialize.js`'s `would_drop_keys`: if a pull would remove every current key, or more than half of them, it writes nothing and reports `would_drop_keys` with the names. The removal applies only when Craig confirms "Apply removals" in the panel, behind step-up.
   - **Compares entries, not bytes.** When something changed, it writes `tallrig.env` atomically with mode 0600, using the same quoting as `render-env.js`. No change means no write and no restart.
   - The apply path unit gains `PathChanged=` for `tallrig.env`, so a changed pull runs the existing blue/green restart.
3. **The three states are shown honestly (Doctrine 1).**
   - After every attempt the pull writes a status file: names, fingerprints, the unreadable, refused and would-drop lists, and timestamps. Never values.
   - `website/app/lib/secrets/tallrig-pull-contract.js` is the one definition of its paths and of the states:
     - `fresh`;
     - `stale` (keeping the last good file, with a reason);
     - `never` (not set up, "not checked", never a pass).
   - `/admin/secrets` shows a Tallrig source card with an "Edit in Tallrig" link, "Pull now" and "Apply removals".
   - Each row shows where its live value comes from: Tallrig, a local override, the env file, or nothing.
   - Every disabled control explains itself in plain words.
4. **Precedence is explicit.**
   - The web unit template gains `EnvironmentFile=-…/tallrig.env`. Files load in the order `.env.local`, then `tallrig.env`, then `platform.env`, and a later file wins.
   - `platform.env`, GateTest's own vault, becomes the **local break-glass override**: a value set there beats Tallrig until it is removed.
   - Whenever Tallrig is live, the vault's controls sit behind a disclosure carrying that warning.
   - The installer lists any names already stored in `platform.env`, because they silently beat Tallrig.
5. **GateTest's vault is reused, not rebuilt, for customers' secrets (stage 3).** These are customer BYOK model keys, webhook secrets and registry tokens: GateTest's to hold, not the platform's. Rules from the review:
   - The key is `(tenant_id, name)`, and the AAD binds `tenant_id`, name and key version, so ciphertext cannot be swapped between tenants.
   - There is **no default tenant**. A query without a tenant is refused.
   - Tenant rows are never rendered into `platform.env`.
   - Each tenant has its own audit chain.
   - Data keys are wrapped by a key provider. Re-wrapping covers every retained version, using the existing compare-and-set on `key_version`. A key service never sees plaintext.
6. **Step-up gets stronger without a weak fallback (stage 2, WebAuthn, Boss Rule 2).**
   - Once a passkey is enrolled, password step-up is disabled for owner actions.
   - Recovery is a single-use break-glass code with these properties:
     - it is sealed outside the box;
     - it is audited **before** it grants access, and a failed audit means denial;
     - it never bypasses a two-person rule;
     - using it alerts Craig. GateTest has no alert channel of its own today, so choosing one is part of the stage 2 decision.
   - The admin password is unchanged by this ADR. Moving it to a hash would invalidate every session and token, so it would need its own decision.
7. **The rules stay true.**
   - There is no in-memory secrets cache. The web process reads the status file per request, and the runtime keeps reading `process.env`, so the stateless control-plane rule stands.
   - Scheduled work runs on box systemd timers.

## 3. Stages

| Stage | What ships | What it retires | Needs Craig? |
|---|---|---|---|
| **1. Platform-owned (now)** | (a) The box pull: script, timer, path units, boot order, installer and runbook (GT-F.95). The same PR rewrites the env line of CLAUDE.md's deployment doctrine and the env section of `docs/ARCHITECTURE.md`, so the rules match the system. (b) The panel: source card, Pull now, Apply removals, per-row source, and plain-words reasons, including the header bug (GT-F.96). (c) Remove `platform.env.bak` and update `secrets-panel.md:28` in the same PR. (d) The rekey script's audit row joins its update in one statement, as in `store-pg.js:106-112`, because the HTTP driver has no interactive transactions. (e) Proof-on-save writes an audit row. (c), (d) and (e) are GT-F.97. (f) The box steps go on the owner queue. | The empty pull path; the master-key dependency for platform secrets; the plaintext backup; the misleading header | His hands only: mint the GateTest-tenant key and run the installer (section 5) |
| **2. Governed** | Passkey step-up with no password fallback for owner actions; roles (viewer, operator, owner) on the local override; signed audit export; incremental chain verification; the alert channel for break-glass | Password-only step-up | Yes: the roles model, the alert channel and the WebAuthn dependency (Boss Rule 2) |
| **3. Customer secrets** | The tenant namespace in GateTest's vault with the rules in §2.5; a `KeyProvider` interface (env now, a platform key service later); versioned rows with restore, via an additive migration that backfills existing rows as version 1, where rollback means ignoring the new table and delete keeps versions until retention expires; expiry reminders through the medic timer | — | Yes: customer data (Boss Rule 9) and any hosted key service (Boss Rule 7) |

**Asked of Tallrig** (sent 2026-10-28 to the Tallrig session, names only):
1. **Platform keys bound to an explicit tenant when minted.** `whoami` already shows the tenant, and GateTest's slug check refuses a mismatch, so this is about the key resolving correctly, not about safety.
2. **Cheap change checks on `/self/env`:** an ETag or version, so an unchanged poll is free and does not count toward the alarm. Alternatively, a webhook to the tenant when a secret changes.
3. **Name-bound AAD for tenant secrets.**
4. **Value history for tenant secrets.**

Until (1) ships, the slug check is what keeps GateTest's pull on its own tenant.

## 4. Why not the alternatives

- **Growing GateTest's own vault into the source of truth (revision 1).**
  - It duplicates a hardened panel the platform already runs.
  - It keeps a master key on every service box.
  - It would have forced GateTest to rebuild reveal limits, TOTP, alarms and audited pulls that Tallrig already has.
- **Copying Tallrig's panel code into GateTest.** It would tie two products' code together, which the estate rule against cross-contamination forbids, and still leave two sources of truth.
- **Pushing from Tallrig into the box over SSH or Tallrig's deploy agent.**
  - Tallrig's agent serves only Tallrig's own box.
  - Port 22 on GateTest's box has been closed since 2026-09-16.
  - A pull keeps the GateTest box at zero inbound connections.
- **A hosted secret manager** (Vault, AWS Secrets Manager, Doppler). It is a new vendor and a new bill (Boss Rules 2, 6 and 7) for a capability the platform already provides.

## 5. Box steps (Craig's hands; values never go through chat or a terminal echo)

1. In Tallrig, under "Connected apps", mint a platform key for the **GateTest** tenant. If the key resolves to another tenant, the pull refuses with `tenant_mismatch` and writes nothing.
2. On the box, in bash, append the key without echoing it, and keep the file at mode 0600:

   ```
   read -rs K && printf '\nTALLRIG_ENV_PULL_KEY=%s\n' "$K" | sudo tee -a /opt/gatetest/website/.env.local >/dev/null; unset K; sudo chmod 600 /opt/gatetest/website/.env.local
   ```

3. Once the stage 1 PR has pull-deployed, run `sudo bash /opt/gatetest/scripts/deploy/install-env-pull.sh`. The runbook `docs/ops/tallrig-env-pull.md` covers this step, including rollback.
4. Open `/admin/secrets`. The source card should read **fresh** and list the keys. Any name refused as `not_in_catalogue` is either added to `GATETEST_TALLRIG_EXTRA_NAMES` or removed in Tallrig.

Nothing else on the box changes. The local vault's master key is needed only if Craig wants the break-glass override. In that case the existing runbook, `docs/ops/secrets-panel.md:59-96`, applies as written:
- install the key with the `printf` form;
- keep an offline copy;
- run `install-secrets.sh` and the helper-unit reinstall steps;
- restart with `secrets-apply.sh`.
