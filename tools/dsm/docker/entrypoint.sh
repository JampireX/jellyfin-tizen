#!/bin/bash
#
# Entrypoint of the Docker image: checks the setup once, then runs `updater` every CHECK_INTERVAL seconds.
# Statuses go to the container log (only changes) and to $WORK_DIR/logs.

set -uo pipefail

WORK_DIR="${WORK_DIR:-/volume1/docker/jellyfin-tizen}"
CONTAINER_NAME="${CONTAINER_NAME:-jellyfin-tizen-updater}"
CHECK_INTERVAL="${CHECK_INTERVAL:-60}"
MAX_RUNS="${JELLYFIN_TIZEN_MAX_RUNS:-0}" # for tests
UPDATER="${JELLYFIN_TIZEN_UPDATER:-updater}" # for tests

die() {
    echo "ERROR: $*" >&2
    # Don't let a restart policy spin: wait before exiting
    sleep "${JELLYFIN_TIZEN_ERROR_DELAY:-300}"
    exit 1
}

[[ "$CHECK_INTERVAL" =~ ^[0-9]+$ ]] || die "CHECK_INTERVAL must be a number of seconds"
[ -n "${TV_IP:-}" ] || die "Set TV_IP (the address of the TV) in the environment of the container"

docker info >/dev/null 2>&1 \
    || die "No access to Docker: mount /var/run/docker.sock (volumes: - /var/run/docker.sock:/var/run/docker.sock)"

# The SDK container is started by the Docker daemon of the NAS with paths of the NAS: WORK_DIR must be mounted at the
# same path in this container
mounts="$(docker inspect --format '{{range .Mounts}}{{.Source}}|{{.Destination}}{{"\n"}}{{end}}' "$CONTAINER_NAME" 2>/dev/null)"

if [ -z "$mounts" ]; then
    echo "WARNING: Can't find the container '$CONTAINER_NAME' to check its volumes (set CONTAINER_NAME if it's renamed)" >&2
else
    source="$(awk -F'|' -v dir="$WORK_DIR" '$2 == dir { print $1; exit }' <<< "$mounts")"

    [ -n "$source" ] || die "Mount a directory of the NAS at $WORK_DIR (volumes: - $WORK_DIR:$WORK_DIR)"
    [ "$source" = "$WORK_DIR" ] || die "Mount $WORK_DIR at the same path inside the container (volumes: - $WORK_DIR:$WORK_DIR), not $source:$WORK_DIR"
fi

echo "Jellyfin Tizen updater: TV ${TV_IP}, check every ${CHECK_INTERVAL} s, data in $WORK_DIR"

trap 'exit 0' TERM INT

runs=0

while true; do
    "$UPDATER" || true # errors are logged by the updater

    runs=$((runs + 1))
    [ "$MAX_RUNS" = 0 ] || [ "$runs" -lt "$MAX_RUNS" ] || exit 0

    sleep "$CHECK_INTERVAL" &
    wait $!
done
