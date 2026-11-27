#!/bin/bash
# Common helpers: logging, errors, validation, parsing.

# Docker lives in /usr/local/bin on DSM, which is not in PATH of Task Scheduler
export PATH="$PATH:/usr/local/bin:/usr/syno/bin"
export LC_ALL=C

# Run from a terminal (not from the Task Scheduler): show what happens. The override is for tests only.
if [ -t 2 ] || [ "${JELLYFIN_TIZEN_INTERACTIVE:-0}" = 1 ]; then
    INTERACTIVE=1
else
    INTERACTIVE=0
fi

# Show a message on the terminal of a manual run
say() {
    [ "$INTERACTIVE" != 1 ] || echo "$*" >&2
}

# Append a timestamped line to $LOG (or stdout if $LOG is not set), and show it on a terminal.
# In the Docker image (JELLYFIN_TIZEN_LOG_STDOUT=1) it also goes to the container log.
log() {
    local line
    line="[$(date '+%F %T')] $*"

    if [ -n "${LOG:-}" ]; then
        echo "$line" >> "$LOG"
        if [ "${JELLYFIN_TIZEN_LOG_STDOUT:-0}" = 1 ] && [ "$INTERACTIVE" != 1 ]; then
            echo "$line"
        else
            say "$*"
        fi
    else
        echo "$line"
    fi
}

die() {
    echo "ERROR: $*" >&2
    exit 1
}

is_ipv4() {
    [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]
}

is_number() {
    [[ "$1" =~ ^[0-9]+$ ]]
}

# Run a command (an executable, not a shell function) with a time limit in seconds, so that one hang (a stuck
# docker pull, a TV that stops answering) doesn't stop all updates. Uses `timeout` if there is one (coreutils in the
# Docker image, most likely on DSM too), without a limit otherwise.
# The command runs in the background and is waited for: bash runs a TERM/INT trap only after a foreground command
# exits, with `wait` the trap runs at once and the cleanup stops the command (BG_PID, see stop_limited).
# Returns 124 if the time is up.
run_limited() {
    local limit="$1" start="$SECONDS" rc=0
    shift

    if [ -z "${TIMEOUT_CHECKED:-}" ]; then
        TIMEOUT_CHECKED=1
        # With a grace period before KILL (coreutils, BusyBox 1.30+), plain, or none (old BusyBox: `timeout -t`)
        if timeout -k 1 5 true >/dev/null 2>&1; then
            TIMEOUT_CMD=(timeout -k 30)
        elif timeout 5 true >/dev/null 2>&1; then
            TIMEOUT_CMD=(timeout)
        else
            TIMEOUT_CMD=()
        fi
    fi

    if [ ${#TIMEOUT_CMD[@]} -gt 0 ]; then
        "${TIMEOUT_CMD[@]}" "$limit" "$@" &
    else
        "$@" &
    fi

    BG_PID=$!
    wait "$BG_PID" || rc=$?
    BG_PID=""

    # 124 from coreutils; BusyBox passes on the status of the killed command, and after the grace period it's KILL
    if [ "$rc" != 0 ] && [ ${#TIMEOUT_CMD[@]} -gt 0 ] && [ $((SECONDS - start)) -ge "$limit" ]; then
        rc=124
    fi

    return "$rc"
}

# Stop the command of run_limited, if one is running (the cleanup on exit); `timeout` passes the signal on.
# wait_stopped waits for it to exit, after the cleanup removed what it may wait for (its container).
stop_limited() {
    STOPPED_PID="${BG_PID:-}"
    BG_PID=""
    [ -z "$STOPPED_PID" ] || kill "$STOPPED_PID" 2>/dev/null || true
}

wait_stopped() {
    [ -z "${STOPPED_PID:-}" ] || wait "$STOPPED_PID" 2>/dev/null || true
    STOPPED_PID=""
}

require_root() {
    # The override is for tests only
    [ "$(id -u)" -eq 0 ] || [ "${JELLYFIN_TIZEN_ALLOW_NON_ROOT:-0}" = 1 ] || die "Run as root (Task Scheduler user: root)"
}

# Value of a string field from JSON on stdin (first match, no nesting awareness)
json_value() {
    grep -o "\"$1\" *: *\"[^\"]*\"" | head -1 | cut -d'"' -f4
}

# Value of KEY from a KEY=VALUE file
env_value() {
    sed -n "s/^$1=//p" "$2" | head -1
}

# IPv4 addresses of this host
get_local_ips() {
    if command -v ip >/dev/null; then
        ip -4 -o addr show | awk '{ split($4, a, "/"); print a[1] }'
    elif command -v ifconfig >/dev/null; then
        ifconfig | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p; s/.*inet \([0-9.]*\) .*/\1/p'
    else
        awk '/32 host/ { print ip } { ip = $2 }' /proc/net/fib_trie 2>/dev/null | sort -u
    fi
}
