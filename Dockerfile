FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=npm_ca \
    if [ -r /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi && npm ci --no-audit --no-fund

FROM dependencies AS build
RUN --mount=type=bind,source=web,target=/app/web \
    --mount=type=bind,source=public,target=/app/public \
    --mount=type=bind,source=index.html,target=/app/index.html \
    --mount=type=bind,source=vite.config.ts,target=/app/vite.config.ts \
    --mount=type=bind,source=tsconfig.json,target=/app/tsconfig.json \
    npm run build && npm prune --offline --omit=dev --no-audit

# Keep only the matching PostgreSQL client, never the database server.
FROM node:24-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client-15 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN --mount=type=bind,from=build,source=/app,target=/built \
    --mount=type=bind,target=/src \
    cp -R /built/node_modules /built/dist /src/server /src/migrations /src/package.json ./ && \
    mkdir deploy && cp /src/deploy/*.mjs deploy/ && \
    chmod -R a+rX /app && install -d -m 0700 -o 1000 -g 1000 /data/assets /backups && \
    pg_dump --version && pg_restore --version
ENV NODE_ENV=production PORT=8080 NODE_OPTIONS=--import=/app/deploy/database-url.mjs
USER 1000:1000
EXPOSE 8080
CMD ["node", "server/main.mjs"]
