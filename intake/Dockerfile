# The error and log intake: Node, which runs the .ts files in this folder as
# they are, and nothing else. Built from this folder:
#   docker build -t statoss-standalone-intake intake
FROM node:24-trixie-slim
LABEL org.opencontainers.image.title="statoss-standalone-intake" \
      org.opencontainers.image.description="Takes errors and logs for StatOSS and writes them to ClickHouse." \
      org.opencontainers.image.source="https://github.com/kroqdotdev/statoss-standalone" \
      org.opencontainers.image.licenses="MIT"
# Debian's security fixes reach the Node image only when it is rebuilt, so
# they are installed here; pass a new PACKAGES_CHECKED to build past a
# cached upgrade.
ARG PACKAGES_CHECKED=never
RUN echo "packages checked: ${PACKAGES_CHECKED}" && apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
# npm, corepack and yarn come with the Node image and never run here.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /intake
# package.json says the .ts files are ES modules; .dockerignore leaves the
# tests and their fixtures out.
COPY package.json schema.sql *.ts ./
ENV NODE_ENV=production
USER node
EXPOSE 8080
# /health answers 200 once ClickHouse does and the app has written its keys.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 \
    CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${PORT:-8080} && printf 'GET /health HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n' >&3 && read -r -t 4 _ code _ <&3 && [ \"$code\" = 200 ]"]
# Give the container 1 GB (docker-compose.yml). The heap holds the rows
# waiting for ClickHouse (128 MB at most, writer.ts), the log rows waiting
# (64 MB, logs.ts), the source maps and sources cached (64 MB,
# symbolicate.ts) with the two being read (about twice their 16 MB at most
# each), the events waiting for them (8 MB as sent, ingest.ts) and the
# request being handled; request bodies and decoders sit outside it, 96 MB
# at most (decompress.ts). 448 MB of heap leaves room for all of them.
CMD ["node", "--max-old-space-size=448", "server.ts"]
