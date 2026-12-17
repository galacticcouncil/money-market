FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
WORKDIR /app/ops

FROM base AS build
COPY ops/package.json ops/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit

FROM base
ARG VCS_REF
ENV NODE_ENV=production REVISION=${VCS_REF}
LABEL org.opencontainers.image.revision=${VCS_REF} \
      org.opencontainers.image.source="https://github.com/galacticcouncil/money-market"
COPY --from=build /app/ops/node_modules ./node_modules
COPY ops/hydration.mjs ./
COPY ops/lark/depositor.mjs ./lark/
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node","-e","process.exit(Date.now()-require('node:fs').statSync('/tmp/healthy').mtimeMs<480000?0:1)"]
ENTRYPOINT ["node","lark/depositor.mjs"]
