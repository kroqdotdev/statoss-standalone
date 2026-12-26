# Caddy for the proxy profile in docker-compose.yml: the published Caddy
# image with its Alpine packages upgraded, and the same Caddy release built
# again with a newer Go and the Go modules below, as security fixes reach
# them before they reach Caddy's own image. Build it from this folder:
#
#   docker build -t statoss-caddy caddy
#
# The published image is ghcr.io/kroqdotdev/statoss-caddy. The Caddy
# release is the one in the two FROM lines naming caddy; once a release has
# caught up with a module below, its pin goes.

FROM --platform=$BUILDPLATFORM caddy:2.11.9-alpine AS release

FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine AS build
ARG TARGETOS
ARG TARGETARCH
RUN go install github.com/caddyserver/xcaddy/cmd/xcaddy@v0.4.7
COPY --from=release /usr/bin/caddy /usr/local/bin/caddy-release
# golang.org/x/net for GO-2026-6860 and GO-2026-7051, klauspost/compress
# for GHSA-fpmh-frq8-7rj8; Go 1.27.5 for GO-2026-7038 and GO-2026-7052.
RUN version=$(caddy-release version | cut -d' ' -f1) \
    && GOOS=$TARGETOS GOARCH=$TARGETARCH CGO_ENABLED=0 \
    xcaddy build "$version" --output /caddy \
    --replace golang.org/x/net=golang.org/x/net@v0.64.0 \
    --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.2

FROM caddy:2.11.9-alpine
# Alpine's security fixes reach the Caddy image only when it is rebuilt, so
# they are installed here; pass a new PACKAGES_CHECKED to rebuild past a
# cached upgrade.
ARG PACKAGES_CHECKED=never
RUN echo "packages checked: ${PACKAGES_CHECKED}" && apk upgrade --no-cache
COPY --from=build /caddy /usr/bin/caddy
RUN caddy version
