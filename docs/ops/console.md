# Mission Control (console) operations

Design: `docs/plans/ADR-008-mission-control.md`. This file collects the operator-facing facts per stage; sections are added by the stage that ships them.

## Step-up

Code: `website/app/lib/control/stepup/`, routes `website/app/api/control/stepup/`, tables `control_passkeys`, `control_totp`, `control_recovery_codes`, `control_stepup_challenges`, `control_stepup_grants`, `control_stepup_attempts`, `control_stepup_lockouts` (migrations `0020` to `0025`).

- **What it is.** Every action marked `stepUp` needs a grant. A grant is minted only after a passkey assertion, a TOTP code or a recovery code verifies; it is single use, bound to `(session, action, sha256(input))`, and lives 5 minutes. The action consumes it with `consumeStepUpGrant(sessionId, action, inputSha256)`, one atomic `UPDATE ... WHERE used_at IS NULL AND expires_at > now() RETURNING`.
- **Passkeys.** `@simplewebauthn/server` 14.0.3 and `@simplewebauthn/browser` 14.0.0, pinned exactly. The relying party id and origin come from `siteUrl()` (so `NEXT_PUBLIC_BASE_URL` decides them). A signature counter that does not advance is refused as a cloned authenticator. Challenges live in Postgres for 5 minutes and are single use.
- **TOTP.** RFC 6238, SHA1, 6 digits, 30 s, +-1 step. The secret is encrypted with the secrets-vault key (`GATETEST_SECRETS_MASTER_KEY`); without it enrolment and verification are refused. A used step cannot be replayed. The first good code confirms enrolment and returns 10 recovery codes once; they are stored hashed and each works once.
- **Lockout.** 5 failures in 15 minutes for a `(login, ip)` locks that pair for 24 hours (the next attempt is refused with 429). If Postgres is unreachable every step-up route refuses (503); nothing falls open.
- **Adding a factor** once one exists needs a `stepup.enroll` grant, so a stolen session cannot enrol its own authenticator.
- **Unlocking a lockout** (owner, by hand): `DELETE FROM control_stepup_lockouts WHERE login = '<login>'`.
- **Wiring status.** The routes use `lib/control/stepup/authz-contract.ts`, a fail-closed shim (503) until the core authz module merges; then swap the one import in `stepup/http.ts` to `../authz` and delete the shim.
