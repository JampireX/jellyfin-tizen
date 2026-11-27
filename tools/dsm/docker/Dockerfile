# Jellyfin Tizen updater for Synology Container Manager (see tools/dsm/README.md).
# A small image with the updater scripts and the Docker CLI: through the Docker socket of the NAS it pulls the
# Tizen SDK image and runs the SDK container that signs and installs the app.
# Build context: tools/dsm

FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

# coreutils/findutils/grep/sed/tar: GNU tools the scripts are tested with; util-linux-misc: nsenter (DSM notifications);
# socat, websocat: Wake-on-LAN and the remote control API of the TV (night updates)
RUN apk add --no-cache bash ca-certificates coreutils curl docker-cli findutils gawk grep iproute2 sed socat tar \
        tzdata util-linux-misc websocat

COPY . /app

RUN chmod 755 /app/*.sh /app/container/*.sh /app/docker/*.sh \
    && ln -s /app/docker/updater.sh /usr/local/bin/updater

ENV WORK_DIR=/volume1/docker/jellyfin-tizen \
    CONTAINER_NAME=jellyfin-tizen-updater \
    CHECK_INTERVAL=60 \
    JELLYFIN_TIZEN_LOG_STDOUT=1

LABEL org.opencontainers.image.title="jellyfin-tizen-updater" \
      org.opencontainers.image.description="Keeps Jellyfin for Tizen up to date on Samsung TVs from a Synology NAS" \
      org.opencontainers.image.source="https://github.com/JampireX/jellyfin-tizen" \
      org.opencontainers.image.licenses="MPL-2.0"

ENTRYPOINT ["/app/docker/entrypoint.sh"]
