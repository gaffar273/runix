# Runix in Docker: one image runs the API, the worker or the proxy (see compose.yaml), and the
# `caddy` target serves the dashboard and HTTPS. Builds for linux/amd64 and linux/arm64.
#
#   docker compose up -d --build

FROM node:24-alpine AS build
WORKDIR /srv/runix
COPY . .
RUN npm ci --no-audit --no-fund --loglevel=error \
 && npm run build:web --silent \
 && test -s apps/web/dist/index.html

FROM node:24-alpine AS runix
# The worker builds and runs apps with the host's Docker (its socket is mounted): it needs the
# Docker CLI with BuildKit, and Git to clone repositories.
RUN apk add --no-cache docker-cli docker-cli-buildx git openssl tini
WORKDIR /srv/runix
COPY --from=build /srv/runix /srv/runix
COPY infra/docker/entrypoint.sh /usr/local/bin/runix-entrypoint
COPY infra/docker/setup-key.sh /usr/local/bin/setup-key
RUN chmod 755 /usr/local/bin/runix-entrypoint /usr/local/bin/setup-key
ENV NODE_ENV=production \
    RUNIX_APP_NETWORK=direct \
    API_HOST=0.0.0.0 \
    PROXY_HOST=0.0.0.0
ENTRYPOINT ["/sbin/tini", "--", "runix-entrypoint"]
CMD ["api"]

FROM caddy:2.11.9-alpine AS caddy
COPY --from=build /srv/runix/apps/web/dist /srv/runix/apps/web/dist
COPY infra/Caddyfile infra/Caddyfile.http infra/runix-common.caddy /etc/caddy/
COPY infra/docker/caddy-entrypoint.sh /usr/local/bin/runix-caddy
RUN chmod 755 /usr/local/bin/runix-caddy
ENTRYPOINT ["runix-caddy"]
