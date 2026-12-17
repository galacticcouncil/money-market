FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ARG VCS_REF
LABEL org.opencontainers.image.revision=${VCS_REF} \
      org.opencontainers.image.source="https://github.com/galacticcouncil/money-market"
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY lark0/maturities.mjs ./
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node","-e","process.exit(Date.now()-require('node:fs').statSync('/tmp/healthy').mtimeMs<150000?0:1)"]
ENTRYPOINT ["node","maturities.mjs"]
