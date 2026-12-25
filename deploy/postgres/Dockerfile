FROM postgres:18.7-bookworm@sha256:d010eedf02d9fddccef1645e12d6ea4154b2b412606e130bc2149740613fcbc0

ENV POSTGRES_DB=longdoc \
    POSTGRES_PASSWORD_FILE=/run/doc-auth/admin-password \
    POSTGRES_INITDB_ARGS="--encoding=UTF8 --locale=C.utf8 --auth-host=scram-sha-256"
RUN --mount=type=bind,target=/src \
    install -m 0644 /src/10-longdoc.sql /docker-entrypoint-initdb.d/ && \
    install -m 0755 /src/20-ready.sh /docker-entrypoint-initdb.d/ && \
    install -m 0755 /src/entrypoint.sh /usr/local/bin/thinkflow-postgres && \
    install -m 0755 /src/healthcheck.sh /usr/local/bin/thinkflow-healthcheck
HEALTHCHECK --interval=3s --timeout=3s --retries=30 \
    CMD ["thinkflow-healthcheck"]
ENTRYPOINT ["thinkflow-postgres"]
CMD ["postgres"]
