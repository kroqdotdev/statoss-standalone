# StatOSS in one image: the dashboard, the status pages, the checks and the
# alerts, on SQLite. It needs no setting to start: the database and the
# server's own secrets are made in /data.
#
# The build runs on the machine's own platform whatever the image's is: its
# output is JavaScript, but for better-sqlite3, which ships a binary for
# every platform. Only the last stage runs on the target's.
FROM --platform=$BUILDPLATFORM node:22-trixie-slim AS build
RUN corepack enable
WORKDIR /app
# better-sqlite3 needs no compiler, since its binaries come with it, but pnpm
# sees its binding.gyp and starts node-gyp all the same, which fails without
# these. The binaries want glibc 2.38 or newer: Debian trixie, not bookworm.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
# The build opens a database of its own, thrown away with this stage.
RUN DB_PATH=/tmp/build.db NEXT_TELEMETRY_DISABLED=1 pnpm build && node scripts/bundle.mjs && rm -rf .next/cache
# The build carries better-sqlite3's binary for this machine only: put the one
# for the image's platform in its place. The Uptime Kuma importer uses the
# server's copy, which Next keeps under a hashed name: give it its own name too.
ARG TARGETARCH
RUN arch=$([ "${TARGETARCH:-$(dpkg --print-architecture)}" = arm64 ] && echo arm64 || echo x64) \
    && binary=/app/node_modules/better-sqlite3/prebuilds/linux-$arch.node \
    && cd .next/standalone/node_modules \
    && ln -sfn .pnpm/better-sqlite3@*/node_modules/better-sqlite3 better-sqlite3 \
    && test -f better-sqlite3/package.json \
    && rm -f better-sqlite3/prebuilds/*.node \
    && cp "$binary" better-sqlite3/prebuilds/

FROM node:22-trixie-slim AS run
LABEL org.opencontainers.image.title="statoss-standalone" \
      org.opencontainers.image.description="Self-hosted uptime monitoring, status pages, on-call and error tracking." \
      org.opencontainers.image.source="https://github.com/kroqdotdev/statoss-standalone" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
# Debian's security fixes reach the Node image only when it is rebuilt, so
# they are installed here. Then ping, for ping monitors: setuid, so the node
# user can send an echo on hosts that do not open ICMP sockets to every
# group. A build cache would keep an old upgrade; the image workflow passes
# a new PACKAGES_CHECKED on every build, so this step runs each time.
ARG PACKAGES_CHECKED=never
RUN echo "packages checked: ${PACKAGES_CHECKED}" && apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends iputils-ping \
    && rm -rf /var/lib/apt/lists/* \
    && chmod u+s "$(command -v ping)"
# npm, corepack and yarn come with the Node image and never run here; they
# go, with the vulnerabilities in their own dependencies.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
# The commit and the release this image was built from.
ARG GIT_SHA=""
ARG RELEASE=""
# Everything the app keeps is in /data: the database, secrets.json, and the
# optional config.yaml with its incidents folder.
# Host lookups share libuv's thread pool, four threads unless told. A few
# names that hang would hold up every other check's lookup. Password hashes
# run there too, 32 MB apiece, so it is not larger still.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    CONFIG_PATH=/data/config.yaml \
    DB_PATH=/data/statoss.db \
    UV_THREADPOOL_SIZE=16 \
    BUILD_SHA=$GIT_SHA \
    BUILD_RELEASE=$RELEASE
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --chown=node:node public ./public
COPY --chown=node:node drizzle ./drizzle
# The prober, so the same image runs as a check location of its own with
# `node prober/prober.mjs`. ghcr.io/kroqdotdev/statoss-prober is smaller.
COPY --chown=node:node prober/*.mjs ./prober/
# `admin` manages accounts from a shell in the container, and `import-kuma`
# brings over an Uptime Kuma database (scripts/bundle.mjs).
COPY --from=build --chown=node:node /app/.next/cli ./cli
RUN for name in admin import-kuma; do \
      printf '#!/bin/sh\nexec node /app/cli/%s.mjs "$@"\n' "$name" > "/usr/local/bin/$name" \
      && chmod 755 "/usr/local/bin/$name" || exit 1; \
    done
# A new named volume inherits this ownership. A folder of the host must be
# writable by uid 1000 (docker-compose.yml sees to it).
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE 3000
# /api/live opens the database, so a container that cannot read its file is
# unhealthy. Bash asks, since a Node process per check cost 190 ms of CPU;
# every 2 seconds for the first two minutes, until it answers, so the
# container reads healthy soon after a start, even after a slow migration.
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s --start-interval=2s --retries=3 \
    CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${PORT:-3000} && printf 'GET /api/live HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n' >&3 && read -r -t 4 _ code _ <&3 && [ \"$code\" -lt 500 ]"]
CMD ["node", "server.js"]
