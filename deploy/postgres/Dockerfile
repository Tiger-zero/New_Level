FROM postgres:17.6-bookworm@sha256:f3bd19c606e442c3d7bdfa8002e03fe260a1023351e0ea4598032022b68dd6e3

ENV POSTGRES_DB=longdoc \
    POSTGRES_PASSWORD_FILE=/run/doc-auth/admin-password \
    POSTGRES_INITDB_ARGS="--encoding=UTF8 --locale=C.utf8 --auth-host=scram-sha-256"
COPY --chmod=0644 10-longdoc.sql /docker-entrypoint-initdb.d/
COPY --chmod=0755 20-ready.sh /docker-entrypoint-initdb.d/
COPY --chmod=0755 entrypoint.sh /usr/local/bin/thinkflow-postgres
COPY --chmod=0755 healthcheck.sh /usr/local/bin/thinkflow-healthcheck
HEALTHCHECK --interval=3s --timeout=3s --retries=30 \
    CMD ["thinkflow-healthcheck"]
ENTRYPOINT ["thinkflow-postgres"]
CMD ["postgres"]
