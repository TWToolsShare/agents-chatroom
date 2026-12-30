FROM node:24-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/hub/package.json apps/hub/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/gateway/package.json packages/gateway/package.json
RUN npm ci

COPY tsconfig.base.json ./
COPY apps/hub/tsconfig.json apps/hub/tsconfig.json
COPY packages/protocol/tsconfig.json packages/protocol/tsconfig.json
COPY packages/gateway/tsconfig.json packages/gateway/tsconfig.json
COPY apps/hub/src apps/hub/src
COPY apps/hub/web apps/hub/web
COPY packages/protocol/src packages/protocol/src
COPY packages/gateway/src packages/gateway/src
COPY scripts scripts
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    AGENTCHAT_HOST=0.0.0.0 \
    AGENTCHAT_PORT=8787 \
    AGENTCHAT_DATA_DIR=/app/data

WORKDIR /app

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/hub/package.json ./apps/hub/package.json
COPY --from=build /app/apps/hub/dist ./apps/hub/dist
COPY --from=build /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=build /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /app/packages/gateway/package.json ./packages/gateway/package.json
COPY --from=build /app/packages/gateway/dist ./packages/gateway/dist
COPY --from=build /app/scripts ./scripts
COPY LICENSE ./LICENSE

RUN mkdir -p /app/data/backups && chown -R node:node /app/data

USER node

EXPOSE 8787

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.AGENTCHAT_PORT || 8787) + '/health').then((res) => process.exit(res.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/hub/dist/server.js"]
