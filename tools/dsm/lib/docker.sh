#!/bin/bash
# Tizen SDK in Docker: the image is pulled once and kept, with one container that stays running (unless
# REMOVE_IMAGE=1).

TIZEN_IMAGE="${JELLYFIN_TIZEN_IMAGE:-vitalets/tizen-webos-sdk:3.0}"
DOCKER_USED=0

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

# The SDK container is started once and kept running (`sleep`): the scripts are run in it with `docker exec`.
# DSM reports every container that exits by itself as "stopped unexpectedly", also with exit code 0, so a container
# per installation raised a DSM alert after every update. Nothing of the NAS is mounted: the files of a run are
# copied in (`docker cp`) and removed afterwards, so the container doesn't depend on paths of the NAS.
SDK_CONTAINER="${JELLYFIN_TIZEN_SDK_CONTAINER:-jellyfin-tizen-sdk}"
SDK_DIR="/tmp/jellyfin-tizen"
SDK_BUSY=0

# Start the SDK container unless it runs with the current image. Returns 1 on error.
docker_sdk_start() {
    local state

    state="$(run_limited "$DOCKER_TIMEOUT" docker inspect -f '{{.State.Running}} {{.Config.Image}}' "$SDK_CONTAINER" 2>/dev/null)" || state=""
    [ "$state" != "true $TIZEN_IMAGE" ] || return 0

    # Stopped, or of another image
    run_limited "$DOCKER_TIMEOUT" docker rm -f "$SDK_CONTAINER" >/dev/null 2>&1 || true

    # `sleep` as PID 1 ignores TERM: stopped with KILL, without the 10 s wait of `docker stop`
    run_limited "$DOCKER_TIMEOUT" docker run -d --name "$SDK_CONTAINER" --restart unless-stopped --stop-signal KILL \
        --network host --entrypoint sleep "$TIZEN_IMAGE" infinity >/dev/null
}

# Remove the files of a run from the SDK container (certificates), put back the signing profile of the image (a run
# with a certificate writes its passwords there) and stop what the scripts left running (the sdb server)
docker_sdk_clean() {
    # shellcheck disable=SC2016 # expanded in the container
    run_limited "$DOCKER_TIMEOUT" docker exec -u 0 -e SDK_DIR="$SDK_DIR" "$SDK_CONTAINER" sh -c '
        profile="$HOME/tizen-studio-data/profile/profiles.xml"
        [ -f "$profile.image" ] || cp "$profile" "$profile.image" 2>/dev/null
        [ ! -f "$profile.image" ] || cp -f "$profile.image" "$profile"
        /tizen-studio/tools/sdb kill-server >/dev/null 2>&1
        pkill -x sdb 2>/dev/null
        rm -rf "$SDK_DIR"
        exit 0' >/dev/null 2>&1 || true
}

# Run container/<script> for TV `ip` within `limit` seconds in the SDK container, with extra `docker exec`
# arguments. SDK_COPY: `<directory> <name>` pairs copied to $SDK_DIR/<name> first. Output goes to stdout/stderr.
# Returns 124 if the time is up.
docker_run_script() {
    local script="$1" ip="$2" limit="$3" rc=0 i
    shift 3

    if ! docker_sdk_start; then
        echo "ERROR: Can't start the Tizen SDK container $SDK_CONTAINER" >&2
        return 1
    fi

    SDK_BUSY=1
    docker_sdk_clean

    local copy=("$CONTAINER_DIR" scripts "${SDK_COPY[@]}")

    for ((i = 0; i < ${#copy[@]}; i += 2)); do
        # The directory is made by the user of the container, the files are made readable for it
        run_limited "$DOCKER_TIMEOUT" docker exec "$SDK_CONTAINER" mkdir -p "$SDK_DIR/${copy[i + 1]}" \
            && run_limited "$DOCKER_TIMEOUT" docker cp "${copy[i]}/." "$SDK_CONTAINER:$SDK_DIR/${copy[i + 1]}" >/dev/null || rc=$?

        if [ "$rc" != 0 ]; then
            echo "ERROR: Can't copy ${copy[i]} to the Tizen SDK container" >&2
            docker_sdk_clean
            SDK_BUSY=0
            return 1
        fi
    done

    run_limited "$DOCKER_TIMEOUT" docker exec -u 0 "$SDK_CONTAINER" chmod -R a+rX "$SDK_DIR" >/dev/null 2>&1 || true

    run_limited "$limit" docker exec -e TV_IP="$ip" "$@" "$SDK_CONTAINER" bash "$SDK_DIR/scripts/$script" || rc=$?

    if [ "$rc" = 124 ]; then
        echo "ERROR: $script for TV $ip timed out after $((limit / 60)) min" >&2
        # A stopped `docker exec` leaves the script running: start with a new container next time
        run_limited "$DOCKER_TIMEOUT" docker rm -f "$SDK_CONTAINER" >/dev/null 2>&1 || true
    else
        docker_sdk_clean
    fi

    SDK_BUSY=0
    return "$rc"
}

# Sign `package_dir` and install it to TV `ip` (see container/install.sh)
docker_install() {
    local ip="$1" package_dir="$2"
    local args=(-e PACKAGE_DIR="$SDK_DIR/package" -e OUT_DIR="$SDK_DIR/out" -e CERTS_DIR="$SDK_DIR/certs"
        -e REINSTALL="${REINSTALL:-0}" -e USE_CUSTOM_CERT -e AUTHOR_PASSWORD -e DISTRIBUTOR_PASSWORD)

    SDK_COPY=("$package_dir" package)
    [ "${USE_CUSTOM_CERT:-0}" != 1 ] || SDK_COPY+=("$CERTS_DIR" certs)

    docker_run_script install.sh "$ip" "$INSTALL_TIMEOUT" "${args[@]}"
}

# Print the DUID of TV `ip` (see container/duid.sh)
docker_duid() {
    SDK_COPY=()
    docker_run_script duid.sh "$1" "$DUID_TIMEOUT"
}

# Remove the SDK container of an interrupted run, and the container and the image if REMOVE_IMAGE=1. Safe to call
# anytime.
docker_cleanup() {
    [ "$DOCKER_USED" = 1 ] || return 0

    # Stopped in the middle of a run (the script may still be running), or the image is to be removed: the SDK
    # container goes too. Otherwise it stays for the next update.
    if [ "$SDK_BUSY" = 1 ] || [ "${REMOVE_IMAGE:-0}" = 1 ]; then
        run_limited "$DOCKER_TIMEOUT" docker rm -f "$SDK_CONTAINER" >/dev/null 2>&1 || true
        SDK_BUSY=0
    fi

    if [ "${REMOVE_IMAGE:-0}" = 1 ] && run_limited "$DOCKER_TIMEOUT" docker image inspect "$TIZEN_IMAGE" >/dev/null 2>&1; then
        run_limited "$DOCKER_TIMEOUT" docker rmi "$TIZEN_IMAGE" >/dev/null 2>&1 || log "WARNING: Can't remove Docker image $TIZEN_IMAGE"
    fi
}
