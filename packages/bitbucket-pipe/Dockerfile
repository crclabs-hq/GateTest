# GateTest Bitbucket Pipe Container Image
# Proprietary — All rights reserved (GateTest Limited). See https://gatetest.io/legal/terms.
#
# Build from repository root:
#   docker build -t registry.gatetest.io/gatetest/bitbucket-pipe:1.64.1 \
#     -f packages/bitbucket-pipe/Dockerfile .

FROM node:22.23.2-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22.23.2-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS runtime

LABEL org.opencontainers.image.title="GateTest Bitbucket Pipe" \
      org.opencontainers.image.description="GateTest static security and quality gate with Bitbucket Code Insights reporting" \
      org.opencontainers.image.vendor="GateTest Limited" \
      org.opencontainers.image.url="https://gatetest.io" \
      org.opencontainers.image.licenses="Proprietary — All rights reserved (GateTest Limited)"

RUN addgroup -S -g 10001 gatetest && \
    adduser -S -u 10001 -G gatetest -h /tmp -s /sbin/nologin gatetest

WORKDIR /app

COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY bin ./bin
COPY src ./src
COPY lib ./lib
COPY packs ./packs
COPY website/app/data/rule-standing.json ./website/app/data/rule-standing.json
COPY packages/bitbucket-pipe/pipe ./packages/bitbucket-pipe/pipe

ENV NODE_ENV=production \
    GATETEST_NO_TELEMETRY=1 \
    GATETEST_ENFORCE_STANDING=1 \
    HOME=/tmp \
    TMPDIR=/tmp

USER 10001:10001

ENTRYPOINT ["node", "/app/packages/bitbucket-pipe/pipe/run.js"]
