# Sovereign Multi-Repo Static Compliance Portal

Generate an always-on, zero-JavaScript, zero-egress static HTTPS compliance portal across all enterprise repositories so executives, security leads, and external auditors can inspect offline-verified GateTest evidence without running a local loopback process.

## Why Static HTTPS Over Loopback

- **Always-on internal URL:** Publish the generated directory to any internal HTTPS host so stakeholders bookmark one URL instead of starting a local workstation server.
- **Zero client-side JavaScript:** Every page embeds a strict Content Security Policy (`default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`) with zero `<script>` tags and zero external CDNs.
- **Offline cryptographic verification:** Ed25519 merge attestations, signed EU CRA Technical Annexes, signed EU AI Act conformity dossiers, and hash-chained attestation ledgers are verified offline at build time.
- **Four-state honesty:** Missing directories, empty evidence folders, and refused symlinks render explicitly as `NOT CHECKED` or `BLOCKED` and are never hidden or coerced to `PASSED`.

## Input Layout (`--repos-dir`)

Place one subdirectory per repository under `--repos-dir`. Directory names must match `^[a-z0-9][a-z0-9._-]{0,63}$` and must not contain `..` or be symlinks:

```text
evidence-fleet/
├── payments-core/
│   ├── report.json
│   ├── attestation.ed25519.json
│   ├── sbom.cdx.json
│   ├── aibom.cdx.json
│   ├── cra-annex.dsse.json
│   ├── eu-ai-act.dsse.json
│   └── public.pem              # Optional per-repository Ed25519 override
└── ledger-service/
    ├── report.json
    ├── attestation.ed25519.json
    └── sbom.cdx.json
```

If a repository directory includes `public.pem`, it overrides the shared `--pubkey` for that repository only.

## Generating the Portal

```bash
node bin/gatetest-portal.js \
  --repos-dir ./evidence-fleet \
  --out ./dist/compliance-portal \
  --pubkey ./keys/sovereign-ed25519.pub.pem \
  --title "Enterprise Sovereign Compliance Portal" \
  --json
```

### Generated Artifacts

- `<out>/index.html` — Executive KPI strip, repository compliance matrix, portal SHA-256 digest, and explicit `NOT CHECKED` / refused entries table.
- `<out>/repos/<slug>/index.html` — Full per-repository audit dashboard with zero-JS navigation back to `../../index.html`.
- `<out>/portal-manifest.json` — Machine-readable manifest (`schemaVersion: 1`) with deterministic `portalDigestSha256` and per-repository digests.

### CLI Exit Codes

| Exit Code | Meaning |
| --- | --- |
| `0` | Portal generated successfully (`PASSED`, `ADVISORY`, or `BLOCKED` without `--fail-on-blocked` so CI can still publish red dashboards). |
| `1` | Portal generated with `BLOCKED` verdict when `--fail-on-blocked` is enabled. |
| `2` | Invalid arguments, missing or empty `--repos-dir` (`NOT CHECKED`), or `O_NOFOLLOW` symlink refusal. |

## Hosting on an Internal HTTPS Target

### 1. Internal Object Storage + Reverse Proxy / CDN

Sync `<out>/` to a private S3-compatible bucket fronted by your internal HTTPS proxy (SSO / mTLS protected) with `Cache-Control: private, no-store` on HTML and JSON responses.

### 2. Nginx Static Virtual Host

```nginx
server {
    listen 443 ssl http2;
    server_name compliance.internal.example;

    root /var/www/gatetest-compliance-portal;
    index index.html;

    add_header Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    add_header Referrer-Policy "no-referrer" always;
    add_header Cache-Control "private, no-store" always;

    location / {
        try_files $uri $uri/ =404;
    }
}
```

### 3. Internal CI Pages / Artifact Publishing

Run `gatetest-portal` in a scheduled or post-merge compliance job and upload `<out>/` as the static Pages artifact. Compare `portalDigestSha256` in `portal-manifest.json` across runs to audit estate-wide drift deterministically.

## Containment and Security Invariants

- All reads of `--pubkey`, per-repo `public.pem`, and compliance files use `O_NOFOLLOW` and canonical realpath containment.
- Symlinked repository entries inside `--repos-dir` are skipped and logged visibly in `notChecked`.
- Symlinked `--out` directories or pre-planted output symlinks fail closed with exit code `2`.
- Output files are written atomically via `O_CREAT | O_EXCL | O_NOFOLLOW` temporary files followed by rename.
