# A StatOSS prober on its own: Node, the system's ping for ping monitors,
# and the files in this folder, nothing else. Build it from this folder:
#
#   docker build -t statoss-prober prober
#
# The published image is ghcr.io/kroqdotdev/statoss-prober.
FROM node:22-trixie-slim
# Debian's security fixes reach the Node image only when it is rebuilt, so
# they are installed here; pass a new PACKAGES_CHECKED to rebuild past a
# cached upgrade. Some kernels, Fly.io's among them, leave unprivileged echo
# requests off, so ping runs setuid, as Debian used to ship it, and drops
# root once its socket is open.
ARG PACKAGES_CHECKED=never
RUN echo "packages checked: ${PACKAGES_CHECKED}" && apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends iputils-ping \
    && rm -rf /var/lib/apt/lists/* \
    && chmod u+s /usr/bin/ping
# npm, corepack and yarn come with the Node image and never run here.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /prober
COPY *.mjs ./
ENV NODE_ENV=production
# Host lookups run on libuv's thread pool, four threads unless told
# otherwise; a few dead domains would hold up every other check's lookup.
ENV UV_THREADPOOL_SIZE=32
# IPv6 first where a site has it; the other family follows if it does not
# answer within a quarter second.
ENV NODE_OPTIONS=--dns-result-order=ipv6first
USER node
CMD ["node", "prober.mjs"]
