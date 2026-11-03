# Handoff: 2026-11-03, account ccanty48co → ccantynz@gmail.com

Craig switched accounts because usage reached 95%. Read this note, then [the chat history](CHATLOG_2026-10-31_to_2026-11-03_ccanty48co.md) (public IPs redacted), then `docs/handoff/LEDGER.json` (entry `record-session-2026-11-03-handoff`).

## State at handoff

- **Production (box 161)** is healthy and serves current main through pull-deploy. Main moved to cb6b5434 at handoff; re-read `/api/platform-status` before relying on that.
- **Every branch with work on it is pushed.** The only unmerged work branch is `fix/bootstrap-scan-users` (WIP, see below).

### Merged 2026-11-02/03

| Area | PRs |
|---|---|
| Zero-trust security | 7824 tenant scoping; 7827 Origin/CSRF; 7830 one SSRF guard; 7834 repo ownership proven by the git host; 7838 and 7844 step-up live and bound to the session; 7842 no Host-derived self-calls |
| Data | 7855 pg driver behind `db.ts` (Neon or local Postgres); 7853 Neon→own-Postgres migration with verification; 7856 audit log actually writes (awaited `sql.unsafe` was a silent no-op) |
| Deploy | 7850 a refused deploy names its files; 7858 one deploy lock |
| Infrastructure | 7854 ADR-009 own box (gatetest-1) with snapshot-anchored backups; 7877 host hardening, `verify-host.sh`, backup role; 7886 bootstrap apostrophe bug; 7888 verify-host listener judging by verified owner |
| Security design | 7876 ADR-010 scanner isolation: design plus prototype, flag OFF |
| Rules | 7889 bashSafety `apostrophe-in-param-expansion` |
| Precision and recall | 7755, 7788, 7794, 7813, 7840, 7843 |

### In flight

1. **gatetest-1 is NOT bootstrapped.**
   - Vultr Chicago, `vhp-2c-4gb-amd`, Ubuntu 24.04. The address is in Craig's Vultr and in this Mac's `~/.ssh/config` alias `gatetest-1`, never in git.
   - The second bootstrap run reached the units step, then failed with `gatetest-scan-egress.nft: User does not exist`. ADR-010's nft rules name the `gatetest-scan` and `gatetest-scanjob` users, which nothing creates yet.
   - The fix is WIP on branch `fix/bootstrap-scan-users` at head 897d396d. It is pushed, with no PR yet.
     - It creates those users first, as locked accounts, via `systemd-sysusers`.
     - It adds `scripts/ops/bootstrap-docker-proof.sh --full`, which runs the whole bootstrap under systemd as PID 1 on ubuntu:24.04. The run and the rerun both exit 0. `verify-host --profile app` shows 93 PASS and 2 FAIL; both FAILs are container-only.
     - It also fixes the ssh socket-activation reload, the Node tarball uids, the dbus reload polkitd needs, and some verify-host false results.
     - Still to do before merge: on that head, run the full and quick scans and the second half of the fast suite; then open the PR, get an independent review, and merge.
   - Next: finish it, review it, merge it, then re-run `~/gatetest-setup-box1.sh` on this Mac. It is idempotent and prints no secrets.
2. **gatetest-backup-1 (Vultr New York) is NOT bootstrapped.** It needs:
   - gatetest-1's backup public key;
   - Craig's GPG recipient key, created on his Mac with `gpg --quick-gen-key "GateTest backups <admin@gatetest.io>" cv25519 encr never`, which has not been done yet;
   - then `scripts/new-box/offbox-enroll.sh` on gatetest-1.
3. **`verify-host.sh` at cb6b5434** has been shared with Tallrig, Gluecron, AlecRae and Jarvis. Gluecron's git-1 reads 42 PASS / 0 FAIL. Tallrig and AlecRae runs are pending on their side.
4. **Gluecron ci-1 runner labels.** GateTest's CI needs `self` (present). `[self-hosted, docker]` is used only by the dispatch-only `docker-build.yml`; ci-1 deliberately lacks Docker, and the rootless-podman shim is Craig's decision. The heavy tests need PostgreSQL `initdb` (in `/usr/lib/postgresql/17/bin`; `pg-local.js` falls back to it) and `flock`, both present.

## Waiting on Craig

These are mirrored in `docs/ops/blocking-on-craig.json`.

- **Backup GPG key.** Create it, then keep the private key and passphrase in the password manager.
- **Database copy window.** Choose a short window for the Neon→local copy. The site stops during it, because there is no read-only mode.
- **ADR-010 decisions (§10).**
  - Execute stages 2–4. The web unit leaves root first.
  - Choose the Gluecron mechanism for per-job, read-only, expiring tokens.
  - Give the worker a separate spend-capped AI key.
- **Rotate after ADR-010 stage 2.** The owner-level `GLUECRON_API_TOKEN`, the GitHub PAT, the App private key, Stripe, the AI key and the DB password. All were reachable from the scan path while it ran as root.
- **Box 161 cannot be destroyed yet.** It still hosts Gluecron (moving to git-1, date not set), the Tallrig `vapron-dns` secondary, and the only copy of Jarvis's memory DB. GateTest itself is ready to leave it: keys copied, data on Neon.
- **GitHub sign-in.** Confirm whether it is the GitHub App's login or a separate OAuth App.
- **DNS moves last, separately.** That includes any move to Tallrig nameservers. gatetest.ai must keep serving or 301ing.

## Local-only items on Craig's Mac (not in git, by design)

- `~/gatetest-keys-161/`: box 161's env keys (29 names) and the box's hand-edit patch.
- `~/gatetest-setup-box1.sh`, `~/gatetest-copy-keys.sh`, `~/gatetest-recover-161.sh`.
- `~/.ssh/config` aliases `gatetest-1` and `gatetest-backup-1`.

## Rules learned this session

- Never push to main directly. Craig asked once; a PR was used, because every merge deploys.
- The platforms stay separate (ADR-007). GateTest is its own box **and** a Tallrig tenant through public APIs only.
- Never commit an IP address.
- Run new box scripts end to end on a real or containerised box before relying on them. Two bootstrap bugs were found only that way.
