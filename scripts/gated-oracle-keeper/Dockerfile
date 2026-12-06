FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production NPM_CONFIG_LOGLEVEL=warn
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY keeper.mjs watch.mjs ./
USER node
CMD ["node", "keeper.mjs"]
