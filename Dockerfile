FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=npm_ca \
    if [ -r /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi && npm ci --no-audit --no-fund

FROM dependencies AS build
COPY . .
RUN npm run build && npm prune --offline --omit=dev --no-audit

# Match the production server major so pg_dump and pg_restore are compatible.
FROM postgres:15-bookworm AS runtime
WORKDIR /app
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=build --chown=1000:1000 /app/dist ./dist
COPY --chown=1000:1000 server ./server
COPY --chown=1000:1000 migrations ./migrations
COPY --chown=1000:1000 deploy ./deploy
COPY --chown=1000:1000 package.json ./
RUN mkdir -p /data/assets /backups && chown 1000:1000 /data/assets /backups
ENV NODE_ENV=production PORT=8080 NODE_OPTIONS=--import=/app/deploy/database-url.mjs
USER 1000:1000
EXPOSE 8080
ENTRYPOINT []
CMD ["node", "server/main.mjs"]
