FROM node:24-alpine AS build

WORKDIR /workspace/AI财税员工

COPY package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/package.json
COPY apps/frontend/package.json apps/frontend/package.json
COPY packages/api-contract/package.json packages/api-contract/package.json
COPY scripts/npm-ci-with-retry.mjs scripts/npm-ci-with-retry.mjs
RUN node scripts/npm-ci-with-retry.mjs --workspace @zhangling/frontend --include-workspace-root

COPY apps/frontend apps/frontend
COPY packages/api-contract packages/api-contract

RUN node --run build:frontend

FROM nginxinc/nginx-unprivileged:1.30.3-alpine3.23-slim

USER root
RUN set -eu; \
    attempt=1; \
    until apk upgrade --no-cache; do \
      if [ "$attempt" -ge 3 ]; then \
        exit 1; \
      fi; \
      sleep "$((attempt * 5))"; \
      attempt="$((attempt + 1))"; \
    done
USER 101

ARG GIT_SHA=unknown
ARG VERSION=development
ARG SOURCE_URL=unknown

LABEL org.opencontainers.image.title="Zhangling AI Frontend" \
      org.opencontainers.image.revision="$GIT_SHA" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.source="$SOURCE_URL"

COPY apps/frontend/deployment/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /workspace/AI财税员工/apps/frontend/dist /usr/share/nginx/html
