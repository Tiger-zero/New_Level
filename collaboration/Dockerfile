FROM node:24-bookworm-slim
WORKDIR /srv
ENV NODE_ENV=production
COPY --chmod=0644 package.json package-lock.json ./
RUN --mount=type=secret,id=npm_ca \
    if [ -r /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi && \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --chmod=0644 document.mjs server.mjs ./
USER node
EXPOSE 1234
HEALTHCHECK --interval=10s --timeout=4s --start-period=5s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:1234/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","server.mjs"]
