#!/bin/bash
# Tizen SDK in Docker: the image is pulled once and kept (unless REMOVE_IMAGE=1), containers are removed.

TIZEN_IMAGE="${JELLYFIN_TIZEN_IMAGE:-vitalets/tizen-webos-sdk:3.0}"
DOCKER_USED=0
CONTAINER=""

# Time limits, seconds: generous, they are only there so that a hang doesn't stop all updates (overrides are for
# tests only). The image is ~2 GB; an installation signs the app and installs it over the network.
PULL_TIMEOUT="${JELLYFIN_TIZEN_PULL_TIMEOUT:-3600}"
INSTALL_TIMEOUT="${JELLYFIN_TIZEN_INSTALL_TIMEOUT:-900}"
DUID_TIMEOUT="${JELLYFIN_TIZEN_DUID_TIMEOUT:-120}"
DOCKER_TIMEOUT=120 # docker info, image inspect, rm, rmi

# Make sure Docker works and the image is present (pulls it). Returns 1 and sets DOCKER_ERROR on error.
docker_prepare() {
    DOCKER_ERROR=""

    if ! command -v docker >/dev/null; then
        DOCKER_ERROR="Docker not found: install Container Manager"
        return 1
    fi

    if [ "$(uname -m)" != x86_64 ]; then
        DOCKER_ERROR="Tizen SDK image requires an x86_64 NAS (this one is $(uname -m))"
        return 1
    fi

    if ! run_limited "$DOCKER_TIMEOUT" docker info >/dev/null 2>&1; then
        DOCKER_ERROR="Docker is not running: start Container Manager"
        return 1
    fi

    DOCKER_USED=1

    if ! run_limited "$DOCKER_TIMEOUT" docker image inspect "$TIZEN_IMAGE" >/dev/null 2>&1; then
        log "Downloading Docker image $TIZEN_IMAGE"

        local rc=0
        run_limited "$PULL_TIMEOUT" docker pull -q "$TIZEN_IMAGE" >/dev/null 2>&1 || rc=$?

        if [ "$rc" = 124 ]; then
            DOCKER_ERROR="Can't download Docker image $TIZEN_IMAGE: timed out after $((PULL_TIMEOUT / 60)) min"
            return 1
        elif [ "$rc" != 0 ]; then
            DOCKER_ERROR="Can't download Docker image $TIZEN_IMAGE"
            return 1
        fi
    fi
}

# Run container/<script> for TV `ip` within `limit` seconds, with extra docker arguments. Output goes to
# stdout/stderr. Returns 124 if the time is up.
docker_run_script() {
    local script="$1" ip="$2" limit="$3" rc=0
    shift 3

    CONTAINER="jellyfin-tizen-${script%.sh}-$$-${ip//./-}"

    run_limited "$limit" docker run --name "$CONTAINER" --rm --network host -v "$CONTAINER_DIR:/scripts:ro" \
        -e TV_IP="$ip" "$@" --entrypoint bash "$TIZEN_IMAGE" "/scripts/$script" || rc=$?

    [ "$rc" != 124 ] || echo "ERROR: $script for TV $ip timed out after $((limit / 60)) min" >&2

    # A stopped `docker run` (timeout) leaves the container running
    run_limited "$DOCKER_TIMEOUT" docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    CONTAINER=""
    return "$rc"
}

# Sign `package_dir` and install it to TV `ip` (see container/install.sh)
docker_install() {
    local ip="$1" package_dir="$2" out_dir="$3"
    local args=(-v "$package_dir:/work/package:ro" -v "$out_dir:/work/out"
        -e REINSTALL="${REINSTALL:-0}" -e USE_CUSTOM_CERT -e AUTHOR_PASSWORD -e DISTRIBUTOR_PASSWORD)

    [ "${USE_CUSTOM_CERT:-0}" != 1 ] || args+=(-v "$CERTS_DIR:/certs:ro")

    mkdir -p "$out_dir"
    docker_run_script install.sh "$ip" "$INSTALL_TIMEOUT" "${args[@]}"
}

# Print the DUID of TV `ip` (see container/duid.sh)
docker_duid() {
    docker_run_script duid.sh "$1" "$DUID_TIMEOUT"
}

# Remove a leftover container, and the image if REMOVE_IMAGE=1. Safe to call anytime.
docker_cleanup() {
    [ "$DOCKER_USED" = 1 ] || return 0

    [ -z "$CONTAINER" ] || run_limited "$DOCKER_TIMEOUT" docker rm -f "$CONTAINER" >/dev/null 2>&1 || true

    if [ "${REMOVE_IMAGE:-0}" = 1 ] && run_limited "$DOCKER_TIMEOUT" docker image inspect "$TIZEN_IMAGE" >/dev/null 2>&1; then
        run_limited "$DOCKER_TIMEOUT" docker rmi "$TIZEN_IMAGE" >/dev/null 2>&1 || log "WARNING: Can't remove Docker image $TIZEN_IMAGE"
    fi
}
