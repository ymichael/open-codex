# syntax=docker/dockerfile:1.7
FROM oven/bun:1.3 AS builder

WORKDIR /app

COPY codex-cli/package.json codex-cli/bun.lock ./
RUN bun install --frozen-lockfile

COPY codex-cli/src/ ./src/
COPY codex-cli/tsconfig.json ./
COPY codex-cli/require-shim.js ./

RUN bun build --target=bun --outdir=dist src/sse-agent.ts

FROM oven/bun:1.3-alpine AS runtime

ENV BUN_ENV=production \
    NODE_ENV=production

RUN addgroup -S app && adduser -S -G app app

WORKDIR /app
COPY --from=builder /app/dist/sse-agent.js ./dist/sse-agent.js
COPY --from=builder /app/src/ ./src/

USER app

ENTRYPOINT ["bun", "run", "dist/sse-agent.js"]
