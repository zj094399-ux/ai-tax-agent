FROM node:24-alpine

ARG GIT_SHA=unknown
ARG VERSION=development
ARG SOURCE_URL=unknown

LABEL org.opencontainers.image.title="Zhangling AI Backend" \
      org.opencontainers.image.revision="$GIT_SHA" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.source="$SOURCE_URL"

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    STORAGE_DRIVER=postgres

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node apps/backend/package.json apps/backend/package.json
RUN set -eu; \
    attempt=1; \
    until apk upgrade --no-cache \
        && apk add --no-cache postgresql17-client; do \
      if [ "$attempt" -ge 3 ]; then \
        exit 1; \
      fi; \
      sleep "$((attempt * 5))"; \
      attempt="$((attempt + 1))"; \
    done
RUN npm ci --omit=dev --ignore-scripts \
        --workspace @zhangling/backend \
        --include-workspace-root=false \
    && test ! -e node_modules/next \
    && node -e "require('pg')" \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --chown=node:node . .

RUN mkdir -p /app/data /app/backups /app/logs \
    && chown -R node:node /app/data /app/backups /app/logs

USER node

EXPOSE 3001

VOLUME ["/app/data", "/app/backups", "/app/logs"]

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health/ready').then(async r=>{const b=await r.json();process.exit(r.ok&&b.status==='ready'?0:1)}).catch(()=>process.exit(1))"

CMD ["node", "apps/backend/server/index.js"]
