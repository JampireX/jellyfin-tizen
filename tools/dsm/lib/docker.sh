#!/bin/bash
# Tizen SDK in Docker: the image is pulled once and kept (unless REMOVE_IMAGE=1), containers are removed.

TIZEN_IMAGE="${JELLYFIN_TIZEN_IMAGE:-vitalets/tizen-webos-sdk:3.0}"
DOCKER_USED=0
CONTAINER=""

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

    if ! docker info >/dev/null 2>&1; then
        DOCKER_ERROR="Docker is not running: start Container Manager"
        return 1
    fi

    DOCKER_USED=1

    if ! docker image inspect "$TIZEN_IMAGE" >/dev/null 2>&1; then
        log "Downloading Docker image $TIZEN_IMAGE"

        if ! docker pull -q "$TIZEN_IMAGE" >/dev/null 2>&1; then
            DOCKER_ERROR="Can't download Docker image $TIZEN_IMAGE"
            return 1
        fi
    fi
}

# Run container/<script> for TV `ip` with extra docker arguments. Output goes to stdout/stderr.
docker_run_script() {
    local script="$1" ip="$2"
    shift 2

    CONTAINER="jellyfin-tizen-${script%.sh}-$$-${ip//./-}"

    docker run --name "$CONTAINER" --rm --network host -v "$CONTAINER_DIR:/scripts:ro" -e TV_IP="$ip" "$@" \
        --entrypoint bash "$TIZEN_IMAGE" "/scripts/$script"
    local rc=$?

    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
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
    docker_run_script install.sh "$ip" "${args[@]}"
}

# Print the DUID of TV `ip` (see container/duid.sh)
docker_duid() {
    docker_run_script duid.sh "$1"
}

# Remove a leftover container, and the image if REMOVE_IMAGE=1. Safe to call anytime.
docker_cleanup() {
    [ "$DOCKER_USED" = 1 ] || return 0

    [ -z "$CONTAINER" ] || docker rm -f "$CONTAINER" >/dev/null 2>&1 || true

    if [ "${REMOVE_IMAGE:-0}" = 1 ] && docker image inspect "$TIZEN_IMAGE" >/dev/null 2>&1; then
        docker rmi "$TIZEN_IMAGE" >/dev/null 2>&1 || log "WARNING: Can't remove Docker image $TIZEN_IMAGE"
    fi
}
