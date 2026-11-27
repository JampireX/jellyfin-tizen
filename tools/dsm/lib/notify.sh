#!/bin/bash
# DSM notifications, best effort:
#   - synodsmnotify: the notification center of DSM administrators. On DSM 7 it may accept plain text without
#     showing it (it expects strings registered by a package), so it's not the only channel.
#   - synologset1: an entry in Log Center (works on DSM 7).
# In the Docker image these tools are on the NAS, not in the container: they are run there through the Docker
# socket, in a short-lived privileged container that enters the namespaces of the NAS (JELLYFIN_TIZEN_SELF_IMAGE).

NOTIFY_TITLE="Jellyfin Tizen"
NOTIFY="${NOTIFY:-1}"

# notify <info|warn|err> <message>
notify() {
    local level="$1" message="$2"

    [ "$NOTIFY" = 1 ] || return 0

    if [ -n "${JELLYFIN_TIZEN_SELF_IMAGE:-}" ] && ! command -v synodsmnotify >/dev/null 2>&1; then
        notify_host "$level" "$message"
        return 0
    fi

    if command -v synodsmnotify >/dev/null 2>&1; then
        synodsmnotify @administrators "$NOTIFY_TITLE" "$message" >/dev/null 2>&1 || true
    fi

    if command -v synologset1 >/dev/null 2>&1; then
        synologset1 sys "$level" 0x11100000 "$NOTIFY_TITLE: $message" >/dev/null 2>&1 || true
    fi
}

# Run the DSM notification tools on the NAS from the Docker image. `--entrypoint nsenter`: without it the arguments
# go to the image's entrypoint (the update loop, which wants TV_IP). The time limit: Docker may hang.
# shellcheck disable=SC2016 # the script is expanded by sh on the NAS, with the message in its environment
notify_host() {
    LEVEL="$1" TITLE="$NOTIFY_TITLE" MESSAGE="$2" run_limited 60 docker run --rm --privileged --pid=host --network=none \
        -e LEVEL -e TITLE -e MESSAGE --entrypoint nsenter "$JELLYFIN_TIZEN_SELF_IMAGE" \
        -t 1 -m -u -i -n -p -- /bin/sh -c '
            [ ! -x /usr/syno/bin/synodsmnotify ] || /usr/syno/bin/synodsmnotify @administrators "$TITLE" "$MESSAGE"
            [ ! -x /usr/syno/bin/synologset1 ] || /usr/syno/bin/synologset1 sys "$LEVEL" 0x11100000 "$TITLE: $MESSAGE"
        ' >/dev/null 2>&1 || log "WARNING: Can't send a DSM notification through Docker"
}

# Whether DSM notification tools exist (for --test-notify)
notify_channels() {
    local channels=()

    if [ -n "${JELLYFIN_TIZEN_SELF_IMAGE:-}" ] && ! command -v synodsmnotify >/dev/null 2>&1; then
        echo "DSM notification center and Log Center, through Docker on the NAS"
        return
    fi

    command -v synodsmnotify >/dev/null 2>&1 && channels+=("notification center (synodsmnotify)")
    command -v synologset1 >/dev/null 2>&1 && channels+=("Log Center (synologset1)")
    printf '%s\n' "${channels[@]}"
}
