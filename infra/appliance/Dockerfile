# GateTest Sovereign Verification Appliance — Hardened Standalone Air-Gap Image
#
# Zero-egress, read-only-root-compatible runtime for deterministic local scans.
# Build from repository root:
#   docker build -t gatetest-appliance -f infra/appliance/Dockerfile .
# Run completely offline with a read-only root filesystem:
#   docker run --rm --network=none --read-only \
#     --tmpfs /tmp:rw,noexec,nosuid,size=256m \
#     gatetest-appliance --help

FROM node:22-bookworm-slim AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

# Dedicated unprivileged appliance user (UID/GID 10001 >= 10001)
RUN groupadd --gid 10001 gatetest && \
    useradd --uid 10001 --gid 10001 \
      --home-dir /tmp --shell /usr/sbin/nologin --no-create-home gatetest

# Copy only production runtime artifacts (owned by root, world-readable, immutable)
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY bin ./bin
COPY src ./src
COPY lib ./lib
COPY packs ./packs
COPY website/app/data/rule-standing.json ./website/app/data/rule-standing.json

ENV NODE_ENV=production \
    GATETEST_AIRGAP=1 \
    GATETEST_OFFLINE=1 \
    GATETEST_NO_TELEMETRY=1 \
    GATETEST_ENFORCE_STANDING=1 \
    HOME=/tmp \
    TMPDIR=/tmp

USER 10001:10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "/app/bin/gatetest.js", "--version"]

ENTRYPOINT ["node", "/app/bin/gatetest.js"]
CMD ["--help"]
