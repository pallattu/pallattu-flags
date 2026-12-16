FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/web/package.json ./packages/web/
COPY packages/openfeature-server/package.json ./packages/openfeature-server/
COPY packages/openfeature-web/package.json ./packages/openfeature-web/
COPY packages/react/package.json ./packages/react/
COPY packages/angular/package.json ./packages/angular/
COPY packages/cli/package.json ./packages/cli/
COPY server/package.json server/tsconfig.json ./server/
COPY ui/package.json ui/tsconfig.json ./ui/

RUN npm ci

COPY packages/core/src ./packages/core/src
COPY server/src ./server/src
COPY ui/src ./ui/src
COPY ui/public ./ui/public

RUN npm run build -w @pallattu/flags \
 && npm run build -w @pallattu/flags-server \
 && npm run build -w @pallattu/flags-ui \
 && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    SQLITE_PATH=/data/pallattu-flags.sqlite

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/core/package.json ./packages/core/package.json
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/server/package.json ./server/package.json
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/ui/package.json ./ui/package.json
COPY --from=builder /app/ui/public ./ui/public

RUN mkdir -p /data && chown -R node:node /app /data

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e 'fetch("http://127.0.0.1:8080/healthz").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'

CMD ["node", "server/dist/index.js"]
