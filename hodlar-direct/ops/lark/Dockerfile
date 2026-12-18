FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
WORKDIR /app/ops

FROM base AS build
COPY ops/package.json ops/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
COPY out/HODLARVault.sol/HODLARVault.json /tmp/vault.json
RUN node -e "require('node:fs').writeFileSync('/tmp/abi.json', JSON.stringify({abi:require('/tmp/vault.json').abi}))"

FROM base
ARG VCS_REF
ENV NODE_ENV=production REVISION=${VCS_REF}
LABEL org.opencontainers.image.revision=${VCS_REF} \
      org.opencontainers.image.source="https://github.com/galacticcouncil/money-market"
COPY --from=build /app/ops/node_modules ./node_modules
COPY --from=build /tmp/abi.json /app/out/HODLARVault.sol/HODLARVault.json
COPY ops/board.mjs ops/bot.mjs ops/examples.mjs ops/hydration.mjs ops/observe.mjs ops/policy.mjs ./
COPY ops/web/index.html ops/web/board.js ops/web/batch.js ops/web/style.css ./web/
COPY ops/web/assets/ ./web/assets/
COPY ops/lark/server.mjs ops/lark/batch.mjs ops/lark/yields.mjs ops/lark/insights.mjs ops/lark/prime.mjs ./lark/
USER node
EXPOSE 8080
HEALTHCHECK --interval=20s --timeout=5s --start-period=90s --retries=4 \
  CMD ["node","-e","fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "lark/server.mjs"]
