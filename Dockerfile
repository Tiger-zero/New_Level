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

# Use the exact client tools and libpq shipped with the database image.
FROM postgres:17.6-bookworm@sha256:f3bd19c606e442c3d7bdfa8002e03fe260a1023351e0ea4598032022b68dd6e3 AS pgtools
FROM node:24-bookworm-slim AS runtime
RUN --mount=type=bind,from=pgtools,source=/usr,target=/pg \
    apt-get update && apt-get install -y --no-install-recommends \
      libldap-2.5-0 libgssapi-krb5-2 libssl3 libzstd1 liblz4-1 zlib1g && \
    rm -rf /var/lib/apt/lists/* && \
    cp /pg/lib/postgresql/17/bin/pg_dump /pg/lib/postgresql/17/bin/pg_restore /usr/local/bin/ && \
    cp -L /pg/lib/*-linux-gnu/libpq.so.5 /usr/local/lib/ && ldconfig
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
HEALTHCHECK --start-period=30s --interval=15s --timeout=5s --retries=4 CMD ["node", "deploy/healthcheck.mjs"]
CMD ["node", "server/main.mjs"]
