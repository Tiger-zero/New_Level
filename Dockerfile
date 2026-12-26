FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS web
WORKDIR /build
COPY package.json package-lock.json ./
# Keep npm's tarballs out of the exported node_modules layer.
RUN --mount=type=cache,target=/root/.npm --mount=type=secret,id=npm_ca \
    if [ -r /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi && npm ci --prefer-offline --no-audit --no-fund
RUN --mount=type=bind,source=web,target=/build/web \
    --mount=type=bind,source=public,target=/build/public \
    --mount=type=bind,source=index.html,target=/build/index.html \
    --mount=type=bind,source=vite.config.ts,target=/build/vite.config.ts \
    --mount=type=bind,source=tsconfig.json,target=/build/tsconfig.json npm run build

# A backend-only rebuild needs just the frontend output from the remote cache.
FROM scratch AS webdist
COPY --from=web /build/dist/ /dist/

FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS backend
WORKDIR /go/src/thinkflow
# Only production Go inputs and the embedded files affect compilation.
COPY go.mod go.sum *.go ./
COPY server/ server/
COPY migrations/ migrations/
ARG TARGETOS TARGETARCH
RUN --mount=type=bind,from=webdist,source=/dist,target=/go/src/thinkflow/dist \
    --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=secret,id=npm_ca \
    if [ -r /run/secrets/npm_ca ]; then export SSL_CERT_FILE=/run/secrets/npm_ca; fi && \
    go mod download && go mod verify && \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -tags production -trimpath -ldflags="-s -w" -o /out/thinkflow .

# Use the database image's matching client tools and libraries for both architectures.
FROM postgres:18.7-bookworm@sha256:d010eedf02d9fddccef1645e12d6ea4154b2b412606e130bc2149740613fcbc0 AS pgtools
RUN mkdir -p /tools/bin /tools/lib && \
    cp /usr/lib/postgresql/18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_restore /tools/bin/ && \
    ldd /tools/bin/* | awk '$2=="=>" && $3 ~ /^\// && $1 !~ /^(libc|libm|libpthread|libdl|librt|libresolv)\.so/ {print $3}' \
      | sort -u | xargs -r cp -Lt /tools/lib/

# The integration tests use the same binaries and libpq as the runtime.
FROM scratch AS pgclient
COPY --from=pgtools /tools/ /

FROM debian:bookworm-slim
COPY --from=backend /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=pgtools /tools/ /usr/local/
COPY --from=backend /out/thinkflow /usr/local/bin/thinkflow
RUN ldconfig && pg_dump --version && pg_restore --version && \
    useradd --uid 1000 --no-create-home --shell /usr/sbin/nologin thinkflow && \
    install -d -m 0700 -o 1000 -g 1000 /data/assets /backups
ENV PORT=8080
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --start-period=30s --interval=15s --timeout=5s --retries=4 CMD ["thinkflow", "health"]
CMD ["thinkflow"]
